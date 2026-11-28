import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { browserFetch } from "../lib/browser.js";
import { campusToday } from "../lib/time.js";
import { text, type ToolResult } from "../lib/result.js";

/**
 * Evening and final exam schedules, from the Registrar's published PDFs.
 *
 * Purdue exposes no exam API. The Registrar publishes UniTime-generated PDFs at
 * stable "current_*" URLs that are replaced in place each term, so the address
 * never changes even though the contents do. Those PDFs are the authoritative
 * source students are told to use, which makes them worth parsing despite the
 * format.
 *
 * Evening exams are the ones that matter for mid-semester planning: Purdue
 * schedules them at night, outside normal class meetings, and a course carrying
 * them is flagged "Evening Exams Required" in the catalog. Finals are the
 * separate end-of-term block.
 */

const BASE = "https://www.purdue.edu/registrar/pdf/exam";
const CAMPUSES = { PWL: "West Lafayette", PIN: "Indianapolis" } as const;
type Campus = keyof typeof CAMPUSES;

export type Exam = {
  subject: string;
  course: string;
  section: string;
  enrolled: number | null;
  day: string;
  date: string;
  start: string;
  end: string;
  rooms: string[];
};

const pdfCache = new Map<string, { at: number; lines: string[] }>();
const TTL_MS = 6 * 60 * 60_000;

/**
 * Extract text from a PDF without a parser dependency.
 *
 * These files are a single generated report: FlateDecode streams containing
 * ordinary text-showing operators, no font subsetting tricks and no embedded
 * images. That keeps extraction to inflate-then-read-the-parenthesized-strings,
 * which avoids adding a multi-megabyte PDF library for one report.
 */
async function pdfLines(campus: Campus, kind: "evening" | "final"): Promise<string[]> {
  const key = `${campus}:${kind}`;
  const hit = pdfCache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.lines;

  const url = `${BASE}/current_${kind}_exam_schedule_${campus}.pdf`;
  let res: Response | undefined;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await browserFetch(url, {
        headers: { "User-Agent": "purdue-mcp (+https://github.com/sharziki/purdue-mcp)" },
        timeoutMs: 30_000,
      });
      if (res.ok || res.status < 500) break;
      lastErr = new Error(`registrar returned ${res.status} for ${url}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 250));
  }
  if (!res) throw lastErr instanceof Error ? lastErr : new Error(`fetch failed for ${url}`);
  if (!res.ok) throw new Error(`registrar returned ${res.status} for ${url}`);

  const raw = new Uint8Array(await res.arrayBuffer());
  const { inflateSync } = await import("node:zlib");
  const buf = Buffer.from(raw);
  const KEYWORD = Buffer.from("stream");
  const END = Buffer.from("endstream");
  const chunks: string[] = [];

  let cursor = 0;
  while (cursor < buf.length) {
    const kw = buf.indexOf(KEYWORD, cursor);
    if (kw === -1) break;
    // "endstream" also contains "stream"; treating it as an opening keyword
    // restarts the scan mid-object and silently loses most of the document.
    if (kw >= 3 && buf.subarray(kw - 3, kw).toString("latin1") === "end") {
      cursor = kw + KEYWORD.length;
      continue;
    }
    let start = kw + KEYWORD.length;
    if (buf[start] === 0x0d) start++;
    if (buf[start] === 0x0a) start++;
    const end = buf.indexOf(END, start);
    if (end === -1) break;
    try {
      // Inflate the raw bytes; decoding to a string first corrupts them.
      chunks.push(inflateSync(buf.subarray(start, end)).toString("latin1"));
    } catch {
      // Not every stream is deflated text (metadata, fonts); skipping is expected.
    }
    cursor = end + END.length;
  }

  // Each text-showing operator in this report is exactly one printed line, so
  // the strings are the rows. Joining them and re-splitting on a subject code
  // would merge a course with the continuation lines that follow it.
  const shown = chunks.join("\n").match(/\((?:[^()\\]|\\.)*\)/g) ?? [];
  const lines = shown
    .map((s) => s.slice(1, -1).replace(/\\([()\\])/g, "$1"))
    .map((s) => s.replace(/\s+$/, ""))
    .filter((s) => s.trim().length > 0);

  pdfCache.set(key, { at: Date.now(), lines });
  return lines;
}

/**
 * One scheduled sitting, located by its date-and-time column.
 *
 * Anchoring on the timestamp rather than on fixed offsets is what makes this
 * robust: the report indents rows inconsistently relative to its own header,
 * and a course may carry a section label, a meeting-times column, a bracketed
 * designator, or none of them. Everything before the timestamp is identity,
 * everything after is location.
 */
const DATE_TIME =
  /(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(\d{2}\/\d{2})\s+(\d{1,2}:\d{2}[ap])\s*-\s*(\d{1,2}:\d{2}[ap])/;

export type Sitting = {
  subject: string | null;
  course: string | null;
  section: string | null;
  enrolled: number | null;
  day: string;
  date: string;
  start: string;
  end: string;
};

export function parseSitting(line: string): Sitting | null {
  const m = DATE_TIME.exec(line);
  if (!m) return null;

  const head = line.slice(0, m.index);
  // Enrollment is the last number before the timestamp.
  const enrolled = /(\d+)\s*$/.exec(head);
  const identity = enrolled ? head.slice(0, enrolled.index) : head;

  const subject = /^([A-Z]{2,5})\s/.exec(identity)?.[1] ?? null;
  const course = /(?:^|\s)(\d{5}[A-Z]*)(?:\s|$)/.exec(identity)?.[1] ?? null;
  // A section label follows the course number: "BLK  A", "[Dist]", "001".
  const section = course
    ? (identity.split(course)[1] ?? "").trim().split(/\s{2,}/)[0]?.trim() || null
    : null;

  return {
    subject,
    course,
    section,
    enrolled: enrolled ? Number(enrolled[1]) : null,
    day: m[1],
    date: m[2],
    start: m[3],
    end: m[4],
  };
}

/**
 * Read the room out of a line.
 *
 * The report is fixed-width: Room, then Cap, then ExCap. Because a building
 * name may be one or two words and may or may not carry a room number, the
 * columns cannot be recovered by guessing at tokens — "Hiler Thtr 329" is a
 * two-word building whose 329 is a capacity, while "WTHR 200" is a building
 * and a room. Dropping the two trailing integer columns is unambiguous.
 */
export function parseRoom(segment: string): string | null {
  const room = segment
    .replace(/\s+\d{1,5}\s+\d{1,5}\s*$/, "")
    .trim()
    .replace(/\s+/g, " ");
  // A room needs a building; a lone number is a stray capacity column.
  return /[A-Za-z]/.test(room) ? room : null;
}

// Where the Room column begins. Taken from the report's own header rather than
// hard-coded, so a layout change is detected instead of silently mis-sliced.
const DEFAULT_ROOM_COLUMN = 102;

function roomColumn(lines: string[]): number {
  const header = lines.find((l) => /Subject\s+Course\s+Section/.test(l));
  const index = header?.indexOf("Room") ?? -1;
  return index > 0 ? index : DEFAULT_ROOM_COLUMN;
}

// The report paginates, repeating its header and printing a footer. Neither is
// a room, and both sit in the same columns as the continuation lines.
const PAGE_FURNITURE = /^\s*(Page\s+\d+|UniTime|Subject\s+Course|-{5,}|={5,}|\(.*Continued\)|(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{2}\/\d{2},)/i;

/**
 * Attribute every timestamped row to the course that owns it.
 *
 * Separated from fetching so the rule can be tested directly: the report prints
 * a subject once per block and a course number once per course, so both are
 * carried forward across rows that omit them. Losing track of either files one
 * course's exam under another — the worst failure this tool can produce,
 * because a wrong date still looks like an answer.
 */
export function attributeExams(lines: string[], column = roomColumn(lines)): Exam[] {
  const exams: Exam[] = [];
  let subject: string | null = null;
  let course: string | null = null;
  let section: string | null = null;

  for (const line of lines) {
    if (PAGE_FURNITURE.test(line)) continue;

    const sitting = parseSitting(line);
    if (sitting) {
      if (sitting.subject) subject = sitting.subject;
      if (sitting.course) {
        course = sitting.course;
        section = sitting.section;
      }
      // A timestamped row before any course has been named cannot be attributed.
      if (!subject || !course) continue;

      const room = parseRoom(line.slice(column));
      exams.push({
        subject,
        course,
        section: section ?? "",
        enrolled: sitting.enrolled,
        day: sitting.day,
        date: sitting.date,
        start: sitting.start,
        end: sitting.end,
        rooms: room ? [room] : [],
      });
      continue;
    }

    // An additional room for the sitting already described: every identifying
    // column is blank.
    if (line.slice(0, column).trim() === "" && exams.length) {
      const room = parseRoom(line.slice(column));
      const last = exams[exams.length - 1];
      if (room && !last.rooms.includes(room)) last.rooms.push(room);
    }
  }
  return exams;
}

export function parseTermYear(lines: string[]): number | undefined {
  const header = lines.find((l) => /(?:Fall|Spring|Summer|Winter)\s+\d{4}/i.test(l)) ?? "";
  const m = /(?:Fall|Spring|Summer|Winter)\s+(\d{4})/i.exec(header);
  return m ? Number(m[1]) : undefined;
}

export function normalizeExamCourseNumber(num: string): string {
  const clean = num.trim().toUpperCase();
  const m = /^(\d+)([A-Z]*)$/.exec(clean);
  if (!m) return clean;
  const digits = m[1].length < 5 ? m[1].padEnd(5, "0") : m[1];
  return `${digits}${m[2]}`;
}

export function normalizeExamCourseCode(raw: string): string {
  const clean = raw.toUpperCase().trim().replace(/\s+/g, " ");
  const m = /^([A-Z]{2,5})\s*(\d+[A-Z]*)$/.exec(clean);
  if (!m) return clean;
  return `${m[1]} ${normalizeExamCourseNumber(m[2]).replace(/[A-Z]+$/, "")}`;
}

async function allExams(campus: Campus, kind: "evening" | "final"): Promise<{ exams: Exam[]; termYear?: number }> {
  const lines = await pdfLines(campus, kind);
  return { exams: attributeExams(lines), termYear: parseTermYear(lines) };
}

/** The PDF prints MM/DD without a year; prefer the parsed term year, else infer near campusToday(). */
export function toISO(date: string, referenceOrYear: string | number = campusToday()): string {
  const [month, day] = date.split("/").map(Number);
  let chosenYear: number;
  if (typeof referenceOrYear === "number") {
    chosenYear = referenceOrYear;
  } else {
    const [refY, refM, refD] = referenceOrYear.split("-").map(Number);
    const refUtc = Date.UTC(refY, refM - 1, refD, 12, 0, 0);
    const candidates = [refY - 1, refY, refY + 1].map((y) => ({
      y,
      t: Date.UTC(y, month - 1, day, 12, 0, 0),
    }));
    chosenYear = candidates.reduce((a, b) =>
      Math.abs(b.t - refUtc) < Math.abs(a.t - refUtc) ? b : a,
    ).y;
  }
  return `${chosenYear}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function daysUntil(iso: string, referenceIso = campusToday()): number {
  const [ty, tm, td] = iso.split("-").map(Number);
  const [ry, rm, rd] = referenceIso.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(ry, rm - 1, rd)) / 86_400_000);
}

function examStartMinutes(start: string): number {
  const m = /^(\d{1,2}):(\d{2})([ap])$/i.exec(start.trim());
  if (!m) return 0;
  let hr = Number(m[1]) % 12;
  if (m[3].toLowerCase() === "p") hr += 12;
  return hr * 60 + Number(m[2]);
}

function describe(exam: Exam, termYear?: number, referenceIso = campusToday()): string {
  const iso = toISO(exam.date, termYear ?? referenceIso);
  const left = daysUntil(iso, referenceIso);
  const when = left < 0 ? `${Math.abs(left)}d ago` : left === 0 ? "today" : `in ${left}d`;
  const where = exam.rooms.length ? ` · ${exam.rooms.join(", ")}` : "";
  const section = exam.section ? ` ${exam.section}` : "";
  return `${exam.subject} ${exam.course}${section} — ${exam.day} ${iso} ${exam.start}-${exam.end} (${when})${where}`;
}

export type UpcomingExamRow = {
  exam: Exam;
  kind: "evening" | "final";
  iso: string;
  line: string;
};

/** Deduplicate identical room-split rows while preserving distinct exam sittings/times on the same day. */
export function dedupeUpcomingExamRows(rows: UpcomingExamRow[]): UpcomingExamRow[] {
  const seen = new Set<string>();
  return [...rows]
    .sort((a, b) => a.iso.localeCompare(b.iso) || examStartMinutes(a.exam.start) - examStartMinutes(b.exam.start))
    .filter((r) => {
      const section = r.exam.section ? ` ${r.exam.section}` : "";
      const key = `${r.exam.subject} ${r.exam.course}${section}|${r.iso}|${r.exam.start}-${r.exam.end}|${r.kind}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export function registerExamTools(server: McpServer) {
  server.registerTool(
    "course_exams",
    {
      title: "Exam dates for a Purdue course",
      description:
        "Scheduled evening and final exam dates, times, and rooms for a course, with days remaining. Evening exams are the mid-semester ones held outside class time; finals are the end-of-term block. Use this to plan what to study next. Source: Purdue Registrar exam schedule PDFs.",
      inputSchema: {
        subject: z.string().describe("Subject abbreviation, e.g. MA, CS, PHYS"),
        number: z.string().describe("Course number, e.g. 26100 or 261"),
        kind: z.enum(["evening", "final", "both"]).optional(),
        campus: z.enum(["PWL", "PIN"]).optional(),
      },
    },
    async ({ subject, number, kind, campus }): Promise<ToolResult> => {
      const site = (campus ?? "PWL") as Campus;
      const want = kind ?? "both";
      const kinds: ("evening" | "final")[] =
        want === "both" ? ["evening", "final"] : [want];
      const wantSubject = subject.toUpperCase().trim();
      const wantNumber = normalizeExamCourseNumber(number).replace(/[A-Z]+$/, "");

      const sections: string[] = [];
      for (const k of kinds) {
        const { exams: parsed, termYear } = await allExams(site, k);
        const exams = parsed.filter(
          (e) =>
            e.subject === wantSubject &&
            e.course.replace(/[A-Z]+$/, "") === wantNumber,
        );
        if (exams.length) {
          sections.push(`${k === "evening" ? "Evening exams" : "Final exam"}:\n` +
            exams.map((e) => `  ${describe(e, termYear)}`).join("\n"));
        }
      }

      if (!sections.length) {
        return text(
          `No scheduled ${want === "both" ? "" : want + " "}exams found for ${wantSubject} ${wantNumber} at ${CAMPUSES[site]}. ` +
            `Courses without evening exams appear only in the final exam schedule, and the final schedule is published later in the term.`,
        );
      }
      return text(`${wantSubject} ${wantNumber} — ${CAMPUSES[site]}\n\n${sections.join("\n\n")}`);
    },
  );

  server.registerTool(
    "upcoming_exams",
    {
      title: "Upcoming Purdue exams",
      description:
        "Every exam in the next N days across the published schedule, soonest first. Optionally filter to a set of courses you are enrolled in. Useful for answering what to study now during midterm season. Source: Purdue Registrar exam schedule PDFs.",
      inputSchema: {
        days: z.number().int().min(1).max(120).optional(),
        courses: z
          .array(z.string())
          .optional()
          .describe('Restrict to these courses, e.g. ["MA 26100", "CS 180"]'),
        kind: z.enum(["evening", "final", "both"]).optional(),
        campus: z.enum(["PWL", "PIN"]).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async ({ days, courses, kind, campus, limit }): Promise<ToolResult> => {
      const site = (campus ?? "PWL") as Campus;
      const horizon = days ?? 30;
      const want = kind ?? "both";
      const kinds: ("evening" | "final")[] = want === "both" ? ["evening", "final"] : [want];

      const wanted = (courses ?? []).map(normalizeExamCourseCode);
      const rows: UpcomingExamRow[] = [];
      const today = campusToday();

      for (const k of kinds) {
        const { exams, termYear } = await allExams(site, k);
        for (const exam of exams) {
          const iso = toISO(exam.date, termYear ?? today);
          const left = daysUntil(iso, today);
          if (left < 0 || left > horizon) continue;
          const label = `${exam.subject} ${exam.course.replace(/[A-Z]+$/, "")}`;
          if (wanted.length && !wanted.includes(label)) continue;
          rows.push({ exam, kind: k, iso, line: `${describe(exam, termYear, today)}  [${k}]` });
        }
      }

      if (!rows.length) {
        return text(
          `No exams scheduled in the next ${horizon} days${wanted.length ? ` for ${wanted.join(", ")}` : ""} at ${CAMPUSES[site]}.`,
        );
      }

      const unique = dedupeUpcomingExamRows(rows).slice(0, limit ?? 50);

      return text(
        `Exams in the next ${horizon} days — ${CAMPUSES[site]}\n\n` +
          unique.map((r) => `  ${r.line}`).join("\n"),
      );
    },
  );

  server.registerTool(
    "exam_schedule_status",
    {
      title: "Exam schedule freshness",
      description:
        "What the published exam schedules currently contain: term, row counts, and date range. Use to confirm the schedule for a term has been posted before trusting an empty result. Source: Purdue Registrar exam schedule PDFs.",
      inputSchema: { campus: z.enum(["PWL", "PIN"]).optional() },
    },
    async ({ campus }): Promise<ToolResult> => {
      const site = (campus ?? "PWL") as Campus;
      const parts: string[] = [`Exam schedules — ${CAMPUSES[site]}`];

      for (const k of ["evening", "final"] as const) {
        try {
          const lines = await pdfLines(site, k);
          const exams = attributeExams(lines);
          const header = lines.find((l) => /Fall|Spring|Summer|Winter/.test(l)) ?? "";
          const term = /((?:Fall|Spring|Summer|Winter)\s+\d{4})/.exec(header)?.[1] ?? "term not stated";
          const termYear = parseTermYear(lines);
          const dates = [...new Set(exams.map((e) => toISO(e.date, termYear ?? campusToday())))].sort();
          parts.push(
            `\n${k === "evening" ? "Evening" : "Final"}: ${exams.length} exams · ${term}` +
              (dates.length ? `\n  ${dates[0]} → ${dates[dates.length - 1]}` : "\n  no dated rows"),
          );
        } catch (error) {
          parts.push(`\n${k}: unavailable (${(error as Error).message})`);
        }
      }
      return text(parts.join("\n"));
    },
  );
}
