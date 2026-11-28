import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { browserFetch } from "../lib/browser.js";
import { text, type ToolResult } from "../lib/result.js";

const RMP_GRAPHQL_URL = "https://www.ratemyprofessors.com/graphql";
const BC_RATINGS_BASE = "https://boilerclasses.com/api/ratings";
export const PURDUE_WL_SCHOOL_ID = "U2Nob29sLTc4Mw==";
const FOUND_CACHE_TTL_MS = 6 * 60 * 60_000;
const MISSING_CACHE_TTL_MS = 60 * 60_000;
const MAX_CACHE_ENTRIES = 256;

const RMP_HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  Authorization: "Basic dGVzdDp0ZXN0",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Origin: "https://www.ratemyprofessors.com",
  Referer: "https://www.ratemyprofessors.com/",
};

const TEACHER_SEARCH_QUERY = `
query PurdueTeacherSearch($text: String!, $schoolID: ID!, $first: Int!, $ratingCount: Int!) {
  newSearch {
    teachers(query: { text: $text, schoolID: $schoolID }, first: $first) {
      edges {
        node {
          id
          legacyId
          firstName
          lastName
          department
          avgRating
          avgDifficulty
          numRatings
          wouldTakeAgainPercent
          school { id name }
          teacherRatingTags { tagName tagCount }
          ratings(first: $ratingCount) {
            edges {
              node {
                class
                comment
                date
                difficultyRating
                helpfulRating
                clarityRating
                grade
                wouldTakeAgain
                ratingTags
              }
            }
          }
        }
      }
    }
  }
}`;

const TEACHER_NODE_QUERY = `
query PurdueTeacherById($id: ID!, $ratingCount: Int!) {
  node(id: $id) {
    ... on Teacher {
      id
      legacyId
      firstName
      lastName
      department
      avgRating
      avgDifficulty
      numRatings
      wouldTakeAgainPercent
      school { id name }
      teacherRatingTags { tagName tagCount }
      ratings(first: $ratingCount) {
        edges {
          node {
            class
            comment
            date
            difficultyRating
            helpfulRating
            clarityRating
            grade
            wouldTakeAgain
            ratingTags
          }
        }
      }
    }
  }
}`;

export interface RmpReviewNode {
  class?: string | null;
  comment?: string | null;
  date?: string | null;
  difficultyRating?: number | null;
  helpfulRating?: number | null;
  clarityRating?: number | null;
  grade?: string | null;
  wouldTakeAgain?: number | null;
  ratingTags?: string | null;
}

export interface RmpTeacherNode {
  id: string;
  legacyId: number;
  firstName: string;
  lastName: string;
  department?: string | null;
  avgRating: number;
  avgDifficulty: number;
  numRatings: number;
  wouldTakeAgainPercent: number;
  school?: { id?: string; name?: string } | null;
  teacherRatingTags?: Array<{ tagName: string; tagCount: number }>;
  ratings?: {
    edges?: Array<{ node?: RmpReviewNode | null }>;
  };
}

export interface RmpTeacherSummary {
  id: string;
  legacyId: number;
  name: string;
  department: string;
  avgRating: number;
  avgDifficulty: number;
  numRatings: number;
  wouldTakeAgainPercent: number;
  url: string;
  topTags: string[];
}

const rmpCache = new Map<string, { at: number; ttlMs: number; value: unknown }>();
const inFlightLookups = new Map<string, Promise<RmpTeacherSummary | null>>();

function getCached<T>(key: string): { hit: true; value: T } | { hit: false } {
  const entry = rmpCache.get(key);
  if (!entry) return { hit: false };
  if (Date.now() - entry.at > entry.ttlMs) {
    rmpCache.delete(key);
    return { hit: false };
  }
  return { hit: true, value: entry.value as T };
}

function setCached(key: string, value: unknown, ttlMs = FOUND_CACHE_TTL_MS): void {
  if (rmpCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = rmpCache.keys().next().value;
    if (oldest) rmpCache.delete(oldest);
  }
  rmpCache.set(key, { at: Date.now(), ttlMs, value });
}

function tokenizeName(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Normalize `"CS 38100"`, `"CS 381"`, `"STAT41600"` -> `"CS381"`, `"STAT416"`
 * because RMP reviews store Purdue courses without trailing `"00"` or spaces.
 */
export function normalizeRmpCourseCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  return cleaned.replace(/^([A-Z]{2,6}\d{3})00([A-Z]?)$/, "$1$2");
}

/**
 * Score candidate RMP teachers against a Banner/catalog instructor name.
 * Handles middle-name omissions (`"Paul A Valiant"` -> `"Paul Valiant"`) and
 * middle-name nicknames (`"Christos Alexandros Psomas"` -> `"Alex Psomas"`).
 */
export function pickBestRmpTeacher(
  queryName: string,
  candidates: readonly RmpTeacherNode[],
): RmpTeacherNode | null {
  const qTokens = tokenizeName(queryName);
  if (!qTokens.length || !candidates.length) return null;
  const qFirst = qTokens[0];
  const qLast = qTokens[qTokens.length - 1];
  const qMiddleAndFirst = qTokens.slice(0, -1);

  let best: { node: RmpTeacherNode; score: number } | null = null;
  for (const node of candidates) {
    const fTokens = tokenizeName(node.firstName ?? "");
    const lTokens = tokenizeName(node.lastName ?? "");
    const tFirst = fTokens[0] ?? "";
    const tLast = lTokens[lTokens.length - 1] ?? "";

    // Require last name match when query contains >= 2 tokens.
    if (qTokens.length >= 2 && tLast !== qLast && !lTokens.includes(qLast)) {
      continue;
    }

    let score = 0;
    if (tLast === qLast) score += 40;
    if (tFirst === qFirst) {
      score += 50;
    } else if (
      qMiddleAndFirst.some(
        (m) => m === tFirst || (m.length >= 3 && tFirst.length >= 3 && (m.includes(tFirst) || tFirst.includes(m))),
      )
    ) {
      // Matches middle-name nickname such as "Christos Alexandros Psomas" -> "Alex Psomas".
      score += 35;
    } else if (tFirst && qFirst && tFirst[0] === qFirst[0]) {
      score += 15;
    } else if (qTokens.length >= 2) {
      // Last name matched, but first name didn't — only allow if rating count exists, lightly scored.
      score += 1;
    }

    if (score >= 45 || (qTokens.length === 1 && candidates.length >= 1)) {
      const tieBreak = score * 1000 + Math.min(node.numRatings ?? 0, 999);
      if (!best || tieBreak > best.score) {
        best = { node, score: tieBreak };
      }
    }
  }

  return best ? best.node : null;
}

export function professorUrl(legacyId: number): string {
  return `https://www.ratemyprofessors.com/professor/${legacyId}`;
}

export function toTeacherSummary(node: RmpTeacherNode): RmpTeacherSummary {
  const topTags = [...(node.teacherRatingTags ?? [])]
    .sort((a, b) => (b.tagCount ?? 0) - (a.tagCount ?? 0))
    .slice(0, 5)
    .map((t) => `${t.tagName} (${t.tagCount})`);
  return {
    id: node.id,
    legacyId: node.legacyId,
    name: `${node.firstName} ${node.lastName}`.trim(),
    department: node.department?.trim() || "Unknown Dept",
    avgRating: node.avgRating ?? 0,
    avgDifficulty: node.avgDifficulty ?? 0,
    numRatings: node.numRatings ?? 0,
    wouldTakeAgainPercent: node.wouldTakeAgainPercent ?? -1,
    url: professorUrl(node.legacyId),
    topTags,
  };
}

async function rmpGraphql<T>(
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const res = await browserFetch(RMP_GRAPHQL_URL, {
    method: "POST",
    headers: RMP_HEADERS,
    body: JSON.stringify({ query, variables }),
    timeoutMs: 12_000,
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`RateMyProfessors returned HTTP ${res.status}: ${body.slice(0, 180)}`);
  }
  const parsed = JSON.parse(body) as { data?: T; errors?: Array<{ message?: string }> };
  if (parsed.errors?.length && !parsed.data) {
    throw new Error(`RateMyProfessors GraphQL error: ${parsed.errors[0]?.message ?? "unknown"}`);
  }
  if (!parsed.data) {
    throw new Error("RateMyProfessors returned empty response.");
  }
  return parsed.data;
}

async function searchViaBoilerClassesFallback(query: string): Promise<RmpTeacherNode[]> {
  try {
    const url = `${BC_RATINGS_BASE}/searchTeacher?name=${encodeURIComponent(query.trim())}&id=${encodeURIComponent(PURDUE_WL_SCHOOL_ID)}`;
    const res = await browserFetch(url, { timeoutMs: 8_000 });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      prof?: Array<{
        id: string;
        legacyId?: number;
        firstName: string;
        lastName: string;
        department?: string;
        avgRating?: number;
        avgDifficulty?: number;
        numRatings?: number;
        wouldTakeAgainPercent?: number;
      }>;
    };
    const hits = data.prof ?? [];
    if (!hits.length) return [];
    // Enrich top hit with getTeacher for detailed stats if avgRating missing.
    const top = hits[0];
    if (top && top.avgRating === undefined) {
      const detailRes = await browserFetch(
        `${BC_RATINGS_BASE}/getTeacher?id=${encodeURIComponent(top.id)}`,
        { timeoutMs: 8_000 },
      ).catch(() => null);
      if (detailRes?.ok) {
        const detailJson = (await detailRes.json()) as { RMPrating?: RmpTeacherNode };
        if (detailJson.RMPrating) {
          return [detailJson.RMPrating];
        }
      }
    }
    return hits.map((h) => ({
      id: h.id,
      legacyId: h.legacyId ?? 0,
      firstName: h.firstName,
      lastName: h.lastName,
      department: h.department ?? "",
      avgRating: h.avgRating ?? 0,
      avgDifficulty: h.avgDifficulty ?? 0,
      numRatings: h.numRatings ?? 0,
      wouldTakeAgainPercent: h.wouldTakeAgainPercent ?? -1,
    }));
  } catch {
    return [];
  }
}

async function searchPurdueTeachersRaw(
  query: string,
  first = 8,
  ratingCount = 6,
): Promise<RmpTeacherNode[]> {
  const cacheKey = `search:${query.trim().toLowerCase()}:${first}:${ratingCount}`;
  const cached = getCached<RmpTeacherNode[]>(cacheKey);
  if (cached.hit) return cached.value;

  let nodes: RmpTeacherNode[] = [];
  try {
    const data = await rmpGraphql<{
      newSearch?: { teachers?: { edges?: Array<{ node?: RmpTeacherNode | null }> } };
    }>(TEACHER_SEARCH_QUERY, {
      text: query.trim(),
      schoolID: PURDUE_WL_SCHOOL_ID,
      first,
      ratingCount,
    });

    nodes = (data.newSearch?.teachers?.edges ?? [])
      .map((e) => e.node)
      .filter((n): n is RmpTeacherNode => Boolean(n && n.legacyId));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/\bHTTP (?:403|429)\b/.test(msg)) {
      throw err;
    }
    nodes = await searchViaBoilerClassesFallback(query);
  }

  setCached(
    cacheKey,
    nodes,
    nodes.length ? FOUND_CACHE_TTL_MS : MISSING_CACHE_TTL_MS,
  );
  return nodes;
}

/**
 * Look up a Purdue WL professor on RateMyProfessors by name (handling middle-name
 * differences via last-name fallback and deduplicating in-flight requests).
 * Returns `null` silently on error so schedule planning stays resilient.
 */
export async function fetchPurdueRmpProfessor(
  instructorName: string,
  ratingCount = 3,
): Promise<RmpTeacherSummary | null> {
  const clean = instructorName.trim();
  if (!clean) return null;
  const cacheKey = `summary:${clean.toLowerCase()}`;
  const cached = getCached<RmpTeacherSummary | null>(cacheKey);
  if (cached.hit) return cached.value;

  const inflight = inFlightLookups.get(cacheKey);
  if (inflight) return inflight;

  const work = (async (): Promise<RmpTeacherSummary | null> => {
    try {
      let candidates = await searchPurdueTeachersRaw(clean, 6, ratingCount);
      let picked = pickBestRmpTeacher(clean, candidates);
      if (!picked) {
        const tokens = tokenizeName(clean);
        const lastName = tokens[tokens.length - 1];
        if (tokens.length >= 2 && lastName) {
          candidates = await searchPurdueTeachersRaw(lastName, 10, ratingCount);
          picked = pickBestRmpTeacher(clean, candidates);
        }
      }
      const summary = picked ? toTeacherSummary(picked) : null;
      setCached(cacheKey, summary, summary ? FOUND_CACHE_TTL_MS : MISSING_CACHE_TTL_MS);
      return summary;
    } catch {
      return null;
    } finally {
      inFlightLookups.delete(cacheKey);
    }
  })();

  inFlightLookups.set(cacheKey, work);
  return work;
}

export function formatRmpSearchResults(
  query: string,
  teachers: readonly RmpTeacherNode[],
): string {
  if (!teachers.length) {
    return `No Purdue West Lafayette professors matched "${query}" on RateMyProfessors.`;
  }

  const lines = [`RateMyProfessors (Purdue West Lafayette) — "${query}" (${teachers.length} match(es))`];
  for (const t of teachers) {
    const s = toTeacherSummary(t);
    const wta =
      s.wouldTakeAgainPercent >= 0 ? ` · ${Math.round(s.wouldTakeAgainPercent)}% retake` : "";
    lines.push("");
    lines.push(
      `${s.name} (${s.department}) — ${s.avgRating.toFixed(1)}/5 · diff ${s.avgDifficulty.toFixed(1)}/5 · ${s.numRatings} ratings${wta}`,
    );
    if (s.topTags.length) {
      lines.push(`  Tags: ${s.topTags.join(", ")}`);
    }
    lines.push(`  Profile (legacyId ${s.legacyId}): ${s.url}`);
  }
  return lines.join("\n");
}

export function formatRmpProfessorReviews(
  teacher: RmpTeacherNode,
  opts: { course?: string; limit?: number } = {},
): string {
  const s = toTeacherSummary(teacher);
  const wta =
    s.wouldTakeAgainPercent >= 0 ? `${Math.round(s.wouldTakeAgainPercent)}% would take again` : "retake % n/a";
  const out = [
    `${s.name} — ${s.department} (Purdue University - West Lafayette)`,
    `Overall: ${s.avgRating.toFixed(1)}/5 · Difficulty: ${s.avgDifficulty.toFixed(1)}/5 · ${s.numRatings} ratings · ${wta}`,
    `Profile: ${s.url}`,
  ];
  if (s.topTags.length) {
    out.push(`Top Tags: ${s.topTags.join(", ")}`);
  }

  const rawReviews = (teacher.ratings?.edges ?? [])
    .map((e) => e.node)
    .filter((r): r is RmpReviewNode => Boolean(r));

  const targetCourse = opts.course ? normalizeRmpCourseCode(opts.course) : "";
  const filtered = targetCourse
    ? rawReviews.filter((r) => normalizeRmpCourseCode(r.class ?? "") === targetCourse)
    : rawReviews;

  out.push("");
  if (!filtered.length) {
    out.push(
      targetCourse
        ? `No recent RateMyProfessors comments matched "${opts.course}" (${rawReviews.length} total recent reviews fetched).`
        : "No recent written reviews available.",
    );
    return out.join("\n");
  }

  const shown = filtered.slice(0, opts.limit ?? 6);
  out.push(
    `Recent Reviews${targetCourse ? ` for ${targetCourse}` : ""} (${shown.length} shown of ${filtered.length}):`,
  );
  for (const r of shown) {
    const dateShort = (r.date ?? "").slice(0, 10) || "date n/a";
    const cls = r.class?.trim() || "Course n/a";
    const quality = r.clarityRating ?? r.helpfulRating ?? "?";
    const grade = r.grade?.trim() ? ` · Grade ${r.grade.trim()}` : "";
    const tags = r.ratingTags?.trim() ? ` [${r.ratingTags.split("--").filter(Boolean).join(", ")}]` : "";
    const comment = (r.comment ?? "").replace(/\s+/g, " ").trim();
    out.push("");
    out.push(`  [${dateShort}] ${cls} — Quality ${quality}/5 · Diff ${r.difficultyRating ?? "?"}/5${grade}${tags}`);
    if (comment) {
      out.push(`    "${comment.length > 340 ? `${comment.slice(0, 340)}…` : comment}"`);
    }
  }
  return out.join("\n");
}

export function registerRateMyProfessors(server: McpServer): void {
  server.registerTool(
    "rmp_search_professors",
    {
      title: "Search Purdue West Lafayette professors on RateMyProfessors",
      description:
        "Search Purdue West Lafayette professors on ratemyprofessors.com for overall quality rating, difficulty, would-take-again %, tags, and profile URLs.",
      inputSchema: {
        query: z.string().min(2).describe("Professor name or last name, e.g. 'Valiant', 'Psomas', 'Tindel'."),
        department: z
          .string()
          .optional()
          .describe("Optional department filter, e.g. 'Computer Science' or 'Mathematics'."),
        limit: z.number().int().min(1).max(15).optional().describe("Max matches to return. Default 8."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, department, limit }): Promise<ToolResult> => {
      const cap = limit ?? 8;
      let teachers = await searchPurdueTeachersRaw(query, cap, 2);
      if (!teachers.length) {
        const tokens = tokenizeName(query);
        const last = tokens[tokens.length - 1];
        if (tokens.length >= 2 && last) {
          teachers = await searchPurdueTeachersRaw(last, cap + 4, 2);
        }
      }
      if (department?.trim()) {
        const deptLow = department.trim().toLowerCase();
        teachers = teachers.filter((t) => (t.department ?? "").toLowerCase().includes(deptLow));
      }
      return text(formatRmpSearchResults(query, teachers.slice(0, cap)));
    },
  );

  server.registerTool(
    "rmp_professor_reviews",
    {
      title: "Read Purdue professor ratings, tags & student reviews on RateMyProfessors",
      description:
        "Fetch detailed student reviews, tags, difficulty, and course-specific comments for one Purdue West Lafayette professor from ratemyprofessors.com.",
      inputSchema: {
        professor: z
          .string()
          .min(2)
          .describe("Professor name (e.g. 'Paul Valiant', 'Christos Alexandros Psomas') or numeric RMP legacyId."),
        course: z
          .string()
          .optional()
          .describe("Optional course code filter, e.g. 'CS 38100' or 'STAT 416'."),
        limit: z.number().int().min(1).max(15).optional().describe("Max reviews to display. Default 6."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ professor, course, limit }): Promise<ToolResult> => {
      const clean = professor.trim();
      const reviewFetchCount = course ? 20 : Math.max(limit ?? 6, 10);
      let teacher: RmpTeacherNode | null = null;

      if (/^\d{4,10}$/.test(clean)) {
        const relayId = Buffer.from(`Teacher-${clean}`, "utf8").toString("base64");
        const data = await rmpGraphql<{ node?: RmpTeacherNode | null }>(TEACHER_NODE_QUERY, {
          id: relayId,
          ratingCount: reviewFetchCount,
        });
        teacher = data.node ?? null;
      } else {
        let candidates = await searchPurdueTeachersRaw(clean, 6, reviewFetchCount);
        teacher = pickBestRmpTeacher(clean, candidates);
        if (!teacher) {
          const tokens = tokenizeName(clean);
          const last = tokens[tokens.length - 1];
          if (tokens.length >= 2 && last) {
            candidates = await searchPurdueTeachersRaw(last, 10, reviewFetchCount);
            teacher = pickBestRmpTeacher(clean, candidates);
          }
        }
      }

      if (!teacher) {
        return text(`No Purdue West Lafayette professor named "${clean}" was found on RateMyProfessors.`, true);
      }

      return text(formatRmpProfessorReviews(teacher, { course, limit }));
    },
  );
}
