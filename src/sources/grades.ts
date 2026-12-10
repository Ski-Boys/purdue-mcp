import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getJSON, qs } from "../lib/http.js";
import { text, type ToolResult } from "../lib/result.js";

const BASE = "https://www.boilergrades.com/api";
const GRADES_CACHE_TTL_MS = 6 * 60 * 60_000; // 6h

const GRADE_POINTS: Array<[keyof BoilerGradesRow, string, number]> = [
  ["a_plus", "A+", 4.0],
  ["a", "A", 4.0],
  ["a_minus", "A-", 3.7],
  ["b_plus", "B+", 3.3],
  ["b", "B", 3.0],
  ["b_minus", "B-", 2.7],
  ["c_plus", "C+", 2.3],
  ["c", "C", 2.0],
  ["c_minus", "C-", 1.7],
  ["d_plus", "D+", 1.3],
  ["d", "D", 1.0],
  ["d_minus", "D-", 0.7],
  ["f", "F", 0.0],
];

const A_KEYS: Array<keyof BoilerGradesRow> = ["a_plus", "a", "a_minus"];
const B_KEYS: Array<keyof BoilerGradesRow> = ["b_plus", "b", "b_minus"];
const C_KEYS: Array<keyof BoilerGradesRow> = ["c_plus", "c", "c_minus"];
const D_KEYS: Array<keyof BoilerGradesRow> = ["d_plus", "d", "d_minus"];
const F_KEYS: Array<keyof BoilerGradesRow> = ["f", "fn"];
const W_KEYS: Array<keyof BoilerGradesRow> = ["w", "w_f", "w_n", "w_u"];

export type BoilerGradesRow = {
  id?: number;
  subject: string;
  subject_desc?: string | null;
  course_num: number;
  title: string;
  academic_period: number | null;
  academic_period_desc: string | null;
  section: string | null;
  crn: number | null;
  instructor: string | null;
  a?: string | null;
  a_minus?: string | null;
  a_plus?: string | null;
  au?: string | null;
  b?: string | null;
  b_minus?: string | null;
  b_plus?: string | null;
  c?: string | null;
  c_minus?: string | null;
  c_plus?: string | null;
  d?: string | null;
  d_minus?: string | null;
  d_plus?: string | null;
  e?: string | null;
  f?: string | null;
  fn?: string | null;
  i?: string | null;
  i_f?: string | null;
  n?: string | null;
  ns?: string | null;
  p?: string | null;
  p_i?: string | null;
  s?: string | null;
  s_i?: string | null;
  u?: string | null;
  w?: string | null;
  w_f?: string | null;
  w_n?: string | null;
  w_u?: string | null;
  blank?: string | null;
};

export type GradeAggregate = {
  sections: number;
  avgGpa: number | null;
  pctA: number;
  pctB: number;
  pctC: number;
  pctD: number;
  pctF: number;
  pctW: number;
  pctDfw: number;
};

/**
 * Normalize a Purdue course code into `"SUBJ NNNNN"` format required by
 * BoilerGrades' `/api/grades?course=...` endpoint (omitting the space causes
 * an upstream prepared-statement error). Short numbers like `"CS 180"` or
 * `"MA261"` are zero-padded on the right (`"CS 18000"`, `"MA 26100"`).
 */
export function normalizeCourseQuery(input: string): string | null {
  const m = /^\s*([A-Za-z&]+)\s*-?\s*(\d{1,5})\s*$/.exec(input);
  if (!m) return null;
  const subject = m[1].toUpperCase();
  const digits = m[2].length < 5 ? m[2].padEnd(5, "0") : m[2];
  return `${subject} ${digits}`;
}

function parsePct(v: string | null | undefined): number {
  if (!v) return 0;
  const n = Number.parseFloat(String(v).replace("%", ""));
  return Number.isFinite(n) ? n : 0;
}

function sumKeys(row: BoilerGradesRow, keys: Array<keyof BoilerGradesRow>): number {
  let sum = 0;
  for (const k of keys) sum += parsePct(row[k] as string | null | undefined);
  return sum;
}

/**
 * Compute unweighted per-section averages for GPA (4.0 scale over A+..F),
 * letter buckets, and %DFW across BoilerGrades rows.
 */
export function computeGradeStats(rows: BoilerGradesRow[]): GradeAggregate {
  if (!rows.length) {
    return {
      sections: 0,
      avgGpa: null,
      pctA: 0,
      pctB: 0,
      pctC: 0,
      pctD: 0,
      pctF: 0,
      pctW: 0,
      pctDfw: 0,
    };
  }

  let gpaSum = 0;
  let gpaCount = 0;
  let aSum = 0;
  let bSum = 0;
  let cSum = 0;
  let dSum = 0;
  let fSum = 0;
  let wSum = 0;

  for (const row of rows) {
    let pointsWeighted = 0;
    let gradedPct = 0;
    for (const [key, , pts] of GRADE_POINTS) {
      const pct = parsePct(row[key] as string | null | undefined);
      pointsWeighted += pct * pts;
      gradedPct += pct;
    }
    if (gradedPct > 0) {
      gpaSum += pointsWeighted / gradedPct;
      gpaCount += 1;
    }
    aSum += sumKeys(row, A_KEYS);
    bSum += sumKeys(row, B_KEYS);
    cSum += sumKeys(row, C_KEYS);
    dSum += sumKeys(row, D_KEYS);
    fSum += sumKeys(row, F_KEYS);
    wSum += sumKeys(row, W_KEYS);
  }

  const n = rows.length;
  const pctA = aSum / n;
  const pctB = bSum / n;
  const pctC = cSum / n;
  const pctD = dSum / n;
  const pctF = fSum / n;
  const pctW = wSum / n;

  return {
    sections: n,
    avgGpa: gpaCount > 0 ? gpaSum / gpaCount : null,
    pctA,
    pctB,
    pctC,
    pctD,
    pctF,
    pctW,
    pctDfw: pctD + pctF + pctW,
  };
}

function isCourseIndexEntry(s: string): boolean {
  return /^[A-Z&]+\d{5}$/.test(s);
}

/**
 * Fuzzy-match an instructor query (e.g. `"Dunsmore"`, `"Hubert Dunsmore"`,
 * `"Dunsmore, Hubert E."`) against BoilerGrades' `/api/indexes` entries.
 */
export function matchInstructorIndex(
  query: string,
  indexes: Array<string | null | undefined>,
): { exact: string | null; matches: string[] } {
  const q = query.trim();
  const qLower = q.toLowerCase();
  const instructors = indexes.filter(
    (x): x is string => typeof x === "string" && x.trim().length > 0 && !isCourseIndexEntry(x.trim()),
  );

  const exact = instructors.find((name) => name.toLowerCase() === qLower) ?? null;
  if (exact) return { exact, matches: [exact] };

  const tokens = qLower.split(/[\s,]+/).filter(Boolean);
  if (!tokens.length) return { exact: null, matches: [] };

  const scored: Array<{ name: string; score: number }> = [];
  for (const name of instructors) {
    const lower = name.toLowerCase();
    const parts = lower.split(/[\s,.]+/).filter(Boolean);
    const hits = tokens.filter((t) => parts.some((p) => p.startsWith(t)) || lower.includes(t));
    if (hits.length !== tokens.length) continue;

    let score = 0;
    if (lower.startsWith(qLower)) score += 50;
    if (parts[0] === tokens[0]) score += 30;
    for (const t of tokens) {
      if (parts.includes(t)) score += 10;
    }
    scored.push({ name, score });
  }

  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const matches = scored.slice(0, 10).map((s) => s.name);
  return { exact: matches.length === 1 ? matches[0] : null, matches };
}

function termSortKey(row: BoilerGradesRow): number {
  if (typeof row.academic_period === "number" && row.academic_period > 0) {
    return row.academic_period;
  }
  const desc = row.academic_period_desc ?? "";
  const m = /^(Spring|Summer|Fall)\s+(\d{4})$/i.exec(desc.trim());
  if (!m) return 0;
  const year = Number(m[2]);
  const season = m[1].toLowerCase();
  if (season === "fall") return (year + 1) * 100 + 10;
  if (season === "spring") return year * 100 + 20;
  return year * 100 + 30;
}

function formatStatsLine(label: string, stats: GradeAggregate): string {
  const gpa = stats.avgGpa !== null ? stats.avgGpa.toFixed(2) : "n/a";
  return (
    `${label} — ${stats.sections} sec · avg GPA ${gpa} · ` +
    `A ${stats.pctA.toFixed(1)}% · B ${stats.pctB.toFixed(1)}% · C ${stats.pctC.toFixed(1)}% · ` +
    `DFW ${stats.pctDfw.toFixed(1)}%`
  );
}

export function formatBoilerGradesReport(opts: {
  heading: string;
  rows: BoilerGradesRow[];
  groupBy: "instructor" | "course";
  term?: string;
  limit?: number;
  note?: string;
}): string {
  let rows = opts.rows;
  if (opts.term) {
    const t = opts.term.trim().toLowerCase();
    rows = rows.filter(
      (r) =>
        String(r.academic_period ?? "") === t ||
        (r.academic_period_desc ?? "").toLowerCase().includes(t),
    );
  }

  if (!rows.length) {
    return `No BoilerGrades records found for ${opts.heading}${opts.term ? ` in "${opts.term}"` : ""}.`;
  }

  const maxGroups = opts.limit ?? 15;
  const overall = computeGradeStats(rows);

  const grouped = new Map<string, BoilerGradesRow[]>();
  for (const row of rows) {
    const key =
      opts.groupBy === "instructor"
        ? row.instructor?.trim() || "Unknown instructor"
        : `${row.subject} ${row.course_num}${row.title ? ` (${row.title})` : ""}`;
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }

  const groupStats = [...grouped.entries()]
    .map(([key, groupRows]) => ({
      key,
      stats: computeGradeStats(groupRows),
      latest: Math.max(...groupRows.map(termSortKey)),
    }))
    .sort((a, b) => b.stats.sections - a.stats.sections || b.latest - a.latest || a.key.localeCompare(b.key));

  const recent = [...rows]
    .sort((a, b) => termSortKey(b) - termSortKey(a) || (a.section ?? "").localeCompare(b.section ?? ""))
    .slice(0, Math.min(8, maxGroups));

  const lines: string[] = [opts.heading];
  if (opts.note) lines.push(opts.note);
  lines.push(formatStatsLine("Overall (section-weighted)", overall));
  lines.push("");
  lines.push(
    opts.groupBy === "instructor"
      ? `By instructor (${Math.min(maxGroups, groupStats.length)} of ${groupStats.length}):`
      : `By course (${Math.min(maxGroups, groupStats.length)} of ${groupStats.length}):`,
  );
  for (const g of groupStats.slice(0, maxGroups)) {
    lines.push(`  ${formatStatsLine(g.key, g.stats)}`);
  }

  lines.push("");
  lines.push(`Recent sections (${recent.length} of ${rows.length}):`);
  for (const r of recent) {
    const s = computeGradeStats([r]);
    const gpa = s.avgGpa !== null ? s.avgGpa.toFixed(2) : "n/a";
    const term = r.academic_period_desc ?? (r.academic_period ? String(r.academic_period) : "Unknown term");
    const sec = r.section ? ` §${r.section}` : "";
    const who = r.instructor ?? "Instructor TBA";
    lines.push(
      `  ${term} · ${r.subject} ${r.course_num}${sec} · ${who} — GPA ${gpa} (A ${s.pctA.toFixed(1)}%, DFW ${s.pctDfw.toFixed(1)}%)`,
    );
  }

  return lines.join("\n");
}

/**
 * Fetch instructor-keyed historical grade aggregates for one course from BoilerGrades.
 * Returns an empty map on parse/upstream failure so callers can degrade gracefully.
 */
export async function fetchBoilerGradesByCourse(
  course: string,
): Promise<Map<string, GradeAggregate>> {
  const out = new Map<string, GradeAggregate>();
  const normalized = normalizeCourseQuery(course);
  if (!normalized) return out;
  try {
    const rows = await getJSON<BoilerGradesRow[]>(
      `${BASE}/grades${qs({ course: normalized })}`,
      { ttlMs: GRADES_CACHE_TTL_MS },
    );
    const grouped = new Map<string, BoilerGradesRow[]>();
    for (const row of rows) {
      const instr = row.instructor?.trim();
      if (!instr) continue;
      const list = grouped.get(instr) ?? [];
      list.push(row);
      grouped.set(instr, list);
    }
    for (const [instr, groupRows] of grouped.entries()) {
      out.set(instr, computeGradeStats(groupRows));
    }
  } catch {
    // Non-fatal: schedule planning still works without BoilerGrades enrichment.
  }
  return out;
}

export function registerGrades(server: McpServer) {
  server.registerTool(
    "course_grades",
    {
      title: "Historical course & instructor grades",
      description:
        "Historical Purdue grade distributions, average GPA, %A, and %DFW by course (e.g. 'CS 18000' or 'CS 180') or instructor (e.g. 'Dunsmore, Hubert E.' or 'Dunsmore'). Covers Summer 2016 through Spring 2026. Source: BoilerGrades (public records).",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        course: z
          .string()
          .optional()
          .describe("Course code, e.g. 'CS 18000', 'CS 180', 'MA 261'."),
        instructor: z
          .string()
          .optional()
          .describe("Instructor name, e.g. 'Dunsmore, Hubert E.' or 'Dunsmore'."),
        term: z
          .string()
          .optional()
          .describe("Optional term filter, e.g. 'Spring 2026' or '202620'."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Max instructor/course breakdown rows to show. Default 15."),
      },
    },
    async ({ course, instructor, term, limit }): Promise<ToolResult> => {
      if (!course?.trim() && !instructor?.trim()) {
        return text("Provide either `course` (e.g. 'CS 18000') or `instructor` (e.g. 'Dunsmore, Hubert E.').", true);
      }

      if (course?.trim()) {
        const normalized = normalizeCourseQuery(course);
        if (!normalized) {
          return text(`Could not parse course "${course}". Use subject + number like "CS 18000" or "CS 180".`, true);
        }
        let rows = await getJSON<BoilerGradesRow[]>(
          `${BASE}/grades${qs({ course: normalized })}`,
          { ttlMs: GRADES_CACHE_TTL_MS },
        );
        if (instructor?.trim()) {
          const iLower = instructor.trim().toLowerCase();
          rows = rows.filter((r) => (r.instructor ?? "").toLowerCase().includes(iLower));
        }
        const titleCounts = new Map<string, number>();
        for (const r of rows) {
          if (r.title) titleCounts.set(r.title, (titleCounts.get(r.title) ?? 0) + 1);
        }
        const topTitle = [...titleCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
        const heading = topTitle ? `${normalized} — ${topTitle}` : normalized;
        return text(
          formatBoilerGradesReport({
            heading,
            rows,
            groupBy: "instructor",
            term,
            limit,
          }),
        );
      }

      const queryName = instructor!.trim();
      const indexes = await getJSON<Array<string | null>>(`${BASE}/indexes`, {
        ttlMs: GRADES_CACHE_TTL_MS,
      });
      const { exact, matches } = matchInstructorIndex(queryName, indexes);
      if (!matches.length) {
        return text(`No BoilerGrades instructor matches "${queryName}".`);
      }

      const chosen = exact ?? matches[0];
      const rows = await getJSON<BoilerGradesRow[]>(
        `${BASE}/grades${qs({ instructor: chosen })}`,
        { ttlMs: GRADES_CACHE_TTL_MS },
      );
      const others = matches.filter((m) => m !== chosen);
      const note =
        !exact && others.length
          ? `Matched "${chosen}" (other close matches: ${others.slice(0, 5).join("; ")})`
          : undefined;

      return text(
        formatBoilerGradesReport({
          heading: `Instructor: ${chosen}`,
          rows,
          groupBy: "course",
          term,
          limit,
          note,
        }),
      );
    },
  );
}
