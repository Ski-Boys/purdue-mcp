import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getJSON, qs } from "../lib/http.js";
import { text, type ToolResult } from "../lib/result.js";
import { extractCourseCode } from "../lib/write-guard.js";

const BASE = "https://boilerclasses.com";
const DETAIL_URL_BASE = `${BASE}/detail`;
const CACHE_TTL_MS = 60 * 60_000; // 1h

export const ALL_LEVELS = [100, 200, 300, 400, 500, 600, 700, 800, 900] as const;

export const ALL_SCHEDULE_TYPES = [
  "Clinic",
  "Distance Learning",
  "Experiential",
  "Individual Study",
  "Laboratory",
  "Laboratory Preparation",
  "Lecture",
  "Practice Study Observation",
  "Presentation",
  "Recitation",
  "Research",
  "Studio",
] as const;

export const GEN_ED_CODES = ["BSS", "HUM", "IL", "OC", "QR", "SCI", "STS", "WC"] as const;

export interface BoilerClassDoc {
  subjectCode: string;
  courseCode: number;
  title: string;
  fullTitle?: string;
  detailId: string;
  description?: string;
  credits?: [number, number];
  gened?: string[];
  terms?: string[];
  sched?: string[];
  instructor?: Record<string, string[]>;
  gpa?: Record<string, Record<string, number[]>>;
  averageGpa?: number | null;
  overallGpa?: {
    gpa?: number | null;
    profCount?: number;
    totalSemCount?: number;
  };
}

export interface BoilerClassSearchResponse {
  courses?: {
    total?: number;
    documents?: Array<{ id?: string; value?: BoilerClassDoc }>;
  };
}

export interface BoilerClassGetResponse {
  course?: {
    total?: number;
    documents?: Array<{ id?: string; value?: BoilerClassDoc }>;
  };
}

export interface BoilerClassSectionMeeting {
  days?: string[];
  start?: string;
  end?: string;
  startDate?: string;
  endDate?: string;
  room?: string;
}

export interface BoilerClassSection {
  classId?: string;
  crn?: number | string;
  instructors?: string[];
  meetings?: BoilerClassSectionMeeting[];
  type?: string;
}

export interface BoilerClassSectionsResponse {
  sections?: BoilerClassSection[] | null;
}

export interface BoilerClassProfGpaSummary {
  instructor: string;
  avgGpa: number;
  semesters: number;
  avgPctA: number | null;
  latestTerm: string;
}

export interface BoilerClassesSearchOptions {
  query?: string;
  subjects?: readonly string[];
  terms?: readonly string[];
  genEds?: readonly string[];
  minCredits?: number;
  maxCredits?: number;
  minGpa?: number;
  maxGpa?: number;
  levels?: readonly number[];
  scheduleTypes?: readonly string[];
  limit?: number;
}

/**
 * Build a BoilerClasses `/api/search` URL. Always populates `levels` and `sched`
 * with the canonical defaults because BoilerClasses RediSearch returns 0 results
 * when either parameter is omitted or empty.
 */
export function buildBoilerClassesSearchUrl(opts: BoilerClassesSearchOptions): string {
  const levels = opts.levels?.length ? opts.levels : ALL_LEVELS;
  const sched = opts.scheduleTypes?.length ? opts.scheduleTypes : ALL_SCHEDULE_TYPES;
  const params: Record<string, string | number | undefined> = {
    q: opts.query?.trim() ?? "",
    sub: opts.subjects?.length ? opts.subjects.map((s) => s.trim().toUpperCase()).join(",") : "",
    term: opts.terms?.length ? opts.terms.map((t) => t.trim()).join(",") : "",
    gen: opts.genEds?.length ? opts.genEds.map((g) => g.trim().toUpperCase()).join(",") : "",
    cmin: opts.minCredits ?? 0,
    cmax: opts.maxCredits ?? 18,
    levels: levels.join(","),
    sched: sched.join(","),
    maxlim: Math.max(1, Math.min(opts.limit ?? 15, 50)),
  };

  if (opts.minGpa !== undefined || opts.maxGpa !== undefined) {
    params.gmin = opts.minGpa ?? 0;
    params.gmax = opts.maxGpa ?? 4;
  }

  return `${BASE}/api/search${qs(params)}`;
}

function termOrderScore(term: string): number {
  const m = /^(Spring|Summer|Fall|Winter)\s+(\d{4})$/i.exec(term.trim());
  if (!m) return 0;
  const yr = Number(m[2]);
  const s = m[1].toLowerCase();
  const offset = s === "spring" ? 20 : s === "summer" ? 30 : s === "winter" ? 13 : 40;
  return yr * 100 + offset;
}

/**
 * Aggregate BoilerClasses per-professor GPA arrays (where the last element in each
 * term's numeric vector is term GPA and elements 0..2 are A+/A/A- percentages).
 */
export function summarizeBoilerClassGpa(
  gpaMap: BoilerClassDoc["gpa"] | undefined,
): BoilerClassProfGpaSummary[] {
  if (!gpaMap || typeof gpaMap !== "object") return [];
  const out: BoilerClassProfGpaSummary[] = [];
  for (const [instructor, terms] of Object.entries(gpaMap)) {
    if (!terms || typeof terms !== "object") continue;
    let gpaSum = 0;
    let count = 0;
    let aSum = 0;
    let aCount = 0;
    let latestTerm = "";
    let latestScore = -1;

    for (const [termName, vec] of Object.entries(terms)) {
      if (!Array.isArray(vec) || vec.length === 0) continue;
      const gpaVal = vec[vec.length - 1];
      if (typeof gpaVal === "number" && Number.isFinite(gpaVal) && gpaVal > 0) {
        gpaSum += gpaVal;
        count += 1;
      }
      if (vec.length >= 3 && typeof vec[0] === "number" && typeof vec[1] === "number" && typeof vec[2] === "number") {
        aSum += vec[0] + vec[1] + vec[2];
        aCount += 1;
      }
      const ts = termOrderScore(termName);
      if (ts > latestScore) {
        latestScore = ts;
        latestTerm = termName;
      }
    }

    if (count > 0) {
      out.push({
        instructor,
        avgGpa: Math.round((gpaSum / count) * 100) / 100,
        semesters: count,
        avgPctA: aCount > 0 ? Math.round((aSum / aCount) * 10) / 10 : null,
        latestTerm,
      });
    }
  }

  out.sort((a, b) => b.avgGpa - a.avgGpa || b.semesters - a.semesters || a.instructor.localeCompare(b.instructor));
  return out;
}

function formatCredits(credits?: [number, number]): string {
  if (!credits || credits.length < 2) return "";
  return credits[0] === credits[1] ? `${credits[0]} cr` : `${credits[0]}–${credits[1]} cr`;
}

/** Format BoilerClasses search results for display. */
export function formatBoilerClassesSearchResults(
  docs: readonly BoilerClassDoc[],
  opts: { heading: string; total?: number },
): string {
  if (!docs.length) {
    return `${opts.heading}\nNo matching courses returned by BoilerClasses.`;
  }

  const lines = [
    `${opts.heading} (${docs.length} shown${opts.total !== undefined && opts.total > docs.length ? ` of ${opts.total}` : ""})`,
  ];

  for (const d of docs) {
    const cr = formatCredits(d.credits);
    const gpa = typeof d.averageGpa === "number" && d.averageGpa > 0 ? `GPA ${d.averageGpa.toFixed(2)}` : "GPA n/a";
    const gened = d.gened?.length ? ` · GenEd [${d.gened.join(", ")}]` : "";
    const recentTerms = d.terms?.slice(-3).join(", ") || "terms n/a";
    lines.push("");
    lines.push(`${d.subjectCode} ${d.courseCode} — ${d.title} (${cr ? `${cr} · ` : ""}${gpa}${gened})`);
    lines.push(`  Offered: ${recentTerms} · ${DETAIL_URL_BASE}/${d.detailId}`);
    if (d.description) {
      const desc = d.description.replace(/\s+/g, " ").trim();
      lines.push(`  ${desc.length > 220 ? `${desc.slice(0, 220)}…` : desc}`);
    }
  }

  return lines.join("\n");
}

/** Format full BoilerClasses course details, historical GPAs by professor, and sections. */
export function formatBoilerClassDetail(
  doc: BoilerClassDoc,
  sections: readonly BoilerClassSection[] = [],
): string {
  const cr = formatCredits(doc.credits);
  const gpaVal =
    typeof doc.averageGpa === "number" && doc.averageGpa > 0
      ? doc.averageGpa.toFixed(2)
      : typeof doc.overallGpa?.gpa === "number" && doc.overallGpa.gpa > 0
        ? doc.overallGpa.gpa.toFixed(2)
        : "n/a";
  const out = [
    `${doc.subjectCode} ${doc.courseCode} — ${doc.title}`,
    `Credits: ${cr || "n/a"} · Avg GPA: ${gpaVal}${doc.gened?.length ? ` · GenEd: ${doc.gened.join(", ")}` : ""}`,
    `BoilerClasses URL: ${DETAIL_URL_BASE}/${doc.detailId}`,
  ];

  if (doc.sched?.length) {
    out.push(`Schedule Types: ${doc.sched.join(", ")}`);
  }
  if (doc.terms?.length) {
    out.push(`Recent Terms: ${doc.terms.slice(-6).join(", ")}`);
  }
  if (doc.description) {
    out.push("");
    out.push(doc.description.replace(/\s+/g, " ").trim());
  }

  const profStats = summarizeBoilerClassGpa(doc.gpa);
  if (profStats.length) {
    out.push("");
    out.push(`Instructor GPA History (${profStats.length}):`);
    for (const p of profStats.slice(0, 12)) {
      const pctA = p.avgPctA !== null ? ` · ~${p.avgPctA.toFixed(1)}% A` : "";
      const latest = p.latestTerm ? ` · latest ${p.latestTerm}` : "";
      out.push(`  ${p.instructor}: GPA ${p.avgGpa.toFixed(2)}${pctA} (${p.semesters} sem${latest})`);
    }
  }

  if (sections.length) {
    out.push("");
    out.push(`BoilerClasses Sections Snapshot (${sections.length}):`);
    for (const s of sections.slice(0, 20)) {
      const instr = s.instructors?.length ? s.instructors.join(", ") : "Instructor TBA";
      const mtgs =
        (s.meetings ?? [])
          .map((m) => {
            const days = m.days?.join("/") || "TBA";
            const time = m.start && m.end ? `${m.start}–${m.end}` : "";
            const room = m.room || "";
            return [days, time, room].filter(Boolean).join(" ");
          })
          .filter(Boolean)
          .join("; ") || "TBA";
      out.push(`  CRN ${s.crn ?? "?"} (${s.type ?? "Section"}) · ${mtgs} · ${instr}`);
    }
  }

  return out.join("\n");
}

/** Normalize Banner term code ('202720') or human term ('Spring 2027') into 6-digit Banner code for /api/sections. */
export function normalizeBannerTermCode(term?: string): string | undefined {
  const raw = term?.trim();
  if (!raw) return undefined;
  if (/^\d{6}$/.test(raw)) return raw;
  const m = /^(Spring|Summer|Fall|Winter)\s+(\d{4})$/i.exec(raw);
  if (!m) return undefined;
  const season = m[1].toLowerCase();
  const year = Number(m[2]);
  if (season === "fall") return `${year + 1}10`;
  if (season === "winter") return `${year + 1}13`;
  if (season === "spring") return `${year}20`;
  return `${year}30`;
}

function unwrapDocs(res: BoilerClassSearchResponse): BoilerClassDoc[] {
  return (res.courses?.documents ?? [])
    .map((d) => d.value)
    .filter((v): v is BoilerClassDoc => Boolean(v && v.detailId));
}

export function registerBoilerClasses(server: McpServer): void {
  server.registerTool(
    "boilerclasses_search",
    {
      title: "Search BoilerClasses catalog, GenEds, GPA filters & semantic topics",
      description:
        "Search Purdue courses on boilerclasses.com with GenEd filters (BSS, HUM, IL, OC, QR, SCI, STS, WC), min/max GPA, credits, course level, semester, or natural-language semantic search.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Keyword, course code ('CS 38100'), or natural-language topic ('distributed systems', 'easy science gen ed')."),
        semantic: z
          .boolean()
          .optional()
          .describe("Use BoilerClasses vector semantic search (/api/search-semantic) directly."),
        subjects: z
          .array(z.string())
          .optional()
          .describe("Subject codes to include, e.g. ['CS', 'STAT']."),
        terms: z
          .array(z.string())
          .optional()
          .describe("Terms offered, e.g. ['Spring 2027', 'Fall 2026']."),
        gen_eds: z
          .array(z.string())
          .optional()
          .describe(`Purdue GenEd codes: ${GEN_ED_CODES.join(", ")}.`),
        min_gpa: z.number().min(0).max(4).optional().describe("Minimum historical course GPA (0–4)."),
        max_gpa: z.number().min(0).max(4).optional().describe("Maximum historical course GPA (0–4)."),
        min_credits: z.number().min(0).max(18).optional(),
        max_credits: z.number().min(0).max(18).optional(),
        levels: z
          .array(z.number().int())
          .optional()
          .describe("Course levels like [100, 200, 300, 400]. Defaults to all (100..900)."),
        schedule_types: z
          .array(z.string())
          .optional()
          .describe("Schedule types like ['Lecture', 'Distance Learning']. Defaults to all."),
        limit: z.number().int().min(1).max(40).optional().describe("Max courses to return. Default 15."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args): Promise<ToolResult> => {
      const cap = args.limit ?? 15;
      const hasStructuredFilter = Boolean(
        args.subjects?.length ||
          args.terms?.length ||
          args.gen_eds?.length ||
          args.min_gpa !== undefined ||
          args.max_gpa !== undefined ||
          args.min_credits !== undefined ||
          args.max_credits !== undefined ||
          args.levels?.length ||
          args.schedule_types?.length,
      );

      if (args.semantic && args.query?.trim()) {
        const semUrl = `${BASE}/api/search-semantic${qs({ q: args.query.trim(), maxlim: cap })}`;
        const semRes = await getJSON<BoilerClassSearchResponse>(semUrl, { ttlMs: CACHE_TTL_MS });
        return text(
          formatBoilerClassesSearchResults(unwrapDocs(semRes).slice(0, cap), {
            heading: `BoilerClasses Semantic Search — "${args.query.trim()}"`,
          }),
        );
      }

      const url = buildBoilerClassesSearchUrl({
        query: args.query,
        subjects: args.subjects,
        terms: args.terms,
        genEds: args.gen_eds,
        minCredits: args.min_credits,
        maxCredits: args.max_credits,
        minGpa: args.min_gpa,
        maxGpa: args.max_gpa,
        levels: args.levels,
        scheduleTypes: args.schedule_types,
        limit: cap,
      });

      const res = await getJSON<BoilerClassSearchResponse>(url, { ttlMs: CACHE_TTL_MS });
      let docs = unwrapDocs(res);
      let usedSemantic = false;

      if (!docs.length && args.query?.trim() && !hasStructuredFilter) {
        const semUrl = `${BASE}/api/search-semantic${qs({ q: args.query.trim(), maxlim: cap })}`;
        const semRes = await getJSON<BoilerClassSearchResponse>(semUrl, { ttlMs: CACHE_TTL_MS });
        docs = unwrapDocs(semRes);
        usedSemantic = true;
      }

      return text(
        formatBoilerClassesSearchResults(docs.slice(0, cap), {
          heading: usedSemantic
            ? `BoilerClasses Semantic Fallback — "${args.query?.trim()}"`
            : `BoilerClasses Search${args.query?.trim() ? ` — "${args.query.trim()}"` : ""}`,
          total: usedSemantic ? undefined : res.courses?.total,
        }),
      );
    },
  );

  server.registerTool(
    "boilerclasses_course",
    {
      title: "BoilerClasses course breakdown, professor GPAs & section snapshot",
      description:
        "Detailed BoilerClasses lookup for one Purdue course: GenEd tags, per-professor GPA trend across semesters, section timings/CRNs, and direct boilerclasses.com URL.",
      inputSchema: {
        course: z
          .string()
          .describe("Course code ('CS 38100', 'MA 416') or BoilerClasses detailId."),
        term: z
          .string()
          .optional()
          .describe("Optional Banner term ('202720' or 'Spring 2027') for section snapshot."),
        include_sections: z
          .boolean()
          .optional()
          .describe("Also fetch BoilerClasses /api/sections snapshot. Default true."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ course, term, include_sections }): Promise<ToolResult> => {
      const trimmed = course.trim();
      if (!trimmed) {
        return text("Provide a Purdue course code (e.g. 'CS 38100') or detailId.", true);
      }

      let detailId = "";
      const code = extractCourseCode(trimmed);
      if (code) {
        const [subj, num] = code.split(" ");
        const searchUrl = buildBoilerClassesSearchUrl({
          query: code,
          subjects: [subj],
          limit: 10,
        });
        const sr = await getJSON<BoilerClassSearchResponse>(searchUrl, { ttlMs: CACHE_TTL_MS });
        const docs = unwrapDocs(sr);
        const exact = docs.find(
          (d) =>
            d.subjectCode.toUpperCase() === subj &&
            String(d.courseCode).padEnd(5, "0") === num,
        );
        detailId = exact?.detailId ?? docs[0]?.detailId ?? "";
      } else if (/^[A-Za-z0-9]+$/.test(trimmed)) {
        detailId = trimmed;
      } else {
        const sr = await getJSON<BoilerClassSearchResponse>(
          buildBoilerClassesSearchUrl({ query: trimmed, limit: 5 }),
          { ttlMs: CACHE_TTL_MS },
        );
        detailId = unwrapDocs(sr)[0]?.detailId ?? "";
      }

      if (!detailId) {
        return text(`No BoilerClasses entry found for "${trimmed}".`, true);
      }

      const sectionTerm = normalizeBannerTermCode(term);
      const [detailRes, secRes] = await Promise.all([
        getJSON<BoilerClassGetResponse>(`${BASE}/api/get${qs({ detailId })}`, {
          ttlMs: CACHE_TTL_MS,
        }),
        include_sections ?? true
          ? getJSON<BoilerClassSectionsResponse>(
              `${BASE}/api/sections${qs({ detailId, term: sectionTerm })}`,
              { ttlMs: CACHE_TTL_MS },
            ).catch(() => ({ sections: [] }))
          : Promise.resolve({ sections: [] }),
      ]);

      const doc = detailRes.course?.documents?.[0]?.value;
      if (!doc) {
        return text(`BoilerClasses returned empty detail for "${detailId}".`, true);
      }
      return text(formatBoilerClassDetail(doc, secRes.sections ?? []));
    },
  );
}
