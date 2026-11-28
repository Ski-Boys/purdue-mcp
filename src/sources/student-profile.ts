import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { authenticatedFetch, DEFAULT_ENTRA_SERVICES } from "../lib/entra-auth.js";
import { stripHtml } from "../lib/http.js";
import { text, type ToolResult } from "../lib/result.js";
import { campusNowLabel } from "../lib/time.js";
import { runWithEntraHandling } from "./banner.js";

export const SELFSERVICE_CONFIG = DEFAULT_ENTRA_SERVICES.selfservice;
const BASE = "https://apps.mypurdue.purdue.edu/StudentSelfService";

export interface StudentGpaEntry {
  level?: string;
  levelDesc?: string;
  levelDescription?: string;
  typeDesc?: string;
  gpaTypeIndicatorDesc?: string;
  gpa?: string | number | null;
  hours?: string | number | null;
  hoursAttempted?: string | number | null;
  earnedHours?: string | number | null;
  gpaHours?: string | number | null;
  qualityPoints?: string | number | null;
}

export interface StandingObject {
  termDescription?: string;
  standingDescription?: string;
  fullDescription?: string;
  description?: string;
}

export interface RegStatusObject {
  allowsRegistration?: boolean;
  description?: string;
}

export interface StudentProfileInput {
  standingAsOf?: string | StandingObject | null;
  academicStanding?: string | StandingObject | null;
  enrollmentStatus?: string | RegStatusObject | null;
  regStudentStatus?: string | RegStatusObject | null;
  timeTickets?: Array<{
    description?: string;
    startDate?: string;
    endDate?: string;
    startDateDescription?: string;
    endDateDescription?: string;
    startTime?: string;
    endTime?: string;
    text?: string;
  }>;
  holdCount?: number | null;
  hasHiddenHolds?: boolean;
  overallGpa?: string | number | null;
  overallHours?: string | number | null;
  gpas?: StudentGpaEntry[];
  registeredHours?: number | string | null;
  minHours?: number | string | null;
  maxHours?: number | string | null;
  registeredCourses?: Array<{
    subject?: string;
    courseNumber?: string;
    courseTitle?: string;
    creditHours?: number | string;
    courseReferenceNumber?: string;
    term?: string;
    termDescription?: string;
  }>;
  htmlSummary?: {
    level?: string;
    classification?: string;
    campus?: string;
    college?: string;
    major?: string;
  };
}

/** Extract Banner's internal numeric `studentId` parameter from Self-Service HTML (never displayed). */
export function extractStudentIdFromHtml(html: string): string | null {
  const m =
    html.match(/studentId["':=\s]+["']?([0-9]{6,12})["']?/i) ??
    html.match(/data-student-id=["']([0-9]{6,12})["']/i);
  return m?.[1] ?? null;
}

/** Extract non-sensitive curriculum labels from Student Profile HTML if embedded server-side. */
export function extractProfileSummaryFromHtml(html: string): StudentProfileInput["htmlSummary"] {
  const clean = stripHtml(html, 12_000);
  const pick = (label: string): string | undefined => {
    const m = clean.match(new RegExp(`\\b${label}:\\s*([^\\n|]+)`, "i"));
    const val = m?.[1]?.trim();
    return val && !/^(?:Level|Class|Campus|College|Major|Degree):/i.test(val) ? val : undefined;
  };
  return {
    level: pick("Level"),
    classification: pick("Class"),
    campus: pick("Campus"),
    college: pick("College"),
    major: pick("Major"),
  };
}

function redactPuid(s: string): string {
  return s.replace(/\b\d{9}\b/g, "<PUID>");
}

function formatClockHhmm(hhmm?: string): string {
  if (!hhmm || !/^\d{4}$/.test(hhmm)) return hhmm ?? "";
  const h = Number(hhmm.slice(0, 2));
  const m = hhmm.slice(2, 4);
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  return `${h12}:${m} ${ampm}`;
}

function readLabelled(v: string | { fullDescription?: string; standingDescription?: string; description?: string; termDescription?: string } | null | undefined): string {
  if (!v) return "";
  if (typeof v === "string") return v.trim();
  if (v.fullDescription) return v.fullDescription.trim();
  const base = v.standingDescription ?? v.description ?? "";
  if (!base) return "";
  return v.termDescription ? `${base} (${v.termDescription})` : base;
}

function isSentinelHour(v: number | string | null | undefined): boolean {
  return v === undefined || v === null || v === "" || Number(v) < 0;
}

/** Format Banner Student Self-Service profile JSON into a clean read-only summary. */
export function formatStudentProfile(data: StudentProfileInput): string {
  const out = [`Purdue Student Profile · ${campusNowLabel()}`];

  const standingText = readLabelled(data.academicStanding);
  const asOfText = readLabelled(data.standingAsOf);
  if (standingText && asOfText && asOfText.toLowerCase().includes(standingText.toLowerCase())) {
    out.push(`Academic Standing: ${asOfText}`);
  } else if (standingText && asOfText) {
    out.push(`Academic Standing: ${standingText} · ${asOfText}`);
  } else if (standingText || asOfText) {
    out.push(`Academic Standing: ${standingText || asOfText}`);
  }

  if (data.overallGpa !== undefined && data.overallGpa !== null && data.overallGpa !== "") {
    const hrs =
      data.overallHours !== undefined && data.overallHours !== null && data.overallHours !== ""
        ? ` · Overall Earned Hours: ${data.overallHours}`
        : "";
    out.push(`Overall GPA: ${data.overallGpa}${hrs}`);
  }

  const meta = data.htmlSummary;
  const metaParts = [
    meta?.classification ? `Class: ${meta.classification}` : "",
    meta?.college ? `College: ${meta.college}` : "",
    meta?.major ? `Major: ${meta.major}` : "",
    meta?.campus ? `Campus: ${meta.campus}` : "",
  ].filter(Boolean);
  if (metaParts.length) out.push(metaParts.join(" · "));

  if (data.gpas?.length) {
    out.push("");
    out.push("GPA Breakdown:");
    for (const g of data.gpas) {
      const level = g.levelDesc || g.levelDescription || g.level || "Level";
      const kind = g.typeDesc || g.gpaTypeIndicatorDesc || "";
      const label = kind ? `${level} (${kind})` : level;
      const hrs = g.hours ?? g.earnedHours ?? g.gpaHours ?? "?";
      out.push(`  - ${label}: GPA ${g.gpa ?? "?"} · ${hrs} hrs`);
    }
  }

  out.push("");
  if (data.holdCount !== undefined && data.holdCount !== null) {
    out.push(
      `Holds: ${data.holdCount}${data.hasHiddenHolds ? " (additional hidden holds may apply)" : ""}`,
    );
  }
  const statusParts = [
    readLabelled(data.enrollmentStatus),
    readLabelled(data.regStudentStatus),
  ].filter(Boolean);
  if (statusParts.length) {
    out.push(`Registration Status: ${statusParts.join(" · ")}`);
  }
  if (data.timeTickets?.length) {
    out.push("Time Tickets:");
    for (const t of data.timeTickets) {
      const desc = t.description || t.text || "Time Ticket";
      const sDate = t.startDateDescription || t.startDate || "";
      const eDate = t.endDateDescription || t.endDate || "";
      const sTime = formatClockHhmm(t.startTime);
      const eTime = formatClockHhmm(t.endTime);
      const start = [sDate, sTime].filter(Boolean).join(" ");
      const end = [eDate, eTime].filter(Boolean).join(" ");
      const range = start || end ? ` (${start || "?"} → ${end || "?"})` : "";
      out.push(`  - ${desc}${range}`);
    }
  }

  if (
    !isSentinelHour(data.registeredHours) ||
    !isSentinelHour(data.minHours) ||
    !isSentinelHour(data.maxHours) ||
    data.registeredCourses?.length
  ) {
    out.push("");
    const hourLine = [
      !isSentinelHour(data.registeredHours) ? `Registered: ${data.registeredHours}` : "",
      !isSentinelHour(data.minHours) ? `Min: ${data.minHours}` : "",
      !isSentinelHour(data.maxHours) ? `Max: ${data.maxHours}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    if (hourLine) out.push(`Credit Hours — ${hourLine}`);
    for (const c of data.registeredCourses ?? []) {
      const code = [c.subject, c.courseNumber].filter(Boolean).join(" ");
      const crn = c.courseReferenceNumber ? ` · CRN ${c.courseReferenceNumber}` : "";
      const cr = c.creditHours !== undefined ? ` · ${c.creditHours} cr` : "";
      out.push(`  - ${code || "Course"}${c.courseTitle ? ` — ${c.courseTitle}` : ""}${crn}${cr}`);
    }
  }

  return redactPuid(out.join("\n"));
}

let ssbLock: Promise<void> = Promise.resolve();
async function withSelfServiceLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = ssbLock;
  let release!: () => void;
  ssbLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function fetchSelfServiceJson<T = Record<string, unknown>>(path: string): Promise<T | null> {
  const res = await authenticatedFetch(SELFSERVICE_CONFIG, `${BASE}/${path}`, {
    headers: {
      Accept: "application/json, text/javascript, */*; q=0.01",
      Referer: `${BASE}/ssb/studentProfile`,
    },
    timeoutMs: 25_000,
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const body = await res.text();
  try {
    return JSON.parse(body) as T;
  } catch {
    return null;
  }
}

export function registerStudentProfile(server: McpServer): void {
  server.registerTool(
    "my_student_profile",
    {
      title: "My Purdue Student Profile (GPA, standing, hours, holds)",
      description:
        "Strictly read-only lookup of your Banner 9 Student Self-Service profile: academic standing, overall GPA and earned credit hours, registration notices/time tickets, hold count, and active registered hours.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (): Promise<ToolResult> =>
      runWithEntraHandling("Purdue Student Profile", async () => {
        return withSelfServiceLock(async () => {
          const pageRes = await authenticatedFetch(SELFSERVICE_CONFIG, `${BASE}/ssb/studentProfile`, {
            headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
            timeoutMs: 30_000,
          });
          const html = await pageRes.text();
          if (!pageRes.ok) {
            throw new Error(`Student Self-Service returned HTTP ${pageRes.status}`);
          }

          const studentId = extractStudentIdFromHtml(html);
          if (!studentId) {
            throw new Error("Could not resolve Student Self-Service profile context.");
          }

          const sid = encodeURIComponent(studentId);
          const notices = await fetchSelfServiceJson<{
            standingAsOf?: string | StudentProfileInput["standingAsOf"];
            academicStanding?: string | StudentProfileInput["academicStanding"];
            enrollmentStatus?: string | StudentProfileInput["enrollmentStatus"];
            regStudentStatus?: string | StudentProfileInput["regStudentStatus"];
            timeTickets?: StudentProfileInput["timeTickets"];
          }>(`studentProfile/viewRegistrationNotices?studentId=${sid}`);

          const holds = await fetchSelfServiceJson<{ holdCount?: number; hasHidden?: boolean }>(
            `studentHolds/getHoldsCountCacheHolds?studentId=${sid}`,
          );

          const gpa = await fetchSelfServiceJson<{
            overallGpa?: string | number;
            overallHours?: string | number;
            gpas?: StudentGpaEntry[];
          }>(`studentProfile/viewGPAHoursList?studentId=${sid}&`);

          const courses = await fetchSelfServiceJson<{
            courses?: StudentProfileInput["registeredCourses"];
            registeredHours?: number | string;
            minHours?: number | string;
            maxHours?: number | string;
          }>(`studentProfile/viewRegisteredCourseList?studentId=${sid}`);

          return text(
            formatStudentProfile({
              standingAsOf: notices?.standingAsOf,
              academicStanding: notices?.academicStanding,
              enrollmentStatus: notices?.enrollmentStatus,
              regStudentStatus: notices?.regStudentStatus,
              timeTickets: notices?.timeTickets,
              holdCount: holds?.holdCount,
              hasHiddenHolds: holds?.hasHidden,
              overallGpa: gpa?.overallGpa,
              overallHours: gpa?.overallHours,
              gpas: gpa?.gpas,
              registeredHours: courses?.registeredHours,
              minHours: courses?.minHours,
              maxHours: courses?.maxHours,
              registeredCourses: courses?.courses,
              htmlSummary: extractProfileSummaryFromHtml(html),
            }),
          );
        });
      }),
  );
}
