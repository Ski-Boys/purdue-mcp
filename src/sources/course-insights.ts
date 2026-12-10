import { inflateRawSync } from "node:zlib";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BROWSER_UA, directFetch, PublicCookieJar, stripHtml } from "../lib/http.js";
import { TtlCache } from "../lib/ttl-cache.js";
import { text, type ToolResult } from "../lib/result.js";
import { padCourseNumber } from "./banner.js";

export const COURSE_INSIGHTS_BASE = "https://sswis.mypurdue.purdue.edu/CourseInsights";
const SESSION_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_TTL_MS = 30 * 60_000; // 30m
const DOC_CACHE_TTL_MS = 6 * 60 * 60_000; // 6h

const courseInsightsCampusCache = new TtlCache<{ docs: CourseInsightsDoc[]; lockedTerms: string[] }>({
  maxEntries: 256,
});
const courseInsightsInstructorCache = new TtlCache<CourseInsightsSearchResult>({
  maxEntries: 128,
});
const courseInsightsDocCache = new TtlCache<{ meta: string; extracted: string }>({
  maxEntries: 128,
});

export function clearCourseInsightsCaches(): void {
  courseInsightsCampusCache.clear();
  courseInsightsInstructorCache.clear();
  courseInsightsDocCache.clear();
  idleCourseInsightsJars.length = 0;
  readCourseInsightsJar.jar.clear();
  readCourseInsightsJar.at = 0;
}

export type CourseInsightsCampus = "PWL" | "PIN" | "CEC" | "all";

export interface CourseInsightsDoc {
  docId: string;
  kind: "file" | "page";
  term: string;
  title: string;
  author?: string;
  updatedAt?: string;
  url: string;
  course?: string;
}

export interface CourseInsightsSearchResult {
  course?: string;
  campus: string;
  docs: CourseInsightsDoc[];
  lockedTerms: string[];
}

const XML_ENTITY_MAP: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeBasicEntities(raw: string): string {
  return raw.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (full, entity: string) => {
    const low = entity.toLowerCase();
    if (low in XML_ENTITY_MAP) return XML_ENTITY_MAP[low];
    if (low.startsWith("#x")) {
      const code = Number.parseInt(low.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (low.startsWith("#")) {
      const code = Number.parseInt(low.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return full;
  });
}

function cleanInlineHtml(raw: string): string {
  return decodeBasicEntities(raw.replace(/<[^>]+>/g, " "))
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeTermLabel(rawHeading: string): string {
  return cleanInlineHtml(rawHeading).replace(/\s*Resources\s*$/i, "").trim() || "Unknown Term";
}

function parseTrailingMeta(trailingHtml: string): { author?: string; updatedAt?: string } {
  const plain = cleanInlineHtml(trailingHtml);
  const authorMatch = /(?:Added|Updated)\s+by\s+(.+?)(?=\s+-\s+Last Updated|\s*$)/i.exec(plain);
  const updatedMatch = /Last Updated on\s+(\d{2}-\d{2}-\d{4})/i.exec(plain);
  const author = authorMatch?.[1]?.trim() || undefined;
  const updatedAt = updatedMatch?.[1]?.trim() || undefined;
  return { author, updatedAt };
}

/**
 * Parse the HTML fragment returned by Course Insights `courseDocument/displayDocs`,
 * extracting downloadable PDF/DOCX resources, course web pages, and login-gated older terms.
 */
export function parseCourseInsightsDocsHtml(
  html: string,
  courseLabel?: string,
): { docs: CourseInsightsDoc[]; lockedTerms: string[] } {
  const docs: CourseInsightsDoc[] = [];
  const lockedTerms: string[] = [];
  const seenDocs = new Set<string>();
  const seenLocked = new Set<string>();

  const anchors: Array<{ idx: number; end: number; href: string; label: string }> = [];
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(anchorRe)) {
    anchors.push({
      idx: m.index ?? 0,
      end: (m.index ?? 0) + m[0].length,
      href: m[1].trim(),
      label: cleanInlineHtml(m[2]),
    });
  }

  let currentTerm = "Unknown Term";
  let lastTermHeaderIdx = 0;

  const collapseAnchors = anchors.filter((a) => a.href.startsWith("#collapse"));
  for (let i = 0; i < collapseAnchors.length; i++) {
    const start = collapseAnchors[i].end;
    const end = i + 1 < collapseAnchors.length ? collapseAnchors[i + 1].idx : html.length;
    const sectionHtml = html.slice(start, end);
    const termName = normalizeTermLabel(collapseAnchors[i].label);
    if (/securedResourceLabel/i.test(sectionHtml) && !seenLocked.has(termName)) {
      seenLocked.add(termName);
      lockedTerms.push(termName);
    }
  }

  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i];
    if (anchor.href.startsWith("#collapse")) {
      currentTerm = normalizeTermLabel(anchor.label);
      lastTermHeaderIdx = anchor.end;
      continue;
    }

    const fileMatch = /\/CourseInsights\/courseDocument\/downloadFile\/(\d+)/i.exec(anchor.href);
    const pageMatch = /\/CourseInsights\/content\/showCoursePage\/(\d+)/i.exec(anchor.href);
    const kind: "file" | "page" | null = fileMatch ? "file" : pageMatch ? "page" : null;
    const docId = fileMatch?.[1] ?? pageMatch?.[1];
    if (!kind || !docId) continue;

    const dedupeKey = `${kind}:${docId}`;
    if (seenDocs.has(dedupeKey)) continue;
    seenDocs.add(dedupeKey);

    const nextIdx = i + 1 < anchors.length ? anchors[i + 1].idx : html.length;
    const trailingEnd = Math.min(nextIdx, anchor.end + 350);
    const trailing = html.slice(anchor.end, Math.max(anchor.end, trailingEnd));
    const { author, updatedAt } = parseTrailingMeta(trailing);

    const url = /^https?:\/\//i.test(anchor.href)
      ? anchor.href
      : `https://sswis.mypurdue.purdue.edu${anchor.href.startsWith("/") ? "" : "/"}${anchor.href}`;

    docs.push({
      docId,
      kind,
      term: currentTerm,
      title: anchor.label || `Document ${docId}`,
      author,
      updatedAt,
      url,
      ...(courseLabel ? { course: courseLabel } : {}),
    });
  }

  if (!collapseAnchors.length && /securedResourceLabel/i.test(html.slice(lastTermHeaderIdx))) {
    lockedTerms.push("Archived Terms");
  }

  return { docs, lockedTerms };
}

/**
 * Parse course entries from Course Insights `searchInstructorDocs`, tracking whether
 * the entry carries a published document icon (`fa-file-text-o`).
 */
export function parseCourseInsightsInstructorCoursesHtml(
  html: string,
): Array<{ course: string; hasDocs: boolean }> {
  const out: Array<{ course: string; hasDocs: boolean }> = [];
  const itemRe =
    /<span\b[^>]*class=["'][^"']*resultItem[^"']*["'][^>]*>([^<]+)<\/span>([\s\S]{0,250}?)(?=<br\s*\/?>|<span\b[^>]*class=["'][^"']*resultItem|$)/gi;
  for (const m of html.matchAll(itemRe)) {
    const course = cleanInlineHtml(m[1]);
    if (!course) continue;
    out.push({ course, hasDocs: /fa-file-text-o/i.test(m[2]) });
  }
  return out;
}

/** Filter Course Insights documents by optional term and/or instructor substring. */
export function filterCourseInsightsDocs(
  docs: readonly CourseInsightsDoc[],
  opts: { term?: string; instructor?: string },
): CourseInsightsDoc[] {
  const termQ = opts.term?.trim().toLowerCase();
  const instrQ = opts.instructor?.trim().toLowerCase();
  if (!termQ && !instrQ) return [...docs];

  return docs.filter((doc) => {
    if (termQ && !doc.term.toLowerCase().includes(termQ)) return false;
    if (instrQ) {
      const hay = `${doc.author ?? ""} ${doc.title}`.toLowerCase();
      if (!hay.includes(instrQ)) return false;
    }
    return true;
  });
}

function readUInt32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] |
      (buf[offset + 1] << 8) |
      (buf[offset + 2] << 16) |
      (buf[offset + 3] << 24)) >>>
    0
  );
}

function readUInt16LE(buf: Uint8Array, offset: number): number {
  return (buf[offset] | (buf[offset + 1] << 8)) >>> 0;
}

function stripWordXmlToText(xml: string): string {
  const withBreaks = xml
    .replace(/<\/w:p>/gi, "\n")
    .replace(/<w:br\b[^>]*\/?>/gi, "\n")
    .replace(/<w:cr\b[^>]*\/?>/gi, "\n")
    .replace(/<\/w:tc>/gi, " | ")
    .replace(/<w:tab\b[^>]*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "");

  return decodeBasicEntities(withBreaks)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Extract readable text from `word/document.xml` inside a `.docx` ZIP archive
 * using Node's built-in `zlib.inflateRawSync` (no external DOCX dependency).
 */
export function extractDocxXmlText(zipBytes: Uint8Array): string {
  const len = zipBytes.length;
  if (len < 22) throw new Error("Invalid DOCX archive: file too small.");

  const minEocdOffset = Math.max(0, len - 65_557);
  let eocdOffset = -1;
  for (let i = len - 22; i >= minEocdOffset; i--) {
    if (readUInt32LE(zipBytes, i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Invalid DOCX archive: missing EOCD signature.");

  const totalEntries = readUInt16LE(zipBytes, eocdOffset + 10);
  const cdOffset = readUInt32LE(zipBytes, eocdOffset + 16);
  const decoder = new TextDecoder("utf-8");

  let cursor = cdOffset;
  for (let i = 0; i < totalEntries && cursor + 46 <= len; i++) {
    if (readUInt32LE(zipBytes, cursor) !== 0x02014b50) break;
    const method = readUInt16LE(zipBytes, cursor + 10);
    const compressedSize = readUInt32LE(zipBytes, cursor + 20);
    const nameLen = readUInt16LE(zipBytes, cursor + 28);
    const extraLen = readUInt16LE(zipBytes, cursor + 30);
    const commentLen = readUInt16LE(zipBytes, cursor + 32);
    const localOffset = readUInt32LE(zipBytes, cursor + 42);
    const entryName = decoder.decode(zipBytes.subarray(cursor + 46, cursor + 46 + nameLen));

    if (entryName === "word/document.xml") {
      if (localOffset + 30 > len || readUInt32LE(zipBytes, localOffset) !== 0x04034b50) {
        throw new Error("Invalid DOCX local header for word/document.xml.");
      }
      const localNameLen = readUInt16LE(zipBytes, localOffset + 26);
      const localExtraLen = readUInt16LE(zipBytes, localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = Math.min(len, dataStart + compressedSize);
      const rawSlice = zipBytes.subarray(dataStart, dataEnd);

      const xmlBytes =
        method === 0 ? rawSlice : method === 8 ? inflateRawSync(rawSlice) : null;
      if (!xmlBytes) {
        throw new Error(`Unsupported DOCX compression method: ${method}`);
      }
      return stripWordXmlToText(decoder.decode(xmlBytes));
    }

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  throw new Error("DOCX archive does not contain word/document.xml.");
}

function hasPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

/** Decode PDF, DOCX, HTML, or plain-text Course Insights bytes into normalized text. */
export async function extractCourseInsightsContent(
  bytes: Uint8Array,
  contentType: string,
  filename?: string,
): Promise<string> {
  const ct = contentType.toLowerCase();
  const fname = (filename ?? "").toLowerCase();

  // Check magic bytes as well because Course Insights serves files as application/octet-stream.
  const isPdf = hasPrefix(bytes, [0x25, 0x50, 0x44, 0x46]) || ct.includes("pdf") || fname.endsWith(".pdf");
  if (isPdf) {
    const { extractText } = await import("unpdf");
    const copy = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const res = await extractText(copy, { mergePages: true });
    const joined = Array.isArray(res.text) ? res.text.join("\n\n") : String(res.text ?? "");
    return joined.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  const isDocx =
    hasPrefix(bytes, [0x50, 0x4b, 0x03, 0x04]) &&
    (fname.endsWith(".docx") || ct.includes("wordprocessingml") || ct.includes("octet-stream"));
  if (isDocx) {
    return extractDocxXmlText(bytes);
  }

  const rawText = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const looksHtml =
    ct.includes("html") || /^\s*(?:<!doctype\s+html|<html\b|<div\b|<table\b)/i.test(rawText);
  if (looksHtml) {
    return stripHtml(rawText.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " "), 50_000);
  }

  return rawText.trim();
}

export function formatCourseInsightsDocs(
  docs: readonly CourseInsightsDoc[],
  opts: { course?: string; campus?: string; lockedTerms?: readonly string[]; limit?: number } = {},
): string {
  const cap = Math.max(1, Math.min(opts.limit ?? 20, 50));
  const shown = docs.slice(0, cap);
  const header = [
    opts.course ? `Purdue Course Insights — ${opts.course}` : "Purdue Course Insights",
    opts.campus ? `(${opts.campus})` : "",
    `${docs.length} document${docs.length === 1 ? "" : "s"}${docs.length > cap ? ` (${shown.length} shown)` : ""}`,
  ]
    .filter(Boolean)
    .join(" ");

  const lines: string[] = [header];
  for (const d of shown) {
    const meta = [
      d.term,
      d.author ? `by ${d.author}` : "",
      d.updatedAt ? `updated ${d.updatedAt}` : "",
      `doc_id: ${d.docId}`,
      d.kind === "page" ? "kind: page" : "kind: file",
    ]
      .filter(Boolean)
      .join(" · ");
    lines.push(`\n- ${d.course ? `${d.course} — ` : ""}${d.title}`);
    lines.push(`  ${meta}`);
    lines.push(`  ${d.url}`);
  }

  if (opts.lockedTerms?.length) {
    lines.push(
      `\nLogin-gated archive terms on Course Insights (${opts.lockedTerms.length}): ${opts.lockedTerms.slice(0, 6).join(", ")}${opts.lockedTerms.length > 6 ? ", …" : ""}.`,
    );
  }
  if (shown.length) {
    lines.push(
      `\nUse course_insights_read(doc_id, kind) to download and read any file (PDF/DOCX) or web page above.`,
    );
  }
  return lines.join("\n");
}

export function formatCourseInsightsCompact(
  result: CourseInsightsSearchResult,
  limit = 5,
): string {
  const shown = result.docs.slice(0, limit);
  const lines = shown.map((d) => {
    const details = [d.term, d.author ? `by ${d.author}` : "", `doc_id=${d.docId}`]
      .filter(Boolean)
      .join(" · ");
    return `- ${d.title} (${details}): ${d.url}`;
  });
  if (result.docs.length > shown.length) {
    lines.push(`  …and ${result.docs.length - shown.length} more via course_insights_search.`);
  }
  lines.push(`Tip: call course_insights_read(doc_id="<id>") to extract grading, exams, and textbook policies.`);
  return lines.join("\n");
}

interface CourseInsightsJarEntry {
  jar: PublicCookieJar;
  at: number;
}

const idleCourseInsightsJars: CourseInsightsJarEntry[] = [];
const readCourseInsightsJar: CourseInsightsJarEntry = {
  jar: new PublicCookieJar(),
  at: 0,
};
let inFlightReadBootstrap: Promise<PublicCookieJar> | null = null;

async function bootstrapCourseInsightsJar(jar: PublicCookieJar): Promise<PublicCookieJar> {
  jar.clear();
  const res = await directFetch(`${COURSE_INSIGHTS_BASE}/`, {
    cookieJar: jar,
    headers: { "User-Agent": BROWSER_UA },
    timeoutMs: 25_000,
  });
  await res.body?.cancel().catch(() => {});
  if (!res.ok) {
    throw new Error(`Course Insights returned HTTP ${res.status} on session bootstrap.`);
  }
  return jar;
}

async function acquireCourseInsightsSearchJar(forceRefresh = false): Promise<CourseInsightsJarEntry> {
  const now = Date.now();
  if (!forceRefresh) {
    while (idleCourseInsightsJars.length > 0) {
      const candidate = idleCourseInsightsJars.pop()!;
      if (now - candidate.at < SESSION_TTL_MS && candidate.jar.size > 0) {
        return candidate;
      }
    }
  }
  const jar = new PublicCookieJar();
  await bootstrapCourseInsightsJar(jar);
  return { jar, at: Date.now() };
}

function releaseCourseInsightsSearchJar(entry: CourseInsightsJarEntry, healthy: boolean): void {
  if (!healthy || entry.jar.size === 0 || idleCourseInsightsJars.length >= 8) return;
  idleCourseInsightsJars.push({ jar: entry.jar, at: Date.now() });
}

async function ensureCourseInsightsReadJar(forceRefresh = false): Promise<PublicCookieJar> {
  if (
    !forceRefresh &&
    readCourseInsightsJar.at > 0 &&
    Date.now() - readCourseInsightsJar.at < SESSION_TTL_MS &&
    readCourseInsightsJar.jar.size > 0
  ) {
    return readCourseInsightsJar.jar;
  }
  if (inFlightReadBootstrap && !forceRefresh) {
    return inFlightReadBootstrap;
  }
  const work = (async () => {
    await bootstrapCourseInsightsJar(readCourseInsightsJar.jar);
    readCourseInsightsJar.at = Date.now();
    return readCourseInsightsJar.jar;
  })().finally(() => {
    if (inFlightReadBootstrap === work) {
      inFlightReadBootstrap = null;
    }
  });
  inFlightReadBootstrap = work;
  return work;
}

async function postCourseInsightsForm(
  jar: PublicCookieJar,
  path: string,
  params: Record<string, string>,
): Promise<{ status: number; body: string; ok: boolean }> {
  const body = new URLSearchParams(params).toString();
  const res = await directFetch(`${COURSE_INSIGHTS_BASE}/${path}`, {
    method: "POST",
    cookieJar: jar,
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Requested-With": "XMLHttpRequest",
      "User-Agent": BROWSER_UA,
    },
    body,
    timeoutMs: 25_000,
  });
  const textBody = await res.text();
  return { status: res.status, body: textBody, ok: res.ok };
}

async function fetchDocsForCourseAndCampus(
  courseLabel: string,
  campus: Exclude<CourseInsightsCampus, "all">,
): Promise<{ docs: CourseInsightsDoc[]; lockedTerms: string[] }> {
  const cacheKey = `campus:${courseLabel}:${campus}`;
  return courseInsightsCampusCache.getOrLoad(cacheKey, SEARCH_CACHE_TTL_MS, async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const entry = await acquireCourseInsightsSearchJar(attempt > 0);
      let healthy = false;
      try {
        const searchRes = await postCourseInsightsForm(entry.jar, "courseDocument/searchCourseDocs", {
          update: "searchResultBody",
          searchCampus: campus,
          inputSubjectCourse: courseLabel,
        });
        if (
          attempt === 0 &&
          (searchRes.status === 401 || searchRes.status === 403 || (!searchRes.body.trim() && searchRes.ok))
        ) {
          continue;
        }
        if (!searchRes.ok) {
          throw new Error(`Course Insights returned HTTP ${searchRes.status} for courseDocument/searchCourseDocs.`);
        }

        const displayRes = await postCourseInsightsForm(entry.jar, "courseDocument/displayDocs", {
          update: "detailsBody",
          name: courseLabel,
          instrPidm: "null",
          mode: "course",
        });
        if (
          attempt === 0 &&
          (displayRes.status === 401 || displayRes.status === 403 || (!displayRes.body.trim() && displayRes.ok))
        ) {
          continue;
        }
        if (!displayRes.ok) {
          throw new Error(`Course Insights returned HTTP ${displayRes.status} for courseDocument/displayDocs.`);
        }
        healthy = true;
        return parseCourseInsightsDocsHtml(displayRes.body, courseLabel);
      } finally {
        releaseCourseInsightsSearchJar(entry, healthy);
      }
    }
    throw new Error("Course Insights search failed after session refresh.");
  });
}

/**
 * Search Purdue Course Insights for uploaded syllabi (PDF/DOCX/web pages) for a course.
 */
export async function searchCourseInsightsForCourse(
  subject: string,
  number: string,
  opts: { campus?: CourseInsightsCampus; term?: string; instructor?: string } = {},
): Promise<CourseInsightsSearchResult> {
  const subj = subject.trim().toUpperCase();
  const padded = padCourseNumber(number);
  const courseLabel = `${subj} ${padded}`;
  const campusInput: CourseInsightsCampus = opts.campus ?? "PWL";
  const campuses: Array<Exclude<CourseInsightsCampus, "all">> =
    campusInput === "all" ? ["PWL", "CEC"] : [campusInput];

  const allDocs: CourseInsightsDoc[] = [];
  const allLocked: string[] = [];
  const seenDocIds = new Set<string>();
  const seenLocked = new Set<string>();

  for (const camp of campuses) {
    const { docs, lockedTerms } = await fetchDocsForCourseAndCampus(courseLabel, camp);
    for (const d of docs) {
      const key = `${d.kind}:${d.docId}`;
      if (seenDocIds.has(key)) continue;
      seenDocIds.add(key);
      allDocs.push(d);
    }
    for (const lt of lockedTerms) {
      if (!seenLocked.has(lt)) {
        seenLocked.add(lt);
        allLocked.push(lt);
      }
    }
  }

  const filtered = filterCourseInsightsDocs(allDocs, {
    term: opts.term,
    instructor: opts.instructor,
  });

  return {
    course: courseLabel,
    campus: campusInput,
    docs: filtered,
    lockedTerms: allLocked,
  };
}

interface SuggestInstructorEntry {
  id: number | string;
  label?: string;
  value?: string;
}

async function fetchInstructorSuggestions(query: string): Promise<SuggestInstructorEntry[]> {
  const url = `${COURSE_INSIGHTS_BASE}/courseDocument/suggestInstructor?term=${encodeURIComponent(query)}`;
  let jar = await ensureCourseInsightsReadJar();
  let res = await directFetch(url, {
    cookieJar: jar,
    headers: {
      "X-Requested-With": "XMLHttpRequest",
      Accept: "application/json, */*",
      "User-Agent": BROWSER_UA,
    },
    timeoutMs: 25_000,
  });
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {});
    jar = await ensureCourseInsightsReadJar(true);
    res = await directFetch(url, {
      cookieJar: jar,
      headers: {
        "X-Requested-With": "XMLHttpRequest",
        Accept: "application/json, */*",
        "User-Agent": BROWSER_UA,
      },
      timeoutMs: 25_000,
    });
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Course Insights suggestInstructor returned HTTP ${res.status}.`);
  }
  const body = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error(`Course Insights suggestInstructor returned non-JSON response: ${body.slice(0, 120)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error("Course Insights suggestInstructor returned unexpected JSON shape.");
  }
  return parsed as SuggestInstructorEntry[];
}

/**
 * Search Purdue Course Insights by instructor name using autocomplete PIDM lookup.
 */
export async function searchCourseInsightsByInstructor(
  instructor: string,
  campus: CourseInsightsCampus = "PWL",
  term?: string,
): Promise<CourseInsightsSearchResult> {
  const clean = instructor.trim();
  const effectiveCampus: Exclude<CourseInsightsCampus, "all"> = campus === "all" ? "PWL" : campus;
  const cacheKey = `instr:${clean.toLowerCase()}:${effectiveCampus}:${(term ?? "").trim().toLowerCase()}`;

  return courseInsightsInstructorCache.getOrLoad(cacheKey, SEARCH_CACHE_TTL_MS, async () => {
    const parts = clean.split(/\s+/).filter(Boolean);
    const queries: string[] = [clean];
    if (parts.length >= 2 && !clean.includes(",")) {
      queries.push(`${parts[parts.length - 1]}, ${parts[0]}`);
    }
    if (parts.length >= 2) {
      queries.push(parts[parts.length - 1]);
    }

    let suggestions: SuggestInstructorEntry[] = [];
    for (const q of queries) {
      suggestions = await fetchInstructorSuggestions(q);
      if (suggestions.length) break;
    }

    if (!suggestions.length) {
      return { campus, docs: [], lockedTerms: [] };
    }

    const best = suggestions[0];
    const lastWord = (parts[parts.length - 1] ?? clean).replace(/,.*$/, "");

    for (let attempt = 0; attempt < 2; attempt++) {
      const entry = await acquireCourseInsightsSearchJar(attempt > 0);
      let healthy = false;
      try {
        const listRes = await postCourseInsightsForm(entry.jar, "courseDocument/searchInstructorDocs", {
          update: "searchResultBody",
          searchCampus: effectiveCampus,
          inputInstructor: best.value ?? best.label ?? clean,
          searchInstructorPidm: String(best.id),
        });
        if (
          attempt === 0 &&
          (listRes.status === 401 || listRes.status === 403 || (!listRes.body.trim() && listRes.ok))
        ) {
          continue;
        }
        if (!listRes.ok) {
          throw new Error(`Course Insights returned HTTP ${listRes.status} for courseDocument/searchInstructorDocs.`);
        }

        const courses = parseCourseInsightsInstructorCoursesHtml(listRes.body)
          .filter((c) => c.hasDocs)
          .slice(0, 3);

        const docs: CourseInsightsDoc[] = [];
        const lockedTerms: string[] = [];
        const seenDocs = new Set<string>();
        const seenLocked = new Set<string>();

        for (const cEntry of courses) {
          const dispRes = await postCourseInsightsForm(entry.jar, "courseDocument/displayDocs", {
            update: "detailsBody",
            name: cEntry.course,
            instrPidm: String(best.id),
            mode: "instructor",
          });
          if (!dispRes.ok) {
            throw new Error(`Course Insights returned HTTP ${dispRes.status} for courseDocument/displayDocs.`);
          }
          const parsed = parseCourseInsightsDocsHtml(dispRes.body, cEntry.course);
          for (const d of filterCourseInsightsDocs(parsed.docs, { term, instructor: lastWord })) {
            const key = `${d.kind}:${d.docId}`;
            if (seenDocs.has(key)) continue;
            seenDocs.add(key);
            docs.push(d);
          }
          for (const lt of parsed.lockedTerms) {
            if (!seenLocked.has(lt)) {
              seenLocked.add(lt);
              lockedTerms.push(lt);
            }
          }
        }

        healthy = true;
        return { campus: effectiveCampus, docs, lockedTerms };
      } finally {
        releaseCourseInsightsSearchJar(entry, healthy);
      }
    }

    throw new Error("Course Insights instructor search failed after session refresh.");
  });
}

function parseContentDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*=(?:UTF-8''|)([^;\n]+)/i.exec(header)?.[1];
  if (star) return decodeURIComponent(star.replace(/^"|"$/g, "").trim());
  const plain = /filename=([^;\n]+)/i.exec(header)?.[1];
  return plain ? plain.replace(/^"|"$/g, "").trim() : undefined;
}

/**
 * Download and extract readable text from a Purdue Course Insights file (`PDF`/`DOCX`) or web page.
 */
export async function readCourseInsightsDocument(
  docId: string,
  kind: "file" | "page" = "file",
  maxChars = 8_000,
): Promise<string> {
  const id = docId.trim();
  if (!/^\d+$/.test(id)) {
    throw new Error(`Invalid Course Insights doc_id "${docId}": expected digits only.`);
  }

  const cacheKey = `doc:${kind}:${id}`;
  const { meta, extracted } = await courseInsightsDocCache.getOrLoad(
    cacheKey,
    DOC_CACHE_TTL_MS,
    async () => {
      const jar = await ensureCourseInsightsReadJar();
      const path =
        kind === "page"
          ? `/content/showCoursePage/${id}`
          : `/courseDocument/downloadFile/${id}`;
      const url = `${COURSE_INSIGHTS_BASE}${path}`;

      let res = await directFetch(url, {
        cookieJar: jar,
        headers: { "User-Agent": BROWSER_UA },
        timeoutMs: 30_000,
      });
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => {});
        const refreshedJar = await ensureCourseInsightsReadJar(true);
        res = await directFetch(url, {
          cookieJar: refreshedJar,
          headers: { "User-Agent": BROWSER_UA },
          timeoutMs: 30_000,
        });
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`Course Insights returned HTTP ${res.status} for ${path}.`);
      }

      const contentType = res.headers.get("content-type") ?? "";
      const filename = parseContentDispositionFilename(res.headers.get("content-disposition"));
      const bytes = new Uint8Array(await res.arrayBuffer());

      if (kind === "file") {
        const preview = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 256));
        if (contentType.toLowerCase().includes("html") || /^\s*(?:<!doctype\s+html|<html\b)/i.test(preview)) {
          throw new Error(
            `Course Insights document ${id} redirected to an HTML login/error page (${url}). Older archived Course Insights files require Purdue authentication on ${COURSE_INSIGHTS_BASE}/.`,
          );
        }
      }

      const extractedText = await extractCourseInsightsContent(bytes, contentType, filename);
      const docMeta = [
        filename ? `Filename: ${filename}` : "",
        contentType ? `Content-Type: ${contentType}` : "",
        `URL: ${url}`,
      ]
        .filter(Boolean)
        .join("\n");

      return { meta: docMeta, extracted: extractedText };
    },
  );

  const clampedLimit = Math.max(500, Math.min(maxChars, 25_000));
  const truncated = extracted.length > clampedLimit;
  const body = truncated ? `${extracted.slice(0, clampedLimit)}\n\n[Truncated at ${clampedLimit} chars]` : extracted;

  return `${meta}\n\n${body || "(No extractable text found in document.)"}`;
}

export function registerCourseInsights(server: McpServer): void {
  server.registerTool(
    "course_insights_search",
    {
      title: "Search Purdue Course Insights syllabi",
      description:
        "Strictly read-only search of Purdue Course Insights (sswis.mypurdue.purdue.edu/CourseInsights/) for downloadable PDF/DOCX syllabi and course pages from prior terms (publicly serves recent terms like Fall 2025-Summer 2026 without login; flags login-gated older terms). Filter by course (subject + number) and/or instructor name. Returns doc_id values to read with course_insights_read.",
      inputSchema: {
        subject: z.string().optional().describe("Subject code, e.g. 'MA', 'STAT', 'NUTR'."),
        number: z.string().optional().describe("Course number, e.g. '41600' or '416'."),
        instructor: z
          .string()
          .optional()
          .describe("Instructor name or last name filter, e.g. 'Glubokov', 'Bong', 'Baker'."),
        campus: z
          .enum(["PWL", "PIN", "CEC", "all"])
          .optional()
          .describe("Campus filter: PWL (West Lafayette, default), PIN (Indianapolis), CEC (WL Online), or all."),
        term: z.string().optional().describe("Optional term substring filter, e.g. 'Spring 2026', 'Fall 2025'."),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum results to display (default 20)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ subject, number, instructor, campus, term, limit }): Promise<ToolResult> => {
      if (!(subject && number) && !instructor?.trim()) {
        return text("Provide either subject + number (e.g. subject: 'MA', number: '41600') or instructor.");
      }

      const campusChoice: CourseInsightsCampus = campus ?? "PWL";
      const result =
        subject && number
          ? await searchCourseInsightsForCourse(subject, number, { campus: campusChoice, term, instructor })
          : await searchCourseInsightsByInstructor(instructor!, campusChoice, term);

      if (!result.docs.length) {
        const scope = result.course
          ? `${result.course} (${result.campus})`
          : `instructor "${instructor}" (${result.campus})`;
        const lockedNote = result.lockedTerms.length
          ? ` Locked login-gated terms on Course Insights: ${result.lockedTerms.join(", ")}.`
          : "";
        return text(
          `No public Course Insights documents matched ${scope}${term ? ` in "${term}"` : ""}${subject && number && instructor ? ` for "${instructor}"` : ""}.${lockedNote}`,
        );
      }

      return text(
        formatCourseInsightsDocs(result.docs, {
          course: result.course,
          campus: result.campus,
          lockedTerms: result.lockedTerms,
          limit,
        }),
      );
    },
  );

  server.registerTool(
    "course_insights_read",
    {
      title: "Read a Purdue Course Insights syllabus",
      description:
        "Strictly read-only download and text extraction for a Purdue Course Insights PDF, DOCX, or course web page by doc_id (from course_insights_search or course_syllabus). Extracts grading weights, exam counts, textbook requirements, and attendance policies.",
      inputSchema: {
        doc_id: z.string().describe("Numeric Course Insights document ID (e.g. '57387', '65321')."),
        kind: z
          .enum(["file", "page"])
          .optional()
          .describe("'file' (default, downloadFile PDF/DOCX) or 'page' (showCoursePage HTML)."),
        max_chars: z
          .number()
          .int()
          .min(500)
          .max(25_000)
          .optional()
          .describe("Maximum extracted text characters to return (default 8000, max 25000)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ doc_id, kind, max_chars }): Promise<ToolResult> => {
      const content = await readCourseInsightsDocument(doc_id, kind ?? "file", max_chars ?? 8_000);
      return text(content);
    },
  );
}
