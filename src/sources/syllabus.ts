import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { authenticatedFetch, type EntraServiceConfig } from "../lib/entra-auth.js";
import { getServiceSession } from "../lib/entra-store.js";
import { BROWSER_UA, directFetch, PublicCookieJar, stripHtml } from "../lib/http.js";
import { TtlCache } from "../lib/ttl-cache.js";
import { text, type ToolResult } from "../lib/result.js";
import { padCourseNumber, runWithEntraHandling } from "./banner.js";
import {
  formatCourseInsightsCompact,
  searchCourseInsightsForCourse,
} from "./course-insights.js";

const BASE = "https://purdue.simplesyllabus.com";
const SYLLABUS_CACHE_TTL_MS = 60 * 60_000; // 1h

const syllabusPublicJar = new PublicCookieJar();
const syllabusSearchCache = new TtlCache<SyllabusSearchResult>({ maxEntries: 256 });
const syllabusTermsCache = new TtlCache<string>({ maxEntries: 4 });
const syllabusPublicDetailCache = new TtlCache<SyllabusDetail>({ maxEntries: 256 });

export const SYLLABUS_CONFIG: EntraServiceConfig = {
  service: "syllabus",
  loginUrl: `${BASE}/en-US/syllabus-library`,
  readyUrlMatch: /purdue\.simplesyllabus\.com/i,
  cookieDomains: ["purdue.simplesyllabus.com", "simplesyllabus.com"],
};

export interface SyllabusSummary {
  id?: string;
  code?: string;
  subject?: string;
  number?: string;
  courseCode?: string;
  title?: string;
  term?: string;
  instructor?: string;
  url?: string;
}

export interface SyllabusBlockInfo {
  status: number;
  server: string;
  xCache: string;
  note: string;
}

export interface SyllabusDetail extends SyllabusSummary {
  description?: string;
  grading?: string;
  schedule?: string;
  textbooks?: string;
  extraSections?: Array<{ heading: string; content: string }>;
  blocked?: SyllabusBlockInfo;
}

function cleanText(raw: unknown, max = 1600): string {
  if (raw === null || raw === undefined) return "";
  const str = typeof raw === "string" ? raw : String(raw);
  return stripHtml(str.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " "), max);
}

function buildSyllabusUrl(rec: Record<string, unknown>, codeOrId?: string): string | undefined {
  const direct = rec.url ?? rec.public_url ?? rec.share_url ?? rec.doc_url ?? rec.link;
  if (typeof direct === "string" && direct.trim()) {
    const trimmed = direct.trim();
    return /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `${BASE}${trimmed.startsWith("/") ? "" : "/"}${trimmed}`;
  }
  if (codeOrId) return `${BASE}/en-US/doc/${encodeURIComponent(codeOrId)}`;
  return undefined;
}

function extractInstructor(rec: Record<string, unknown>): string | undefined {
  const raw = rec.instructor ?? rec.instructors ?? rec.faculty ?? rec.editors;
  if (typeof raw === "string") return cleanText(raw, 160) || undefined;
  if (Array.isArray(raw)) {
    const names = raw
      .map((entry) => {
        if (typeof entry === "string") return cleanText(entry, 80);
        if (entry && typeof entry === "object") {
          const obj = entry as Record<string, unknown>;
          return cleanText(obj.name ?? obj.full_name ?? obj.displayName ?? "", 80);
        }
        return "";
      })
      .filter(Boolean);
    if (names.length) return names.join(", ");
  }
  const single = rec.instructor_name ?? rec.instructorName;
  if (typeof single === "string") return cleanText(single, 160) || undefined;
  return undefined;
}

function extractSummaryFromRecord(rec: Record<string, unknown>): SyllabusSummary {
  const id = rec.id !== undefined ? String(rec.id) : undefined;
  const code = rec.code ? String(rec.code) : rec.doc_code ? String(rec.doc_code) : undefined;
  const rawTitle = cleanText(rec.title ?? rec.course_title ?? rec.courseTitle ?? rec.name ?? "", 200);
  const subTitle = cleanText(rec.sub_title ?? rec.subtitle ?? "", 200);
  // Live Simple Syllabus library items use title = "CS (WL) 18000 BLK" and sub_title = course title.
  const codeFromTitle = /^([A-Z]{2,5})\s*(?:\([A-Z]{2,4}\)\s*)?(\d{3,5}[A-Z]?)\b/i.exec(rawTitle);

  const subject =
    cleanText(rec.subject ?? rec.subject_code ?? rec.subjectCode ?? "", 24) ||
    codeFromTitle?.[1]?.toUpperCase() ||
    undefined;
  const number =
    cleanText(rec.course_number ?? rec.courseNumber ?? rec.number ?? "", 24) ||
    codeFromTitle?.[2]?.toUpperCase() ||
    undefined;
  const courseCode =
    cleanText(rec.course_code ?? rec.courseCode ?? "", 40) ||
    (subject && number ? `${subject} ${number}` : undefined);

  const title =
    (subTitle && codeFromTitle ? `${rawTitle} — ${subTitle}` : subTitle || rawTitle) || undefined;
  const term = cleanText(rec.term ?? rec.term_name ?? rec.termName ?? rec.semester ?? "", 80) || undefined;

  return {
    id,
    code,
    subject,
    number,
    courseCode,
    title,
    term,
    instructor: extractInstructor(rec),
    url: buildSyllabusUrl(rec, code ?? id),
  };
}

export function parseSyllabusSearch(raw: unknown, contentType = ""): SyllabusSummary[] {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (!/html/i.test(contentType) && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
      try {
        return parseSyllabusSearch(JSON.parse(trimmed));
      } catch {
        // Fall through to HTML parsing below.
      }
    }

    const out: SyllabusSummary[] = [];
    const seen = new Set<string>();
    const anchorRe = /<a\b[^>]*href="([^"]*\/(?:en-US\/)?doc\/([^"/?#]+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
    for (const m of trimmed.matchAll(anchorRe)) {
      const href = m[1];
      const code = decodeURIComponent(m[2]);
      if (seen.has(code)) continue;
      seen.add(code);
      const label = cleanText(m[3], 240);
      const courseMatch = /\b([A-Z]{2,5})\s+(\d{3,5}[A-Z]?)\b/.exec(label);
      const url = /^https?:\/\//i.test(href) ? href : `${BASE}${href.startsWith("/") ? "" : "/"}${href}`;
      out.push({
        code,
        subject: courseMatch?.[1],
        number: courseMatch?.[2],
        courseCode: courseMatch ? `${courseMatch[1]} ${courseMatch[2]}` : undefined,
        title: label || undefined,
        url,
      });
    }
    return out;
  }

  let rows: unknown[] = [];
  if (Array.isArray(raw)) {
    rows = raw;
  } else if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const candidate = obj.items ?? obj.docs ?? obj.results ?? obj.data ?? obj.syllabi;
    if (Array.isArray(candidate)) rows = candidate;
  }

  return rows
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
    .map(extractSummaryFromRecord)
    .filter((s) => Boolean(s.code || s.id || s.title || s.courseCode || s.url));
}

function normalizeCourseNumberForms(num: string): string[] {
  const clean = num.trim().toUpperCase();
  const padded = padCourseNumber(clean);
  const short = clean.replace(/00$/, "");
  return [...new Set([clean, padded, short].filter(Boolean))];
}

export type Campus = "wl" | "fw" | "nw" | "all";
export type CampusTag = Exclude<Campus, "all">;

const CAMPUS_TAGS: readonly CampusTag[] = ["wl", "fw", "nw"];
const CAMPUS_LABELS: Record<CampusTag, string> = {
  wl: "West Lafayette",
  fw: "Fort Wayne",
  nw: "Northwest",
};

export function campusFromTag(tag: string): CampusTag | undefined {
  const cleaned = tag.trim().toUpperCase().replace(/^P(?=FW|NW)/, "").toLowerCase();
  return cleaned === "wl" || cleaned === "fw" || cleaned === "nw" ? cleaned : undefined;
}

export function classifyCampus(item: SyllabusSummary): CampusTag | undefined {
  const tagMatch = /\(([A-Z]{2,4})\)/.exec(item.title ?? "");
  if (tagMatch) {
    const fromTag = campusFromTag(tagMatch[1]);
    if (fromTag) return fromTag;
  }
  const termMatch = /^(WL|PFW|PNW)\b/i.exec(item.term ?? "");
  if (termMatch) return campusFromTag(termMatch[1]);
  return undefined;
}

export function filterSyllabusMatches(
  items: SyllabusSummary[],
  opts: { subject: string; number: string; term?: string; instructor?: string },
): SyllabusSummary[] {
  const subj = opts.subject.trim().toUpperCase();
  const numForms = normalizeCourseNumberForms(opts.number);
  const termQ = opts.term?.trim().toLowerCase();
  const instrQ = opts.instructor?.trim().toLowerCase();

  return items.filter((item) => {
    const haystack = [item.courseCode, item.subject, item.number, item.title]
      .filter(Boolean)
      .join(" ")
      .toUpperCase();

    const matchesSubject = item.subject
      ? item.subject.toUpperCase() === subj
      : haystack.includes(subj);
    const matchesNumber = item.number
      ? numForms.includes(item.number.toUpperCase())
      : numForms.some((nf) => new RegExp(`\\b${nf}\\b`, "i").test(haystack));

    if (!matchesSubject || !matchesNumber) return false;
    if (termQ && !(item.term ?? "").toLowerCase().includes(termQ)) return false;
    if (instrQ && !(item.instructor ?? "").toLowerCase().includes(instrQ)) return false;
    return true;
  });
}

function classifySyllabusHeading(heading: string): keyof Pick<
  SyllabusDetail,
  "description" | "grading" | "schedule" | "textbooks"
> | null {
  const h = heading.toLowerCase();
  if (/description|overview|about|course\s*info/.test(h)) return "description";
  if (/grad(e|ing)|evaluation|assessment|scale|weights/.test(h)) return "grading";
  if (/schedule|calendar|outline|topics|weekly|tentative/.test(h)) return "schedule";
  if (/textbook|book|material|resource|reading|supplies/.test(h)) return "textbooks";
  return null;
}

function assignSectionFields(
  target: SyllabusDetail,
  sections: Array<{ heading: string; content: string }>,
): void {
  const extra: Array<{ heading: string; content: string }> = [];
  for (const sec of sections) {
    if (!sec.content) continue;
    const bucket = classifySyllabusHeading(sec.heading);
    if (bucket && !target[bucket]) {
      target[bucket] = sec.content;
    } else if (bucket && target[bucket]) {
      target[bucket] = `${target[bucket]}\n\n${sec.content}`;
    } else if (sec.heading) {
      extra.push(sec);
    }
  }
  if (extra.length) target.extraSections = extra;
}

export function parseSyllabusDetail(raw: unknown, fallback?: SyllabusSummary): SyllabusDetail {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        return parseSyllabusDetail(JSON.parse(trimmed), fallback);
      } catch {
        // Fall through to HTML parsing below.
      }
    }

    const nextData = /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i.exec(trimmed)?.[1];
    if (nextData) {
      try {
        return parseSyllabusDetail(JSON.parse(nextData), fallback);
      } catch {
        // Ignore invalid JSON and parse HTML sections directly.
      }
    }

    const detail: SyllabusDetail = { ...fallback };
    const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(trimmed)?.[1];
    if (h1 && !detail.title) detail.title = cleanText(h1, 200);

    const instrMatch = /Instructor(?:\(s\)|s)?\s*[:<][^A-Za-z0-9]*([^<\n]{2,120})/i.exec(
      stripHtml(trimmed, 8000),
    );
    if (instrMatch && !detail.instructor) {
      detail.instructor = instrMatch[1].trim();
    }

    const sections: Array<{ heading: string; content: string }> = [];
    const headingRe = /<h([2-4])[^>]*>([\s\S]*?)<\/h\1>([\s\S]*?)(?=<h[2-4]\b|<\/main>|$)/gi;
    for (const m of trimmed.matchAll(headingRe)) {
      const heading = cleanText(m[2], 120);
      const content = cleanText(m[3], 1800);
      if (heading && content) sections.push({ heading, content });
    }
    assignSectionFields(detail, sections);
    return detail;
  }

  const root = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const obj =
    (root.doc && typeof root.doc === "object" ? (root.doc as Record<string, unknown>) : null) ??
    (root.syllabus && typeof root.syllabus === "object"
      ? (root.syllabus as Record<string, unknown>)
      : null) ??
    (root.data && typeof root.data === "object" ? (root.data as Record<string, unknown>) : null) ??
    root;

  const summary = extractSummaryFromRecord(obj);
  const detail: SyllabusDetail = {
    ...fallback,
    ...Object.fromEntries(Object.entries(summary).filter(([, v]) => v !== undefined)),
    description: cleanText(obj.description ?? obj.course_description ?? "", 1800) || undefined,
    grading: cleanText(obj.grading ?? obj.grading_policy ?? "", 1800) || undefined,
    schedule: cleanText(obj.schedule ?? obj.course_schedule ?? "", 1800) || undefined,
    textbooks: cleanText(obj.textbooks ?? obj.materials ?? obj.required_materials ?? "", 1800) || undefined,
  };

  const componentList = obj.components ?? obj.sections ?? obj.blocks ?? obj.items;
  if (Array.isArray(componentList)) {
    const sections: Array<{ heading: string; content: string }> = [];
    for (const entry of componentList) {
      if (!entry || typeof entry !== "object") continue;
      const sec = entry as Record<string, unknown>;
      const heading = cleanText(sec.title ?? sec.label ?? sec.heading ?? sec.name ?? "", 120);
      const content = cleanText(sec.body ?? sec.content ?? sec.html ?? sec.value ?? "", 1800);
      if (heading && content) sections.push({ heading, content });
    }
    assignSectionFields(detail, sections);
  }

  return detail;
}

export function formatSyllabus(detail: SyllabusDetail): string {
  const courseHeader = [detail.courseCode, detail.title].filter(Boolean).join(" — ") || "Course Syllabus";
  const meta = [
    detail.term ? `Term: ${detail.term}` : "",
    detail.instructor ? `Instructor: ${detail.instructor}` : "",
    detail.url ? `URL: ${detail.url}` : "",
  ].filter(Boolean);

  const out: string[] = [courseHeader, ...meta];
  if (detail.description) out.push(`\nDescription:\n${detail.description}`);
  if (detail.grading) out.push(`\nGrading:\n${detail.grading}`);
  if (detail.textbooks) out.push(`\nTextbooks & Materials:\n${detail.textbooks}`);
  if (detail.schedule) out.push(`\nSchedule:\n${detail.schedule}`);

  if (detail.extraSections?.length) {
    for (const sec of detail.extraSections.slice(0, 4)) {
      out.push(`\n${sec.heading}:\n${sec.content}`);
    }
  }

  if (detail.blocked) {
    out.push(`\n${detail.blocked.note}`);
    if (detail.url) out.push(`Open ${detail.url} in a browser to view the complete syllabus.`);
  }

  return out.join("\n");
}

function syllabusDetailHasBody(detail: SyllabusDetail): boolean {
  return Boolean(
    detail.description ||
      detail.grading ||
      detail.schedule ||
      detail.textbooks ||
      detail.extraSections?.length,
  );
}

type SyllabusFetchOutcome =
  | { kind: "ok"; body: string; contentType: string }
  | { kind: "blocked"; info: SyllabusBlockInfo }
  | { kind: "not-found" }
  | { kind: "error"; message: string };

async function fetchSyllabusEndpoint(url: string): Promise<SyllabusFetchOutcome> {
  let res: Response;
  try {
    res = await directFetch(url, {
      cookieJar: syllabusPublicJar,
      headers: {
        Accept: "application/json, text/plain, */*",
        "User-Agent": BROWSER_UA,
      },
      timeoutMs: 25_000,
    });
  } catch (err) {
    return { kind: "error", message: err instanceof Error ? err.message : String(err) };
  }
  const server = res.headers.get("server") ?? "";
  const xCache = res.headers.get("x-cache") ?? "";
  const body = await res.text();
  if (res.status === 403 && /cloudfront/i.test(server) && /request blocked/i.test(body)) {
    return {
      kind: "blocked",
      info: {
        status: res.status,
        server: server || "unknown",
        xCache,
        note: `Purdue Simple Syllabus blocked this request with its CloudFront WAF (HTTP ${res.status}${xCache ? `, ${xCache}` : ""}): the site's bot rule rejects automated clients that do not present a browser-like User-Agent, and no credentials bypass it. The tool does not spoof a browser identity, so it cannot fetch the full syllabus body.`,
      },
    };
  }
  if (res.status === 404) return { kind: "not-found" };
  if (!res.ok) {
    return { kind: "error", message: `Simple Syllabus returned ${res.status} for ${url}` };
  }
  return { kind: "ok", body, contentType: res.headers.get("content-type") ?? "" };
}

interface SyllabusSearchInput {
  subject?: string;
  number?: string;
  query?: string;
  campus?: Campus;
  includeAllTerms?: boolean;
  maxPages?: number;
  pageSize?: number;
}

interface SyllabusSearchResult {
  items: SyllabusSummary[];
  matched: SyllabusSummary[];
  total?: number;
  pagesFetched: number;
  campusCounts: Partial<Record<CampusTag, number>>;
  termCounts: Record<string, number>;
  blocked?: SyllabusBlockInfo;
  hadError?: boolean;
  campusScoped: boolean;
}

function readSearchTotal(parsed: Record<string, unknown> | undefined): number | undefined {
  if (!parsed) return undefined;
  const pagination = parsed.pagination;
  if (pagination && typeof pagination === "object") {
    const value = (pagination as Record<string, unknown>).total;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
    if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  }
  const items = parsed.items;
  if (Array.isArray(items) && items.length > 0 && items[0] && typeof items[0] === "object") {
    const value = (items[0] as Record<string, unknown>).total;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
    if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  }
  return undefined;
}

function syllabusSearchUrl(params: Array<[string, string]>, page: number, pageSize: number): string {
  const parts = params.map(([key, value]) =>
    key.endsWith("[]")
      ? `${key}=${encodeURIComponent(value)}`
      : `${encodeURIComponent(key)}=${encodeURIComponent(value)}`,
  );
  parts.push(`page=${page}`, `page_size=${pageSize}`);
  return `${BASE}/api2/doc-library-search?${parts.join("&")}`;
}

async function searchSyllabi(input: SyllabusSearchInput): Promise<SyllabusSearchResult> {
  const maxPages = Math.max(1, Math.min(input.maxPages ?? 4, 10));
  const pageSize = Math.max(10, Math.min(input.pageSize ?? 50, 200));
  const campus: Campus = input.campus ?? "all";
  const subj = input.subject?.trim().toUpperCase();
  const num = input.number?.trim().toUpperCase();
  const query = input.query?.trim();
  const includeAllTerms = Boolean(input.includeAllTerms);

  const cacheKey = `syl:${subj ?? ""}:${num ?? ""}:${query ?? ""}:${campus}:${includeAllTerms}:${maxPages}:${pageSize}`;
  return syllabusSearchCache.getOrLoad(
    cacheKey,
    SYLLABUS_CACHE_TTL_MS,
    () =>
      searchSyllabiUncached({
        subject: subj,
        number: num,
        query,
        campus,
        includeAllTerms,
        maxPages,
        pageSize,
      }),
    {
      shouldCache: (res) => !res.blocked && !res.hadError && res.pagesFetched > 0,
    },
  );
}

async function searchSyllabiUncached(input: SyllabusSearchInput): Promise<SyllabusSearchResult> {
  const maxPages = Math.max(1, Math.min(input.maxPages ?? 4, 10));
  const pageSize = Math.max(10, Math.min(input.pageSize ?? 50, 200));
  const campus: Campus = input.campus ?? "all";
  const subj = input.subject?.trim().toUpperCase();
  const num = input.number?.trim().toUpperCase();
  const query = input.query?.trim();

  const termFilter: Array<[string, string]> = input.includeAllTerms ? [] : [["term_statuses[]", "current"]];

  type Attempt = { params: Array<[string, string]>; scoped: boolean };
  const attempts: Attempt[] = [];
  if (subj && num) {
    if (campus !== "all") {
      attempts.push({
        params: [
          ["subject_name", `${subj} (${campus.toUpperCase()})`],
          ["course_number", num],
          ...termFilter,
        ],
        scoped: true,
      });
    }
    attempts.push({ params: [["search", subj], ["course_number", num], ...termFilter], scoped: false });
  } else if (subj) {
    if (campus !== "all") {
      attempts.push({
        params: [["subject_name", `${subj} (${campus.toUpperCase()})`], ...termFilter],
        scoped: true,
      });
    }
    attempts.push({ params: [["search", subj], ...termFilter], scoped: false });
  } else if (query) {
    attempts.push({ params: [["search", query], ...termFilter], scoped: false });
  }

  if (!attempts.length) {
    return { items: [], matched: [], pagesFetched: 0, campusCounts: {}, termCounts: {}, campusScoped: false };
  }

  let winner: {
    pool: SyllabusSummary[];
    scoped: boolean;
    total?: number;
    filtered: SyllabusSummary[];
  } | undefined;
  let last: { pool: SyllabusSummary[]; scoped: boolean; total?: number } | undefined;
  let pagesFetched = 0;
  let blocked: SyllabusBlockInfo | undefined;
  let hadError = false;

  for (const attempt of attempts) {
    const pool: SyllabusSummary[] = [];
    const seen = new Set<string>();
    let attemptTotal: number | undefined;
    let attemptBlocked: SyllabusBlockInfo | undefined;

    for (let page = 1; page <= maxPages; page++) {
      const outcome = await fetchSyllabusEndpoint(syllabusSearchUrl(attempt.params, page, pageSize));
      if (outcome.kind === "blocked") {
        attemptBlocked = outcome.info;
        break;
      }
      if (outcome.kind === "error") {
        hadError = true;
        break;
      }
      if (outcome.kind !== "ok") break;

      let parsed: Record<string, unknown> | undefined;
      const trimmed = outcome.body.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          const value = JSON.parse(trimmed) as unknown;
          parsed = Array.isArray(value) ? { items: value } : (value as Record<string, unknown>);
        } catch {
          parsed = undefined;
        }
      }
      const pageItems = parseSyllabusSearch(parsed ?? outcome.body, outcome.contentType);
      let added = 0;
      for (const item of pageItems) {
        const key = item.code ?? item.id ?? item.url ?? item.title ?? "";
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        pool.push(item);
        added++;
      }
      pagesFetched++;
      const reported = readSearchTotal(parsed);
      if (reported !== undefined) attemptTotal = reported;
      const exhausted = reported !== undefined ? pool.length >= reported : pageItems.length < pageSize;
      if (!pageItems.length || !added || exhausted) break;
    }
    if (attemptBlocked && !blocked) blocked = attemptBlocked;

    let filtered = pool;
    if (!attempt.scoped && campus !== "all") {
      filtered = pool.filter((item) => classifyCampus(item) === campus);
    }
    if (subj && num) {
      filtered = filterSyllabusMatches(filtered, { subject: subj, number: num });
    }

    if (filtered.length) {
      winner = { pool, scoped: attempt.scoped, total: attemptTotal, filtered };
      break;
    }
    last = { pool, scoped: attempt.scoped, total: attemptTotal };
  }

  const chosen = winner ?? last;
  const pool = chosen?.pool ?? [];
  const matched = winner?.filtered ?? [];
  const campusCounts: Partial<Record<CampusTag, number>> = {};
  const termCounts: Record<string, number> = {};
  for (const item of pool) {
    const tag = classifyCampus(item);
    if (tag) campusCounts[tag] = (campusCounts[tag] ?? 0) + 1;
    const term = item.term;
    if (term) termCounts[term] = (termCounts[term] ?? 0) + 1;
  }

  return {
    items: pool,
    matched,
    total: chosen?.total,
    pagesFetched,
    campusCounts,
    termCounts,
    blocked,
    hadError,
    campusScoped: chosen?.scoped ?? false,
  };
}

function formatTermCounts(counts: Record<string, number>): string | undefined {
  const entries = Object.entries(counts);
  if (!entries.length) return undefined;
  return entries
    .sort((a, b) => b[1] - a[1])
    .map(([term, count]) => `${term} (${count})`)
    .join(", ");
}

function describeOtherCampusItems(search: SyllabusSearchResult, campus: Campus): string | undefined {
  if (campus === "all") return undefined;
  const others = CAMPUS_TAGS.map((tag) => [tag, search.campusCounts[tag] ?? 0] as const);
  const present = others.filter(([, count]) => count > 0);
  if (!present.length) return undefined;
  const listed = present.map(([tag, count]) => `${CAMPUS_LABELS[tag]} (${count})`).join(", ");
  const sample = search.items
    .filter((item) => {
      const tag = classifyCampus(item);
      return tag !== undefined && tag !== campus;
    })
    .slice(0, 3)
    .map((item) => [item.courseCode, item.title, item.term].filter(Boolean).join(" · "))
    .join("; ");
  return `Other campuses have matching syllabi: ${listed}.${sample ? ` Sample: ${sample}.` : ""} Retry with campus "all" to include them.`;
}

function describeSearch(search: SyllabusSearchResult, label: string, matchedCount: number): string {
  const bits = [`Found ${matchedCount} matching syllab${matchedCount === 1 ? "us" : "i"} for ${label}`];
  if (search.total !== undefined && search.total > matchedCount) {
    bits.push(`showing ${matchedCount} of ${search.total} indexed items`);
  }
  const terms = formatTermCounts(search.termCounts);
  if (terms) bits.push(`terms: ${terms}`);
  if (search.blocked) bits.push("part of the search was blocked by Purdue's CloudFront WAF");
  return `${bits.join("; ")}.`;
}

function describeSyllabusMiss(
  search: SyllabusSearchResult,
  subj: string,
  padded: string,
  campus: Campus,
  term?: string,
  instructor?: string,
): string {
  const filters = [term ? `term "${term}"` : "", instructor ? `instructor "${instructor}"` : ""]
    .filter(Boolean)
    .join(", ");
  const lines = [
    `No syllabus found for ${subj} ${padded}${campus !== "all" ? ` (${CAMPUS_LABELS[campus]})` : ""}${filters ? ` (${filters})` : ""} on Purdue Simple Syllabus.`,
  ];
  if (search.items.length) {
    lines.push(
      `The search returned ${search.items.length} indexed item${search.items.length === 1 ? "" : "s"}; none matched the requested filters.`,
    );
  }
  const others = describeOtherCampusItems(search, campus);
  if (others) lines.push(others);
  const terms = formatTermCounts(search.termCounts);
  if (terms) lines.push(`Terms in the returned results: ${terms}.`);
  return lines.join("\n");
}

async function fetchSyllabusTerms(): Promise<string> {
  return syllabusTermsCache.getOrLoad(
    "terms",
    SYLLABUS_CACHE_TTL_MS,
    async () => {
      const outcome = await fetchSyllabusEndpoint(`${BASE}/api2/term`);
      if (outcome.kind !== "ok") return "";
      let parsed: unknown;
      try {
        parsed = JSON.parse(outcome.body);
      } catch {
        return "";
      }
      const root = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
      const rows = Array.isArray(parsed)
        ? parsed
        : Array.isArray(root.items)
          ? root.items
          : Array.isArray(root.terms)
            ? root.terms
            : [];
      if (!rows.length) return "";
      const lines: string[] = [];
      for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        const rec = row as Record<string, unknown>;
        const name = cleanText(rec.name ?? rec.term_name ?? rec.title ?? "", 80);
        if (!name) continue;
        const published = rec.is_published === true || rec.published === true;
        const start = cleanText(rec.start_date ?? rec.start ?? "", 40);
        const end = cleanText(rec.end_date ?? rec.end ?? "", 40);
        const dates = [start, end].filter(Boolean).join(" to ");
        lines.push(`- ${name}${published ? "" : " (not published)"}${dates ? ` — ${dates}` : ""}`);
      }
      if (!lines.length) return "";
      return `Simple Syllabus currently lists these terms (the public search index only carries current-term documents):\n${lines
        .slice(0, 10)
        .join("\n")}`;
    },
    { shouldCache: (val) => Boolean(val) },
  );
}

async function fetchSyllabusDetail(summary: SyllabusSummary): Promise<SyllabusDetail> {
  const idOrCode = summary.code ?? summary.id;
  if (!idOrCode) return summary;

  const cached = syllabusPublicDetailCache.get(`detail:${idOrCode}`);
  if (cached.hit) return { ...summary, ...cached.value };

  const detailUrl = `${BASE}/api2/doc-full-page-get?code=${encodeURIComponent(idOrCode)}`;
  const outcome = await fetchSyllabusEndpoint(detailUrl);

  if (outcome.kind === "ok") {
    const detail = parseSyllabusDetail(outcome.body, summary);
    if (syllabusDetailHasBody(detail)) {
      syllabusPublicDetailCache.set(`detail:${idOrCode}`, detail, SYLLABUS_CACHE_TTL_MS);
      return detail;
    }
  }
  if (outcome.kind === "blocked") {
    return { ...summary, blocked: outcome.info };
  }
  if (outcome.kind === "not-found") {
    return summary;
  }

  // Entra-authenticated fallback — intentionally NEVER stored in syllabusPublicDetailCache.
  if (getServiceSession("syllabus")) {
    try {
      const authRes = await authenticatedFetch(SYLLABUS_CONFIG, detailUrl, {
        headers: { Accept: "application/json, text/html;q=0.9, */*;q=0.8" },
        timeoutMs: 25_000,
      });
      if (authRes.ok) {
        const detail = parseSyllabusDetail(await authRes.text(), summary);
        if (syllabusDetailHasBody(detail)) return detail;
      } else {
        await authRes.body?.cancel().catch(() => {});
      }
    } catch {
      // Fall back to metadata + direct link cleanly.
    }
  }

  return summary;
}

export function registerSyllabus(server: McpServer) {
  server.registerTool(
    "course_syllabus",
    {
      title: "Look up a Purdue course syllabus",
      description:
        "Strictly read-only lookup of Purdue Simple Syllabus and Purdue Course Insights archived syllabi by subject and course number, filtered by campus (wl = West Lafayette (default), fw = Fort Wayne, nw = Northwest, all = every campus), with optional term or instructor filter. Returns course section, term, instructor, available syllabus sections, direct URLs, and downloadable Course Insights PDF/DOCX IDs (readable via course_insights_read). Purdue's CloudFront WAF rejects automated clients on Simple Syllabus full-document endpoints; the tool reports the block and URL alongside any matching Course Insights uploads. Sources: Purdue Simple Syllabus + Purdue Course Insights.",
      inputSchema: {
        subject: z.string().describe("Subject abbreviation, e.g. 'CS', 'MA', 'ECE'."),
        number: z.string().describe("Course number, e.g. '18000' or '180'."),
        campus: z
          .enum(["wl", "fw", "nw", "all"])
          .optional()
          .describe(
            "Campus filter: wl = West Lafayette (default), fw = Fort Wayne, nw = Northwest, all = every campus.",
          ),
        term: z.string().optional().describe("Optional term name filter, e.g. 'Fall 2026'."),
        instructor: z.string().optional().describe("Optional instructor name filter."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ subject, number, campus, term, instructor }): Promise<ToolResult> =>
      runWithEntraHandling("Purdue Simple Syllabus", async () => {
        const subj = subject.trim().toUpperCase();
        const padded = padCourseNumber(number);
        const rawNum = number.trim().toUpperCase();
        const campusInput: Campus = campus ?? "wl";
        const includeAllTerms = Boolean(term?.trim());
        const label = `${subj} ${padded}${campusInput !== "all" ? ` (${CAMPUS_LABELS[campusInput]})` : ""}`;

        let search = await searchSyllabi({
          subject: subj,
          number: padded,
          campus: campusInput,
          includeAllTerms,
        });
        if (!search.matched.length && rawNum !== padded) {
          search = await searchSyllabi({
            subject: subj,
            number: rawNum,
            campus: campusInput,
            includeAllTerms,
          });
        }

        const matches = filterSyllabusMatches(search.matched, {
          subject: subj,
          number: rawNum,
          term,
          instructor,
        });

        let insightsBlock = "";
        if (campusInput === "wl" || campusInput === "all") {
          try {
            const ci = await searchCourseInsightsForCourse(subj, padded, {
              campus: "PWL",
              term,
              instructor,
            });
            if (ci.docs.length) {
              insightsBlock = `Course Insights Archive (downloadable syllabi by instructor, ${ci.docs.length} match${ci.docs.length === 1 ? "" : "es"}):\n${formatCourseInsightsCompact(ci, 5)}`;
            }
          } catch {
            // Keep Simple Syllabus operational if Course Insights is unavailable.
          }
        }

        if (!matches.length) {
          let miss = describeSyllabusMiss(search, subj, padded, campusInput, term, instructor);
          if (!search.items.length) {
            const landscape = await fetchSyllabusTerms();
            if (landscape) miss = `${miss}\n\n${landscape}`;
          }
          return text(insightsBlock ? `${insightsBlock}\n\n${miss}` : miss);
        }

        const primary = await fetchSyllabusDetail(matches[0]);
        const formatted = formatSyllabus(primary);
        const distribution = describeSearch(search, label, matches.length);

        const sections = [formatted, distribution];
        if (matches.length > 1) {
          const others = matches
            .slice(1, 5)
            .map(
              (m) =>
                `- ${[m.courseCode, m.title, m.term, m.instructor].filter(Boolean).join(" · ")}${m.url ? ` (${m.url})` : ""}`,
            )
            .join("\n");
          sections.push(`Other matching syllabi (${matches.length - 1} more):\n${others}`);
        }
        if (insightsBlock) sections.push(insightsBlock);
        return text(sections.join("\n\n"));
      }),
  );
}
