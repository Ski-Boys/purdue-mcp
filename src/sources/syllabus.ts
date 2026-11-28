import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { authenticatedFetch, type EntraServiceConfig } from "../lib/entra-auth.js";
import { getServiceSession } from "../lib/entra-store.js";
import { stripHtml } from "../lib/http.js";
import { text, type ToolResult } from "../lib/result.js";
import { padCourseNumber, runWithEntraHandling } from "./banner.js";

const BASE = "https://purdue.simplesyllabus.com";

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

export interface SyllabusDetail extends SyllabusSummary {
  description?: string;
  grading?: string;
  schedule?: string;
  textbooks?: string;
  extraSections?: Array<{ heading: string; content: string }>;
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

  return out.join("\n");
}

async function fetchPublicSyllabusJson(url: string): Promise<{ body: string; contentType: string } | null> {
  const res = await fetch(url, {
    headers: {
      Accept: "application/json, text/plain, */*",
      "User-Agent": "purdue-mcp/0.7.0",
    },
    signal: AbortSignal.timeout(25_000),
  });
  if (res.status === 403 || res.status === 404) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const body = await res.text();
  if (!res.ok) throw new Error(`Simple Syllabus returned ${res.status} for ${url}`);
  return { body, contentType: res.headers.get("content-type") ?? "" };
}

async function searchSyllabi(query: string, includeAllTerms = false): Promise<SyllabusSummary[]> {
  const qsCurrent = new URLSearchParams({ search: query });
  qsCurrent.append("term_statuses[]", "current");

  const candidates = includeAllTerms
    ? [`${BASE}/api2/doc-library-search?search=${encodeURIComponent(query)}`]
    : [
        `${BASE}/api2/doc-library-search?${qsCurrent}`,
        `${BASE}/api2/doc-library-search?search=${encodeURIComponent(query)}`,
      ];

  for (const url of candidates) {
    const res = await fetchPublicSyllabusJson(url);
    if (!res) continue;
    const items = parseSyllabusSearch(res.body, res.contentType);
    if (items.length) return items;
  }
  return [];
}

async function fetchSyllabusDetail(summary: SyllabusSummary): Promise<SyllabusDetail> {
  const idOrCode = summary.code ?? summary.id;
  if (!idOrCode) return summary;

  const detailUrl = `${BASE}/api2/doc-full-page-get?code=${encodeURIComponent(idOrCode)}`;
  const publicRes = await fetchPublicSyllabusJson(detailUrl).catch(() => null);
  if (publicRes) {
    const detail = parseSyllabusDetail(publicRes.body, summary);
    if (detail.description || detail.grading || detail.schedule || detail.textbooks || detail.extraSections?.length) {
      return detail;
    }
  }

  // Only invoke Entra auth for full-page body when a syllabus session is already cached.
  if (getServiceSession("syllabus")) {
    try {
      const authRes = await authenticatedFetch(SYLLABUS_CONFIG, detailUrl, {
        headers: { Accept: "application/json, text/html;q=0.9, */*;q=0.8" },
        timeoutMs: 25_000,
      });
      if (authRes.ok) {
        const detail = parseSyllabusDetail(await authRes.text(), summary);
        if (detail.description || detail.grading || detail.schedule || detail.textbooks || detail.extraSections?.length) {
          return detail;
        }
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
        "Strictly read-only lookup of Purdue Simple Syllabus entries by subject and course number (with optional term or instructor filter). Returns course section, term, instructor, syllabus sections when available, and direct URL. Source: Purdue Simple Syllabus.",
      inputSchema: {
        subject: z.string().describe("Subject abbreviation, e.g. 'CS', 'MA', 'ECE'."),
        number: z.string().describe("Course number, e.g. '18000' or '180'."),
        term: z.string().optional().describe("Optional term name filter, e.g. 'Fall 2026'."),
        instructor: z.string().optional().describe("Optional instructor name filter."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ subject, number, term, instructor }): Promise<ToolResult> =>
      runWithEntraHandling("Purdue Simple Syllabus", async () => {
        const subj = subject.trim().toUpperCase();
        const padded = padCourseNumber(number);
        const rawNum = number.trim().toUpperCase();
        const includeAllTerms = Boolean(term?.trim());

        let items = await searchSyllabi(`${subj} ${padded}`, includeAllTerms);
        if (!items.length && rawNum !== padded) {
          items = await searchSyllabi(`${subj} ${rawNum}`, includeAllTerms);
        }

        const matches = filterSyllabusMatches(items, {
          subject: subj,
          number: rawNum,
          term,
          instructor,
        });

        if (!matches.length) {
          const filters = [term ? `term "${term}"` : "", instructor ? `instructor "${instructor}"` : ""]
            .filter(Boolean)
            .join(", ");
          return text(
            `No syllabus found for ${subj} ${padded}${filters ? ` (${filters})` : ""} on Purdue Simple Syllabus.`,
          );
        }

        const primary = await fetchSyllabusDetail(matches[0]);
        const formatted = formatSyllabus(primary);
        if (matches.length === 1) return text(formatted);

        const others = matches
          .slice(1, 5)
          .map(
            (m) =>
              `- ${[m.courseCode, m.title, m.term, m.instructor].filter(Boolean).join(" · ")}${m.url ? ` (${m.url})` : ""}`,
          )
          .join("\n");
        return text(`${formatted}\n\nOther matching syllabi (${matches.length - 1} more):\n${others}`);
      }),
  );
}
