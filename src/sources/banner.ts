import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  authenticatedFetch,
  EntraAuthRequiredError,
  type EntraServiceConfig,
} from "../lib/entra-auth.js";
import { directFetch, getJSON, PublicCookieJar, stripHtml } from "../lib/http.js";
import { recordCacheOutcome } from "../lib/telemetry.js";
import { TtlCache } from "../lib/ttl-cache.js";
import { text, type ToolResult } from "../lib/result.js";
import { campusNowLabel, campusToday, prettyTime } from "../lib/time.js";
import { fetchStudentProfileData, formatClockHhmm, type StudentProfileInput } from "./student-profile.js";

const BASE = "https://apps.mypurdue.purdue.edu/StudentRegistrationSsb/ssb";
const PURDUE_IO_TERMS = "https://api.purdue.io/odata/Terms";

export const BANNER_CONFIG: EntraServiceConfig = {
  service: "banner",
  loginUrl: `${BASE}/registrationHistory/registrationHistory`,
  readyUrlMatch: /apps\.mypurdue\.purdue\.edu\/StudentRegistrationSsb/i,
  cookieDomains: ["apps.mypurdue.purdue.edu", "mypurdue.purdue.edu"],
};

export interface BannerTerm {
  code: string;
  name: string;
  viewOnly: boolean;
}

export interface PurdueIoTerm {
  Code: string;
  Name: string;
  StartDate: string | null;
  EndDate: string | null;
}

export interface BannerMeetingTime {
  beginTime?: string | null;
  endTime?: string | null;
  building?: string | null;
  buildingDescription?: string | null;
  room?: string | null;
  monday?: boolean;
  tuesday?: boolean;
  wednesday?: boolean;
  thursday?: boolean;
  friday?: boolean;
  saturday?: boolean;
  sunday?: boolean;
  meetingType?: string | null;
  meetingTypeDescription?: string | null;
}

export interface BannerMeetingFaculty {
  meetingTime?: BannerMeetingTime | null;
}

export interface BannerFaculty {
  displayName?: string | null;
  emailAddress?: string | null;
  primaryIndicator?: boolean;
}

export interface BannerSection {
  id?: number;
  term?: string;
  termDesc?: string;
  courseReferenceNumber?: string;
  subject?: string;
  courseNumber?: string;
  sequenceNumber?: string;
  courseTitle?: string;
  scheduleTypeDescription?: string;
  instructionalMethodDescription?: string | null;
  campusDescription?: string | null;
  creditHours?: number | null;
  maximumEnrollment?: number;
  enrollment?: number;
  seatsAvailable?: number;
  waitCapacity?: number;
  waitCount?: number;
  waitAvailable?: number;
  openSection?: boolean;
  faculty?: BannerFaculty[];
  meetingsFaculty?: BannerMeetingFaculty[];
}

export interface BannerSearchResponse {
  success?: boolean;
  totalCount?: number;
  data?: BannerSection[] | null;
}

export interface BannerEnrolledSection {
  crn: string;
  subject: string;
  courseNumber: string;
  sequenceNumber: string;
  title: string;
  creditHours: number | null;
  status: string;
  scheduleType: string;
  gradeMode: string;
  meetings: string[];
  instructors: string[];
}

export interface BannerHold {
  description: string;
  reason?: string;
  originator?: string;
  fromDate?: string;
  toDate?: string;
}

export interface BannerTimeTicket {
  description?: string;
  startDate?: string;
  endDate?: string;
  beginTime?: string;
  endTime?: string;
}

export interface BannerRegistrationStatus {
  registrationPermitted: boolean | null;
  pinRequired: boolean | null;
  studentLevel?: string;
  classification?: string;
  academicStanding?: string;
  program?: string;
  major?: string;
  totalCredit?: number | null;
  minHours?: number | null;
  maxHours?: number | null;
  registeredCount?: number | null;
  holds: BannerHold[];
  timeTickets: BannerTimeTicket[];
  failureReasons: string[];
  rawTextFallback?: string;
}

export interface EntraErrorLike {
  code: EntraAuthRequiredError["code"];
  mfaNumber?: string;
  message: string;
}

export function isEntraAuthRequiredError(err: unknown): err is EntraErrorLike {
  if (err instanceof EntraAuthRequiredError) return true;
  if (err instanceof Error && err.name === "EntraAuthRequiredError") {
    const code = (err as { code?: unknown }).code;
    return (
      code === "NOT_CONFIGURED" ||
      code === "MFA_NUMBER_MATCH" ||
      code === "COOLDOWN" ||
      code === "AUTH_FAILED"
    );
  }
  return false;
}

export function formatEntraAuthError(
  err: EntraErrorLike,
  serviceLabel = "Purdue Banner",
): string {
  const setupHint =
    "Configure PURDUE_ENTRA_USERNAME, PURDUE_ENTRA_PASSWORD, and PURDUE_ENTRA_TOTP_SECRET, " +
    "or run `purdue-mcp-auth login` to authenticate interactively.";

  switch (err.code) {
    case "MFA_NUMBER_MATCH": {
      const codeText = err.mfaNumber
        ? `Approve number ${err.mfaNumber} in Microsoft Authenticator.`
        : "Approve the number-match prompt in Microsoft Authenticator.";
      return (
        `${serviceLabel} requires Microsoft Entra MFA number matching. ${codeText}\n` +
        `To avoid interactive prompts, set PURDUE_ENTRA_TOTP_SECRET (with PURDUE_ENTRA_USERNAME and PURDUE_ENTRA_PASSWORD) or run \`purdue-mcp-auth login\`.`
      );
    }
    case "NOT_CONFIGURED":
      return `${serviceLabel} authentication is not configured (${err.message}).\n${setupHint}`;
    case "COOLDOWN":
      return (
        `${serviceLabel} authentication is temporarily in cooldown (${err.message}).\n` +
        `Wait a few minutes or run \`purdue-mcp-auth login\` (with PURDUE_ENTRA_USERNAME, PURDUE_ENTRA_PASSWORD, PURDUE_ENTRA_TOTP_SECRET for unattended TOTP).`
      );
    case "AUTH_FAILED":
      return `${serviceLabel} authentication failed (${err.message}).\nVerify PURDUE_ENTRA_USERNAME, PURDUE_ENTRA_PASSWORD, and PURDUE_ENTRA_TOTP_SECRET, or run \`purdue-mcp-auth login\`.`;
  }
}

export async function runWithEntraHandling(
  serviceLabel: string,
  fn: () => Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (isEntraAuthRequiredError(err)) {
      return text(formatEntraAuthError(err, serviceLabel), true);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return text(`${serviceLabel} error: ${msg}`, true);
  }
}

export function padCourseNumber(n: string): string {
  const trimmed = n.trim();
  return /^\d{1,5}$/.test(trimmed) ? trimmed.padEnd(5, "0") : trimmed.toUpperCase();
}

export function cleanBannerHtml(raw: string | null | undefined, max = 1400): string {
  if (!raw) return "";
  const withoutScripts = raw.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  return stripHtml(withoutScripts, max);
}

export function parseBannerTerms(raw: unknown): BannerTerm[] {
  if (!Array.isArray(raw)) return [];
  const out: BannerTerm[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const code = String(rec.code ?? "").trim();
    const name = cleanBannerHtml(String(rec.description ?? rec.name ?? ""), 200);
    if (!/^\d{6}$/.test(code) || code === "999999" || !name) continue;
    out.push({
      code,
      name,
      viewOnly: /view\s*only/i.test(name),
    });
  }
  return out;
}

function isoDatePrefix(s: string | null | undefined): string | null {
  if (!s) return null;
  const prefix = s.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(prefix) ? prefix : null;
}

/**
 * Resolve a Banner term from optional user input, or pick the current campus term
 * using Purdue.io Terms StartDate/EndDate (.slice(0, 10) compared against campusToday()).
 * Fixes PR #1's view-only jump and ISO timestamp end-date boundary bug.
 */
export function resolveBannerTerm(
  bannerTerms: BannerTerm[],
  purdueIoTerms: PurdueIoTerm[],
  input?: string,
  today = campusToday(),
): BannerTerm | undefined {
  if (!bannerTerms.length) return undefined;

  if (input && input.trim()) {
    const q = input.trim().toLowerCase();
    return (
      bannerTerms.find((t) => t.code.toLowerCase() === q) ??
      bannerTerms.find(
        (t) => t.name.toLowerCase().replace(/\s*\(view only\)\s*/i, "").trim() === q,
      ) ??
      bannerTerms.find((t) => t.name.toLowerCase().includes(q))
    );
  }

  const datedByCode = new Map<string, { start: string; end: string }>();
  for (const pt of purdueIoTerms) {
    if (!pt || pt.Code === "999999") continue;
    const start = isoDatePrefix(pt.StartDate);
    const end = isoDatePrefix(pt.EndDate);
    if (start && end) datedByCode.set(pt.Code, { start, end });
  }

  const joined = bannerTerms
    .map((term) => ({ term, range: datedByCode.get(term.code) }))
    .filter((x): x is { term: BannerTerm; range: { start: string; end: string } } => Boolean(x.range));

  const active = joined.filter((x) => x.range.start <= today && today <= x.range.end);
  if (active.length) {
    return (
      active.find((x) => !x.term.viewOnly)?.term ??
      active.sort((a, b) => b.range.start.localeCompare(a.range.start))[0].term
    );
  }

  const upcoming = joined
    .filter((x) => x.range.start > today)
    .sort((a, b) => a.range.start.localeCompare(b.range.start));
  if (upcoming.length) return upcoming[0].term;

  if (joined.length) {
    return joined.sort((a, b) => b.range.end.localeCompare(a.range.end))[0].term;
  }

  return bannerTerms.find((t) => !t.viewOnly) ?? bannerTerms[0];
}

function formatBannerClock(hhmm: string | null | undefined): string {
  if (!hhmm) return "";
  const digits = hhmm.replace(/\D/g, "");
  if (digits.length < 3 || digits.length > 4) return hhmm;
  const padded = digits.padStart(4, "0");
  return prettyTime(`${padded.slice(0, 2)}:${padded.slice(2, 4)}:00`);
}

export function formatBannerMeeting(mf: BannerMeetingFaculty): string {
  const mt = mf.meetingTime;
  if (!mt) return "";

  const dayFlags: [keyof BannerMeetingTime, string][] = [
    ["monday", "M"],
    ["tuesday", "T"],
    ["wednesday", "W"],
    ["thursday", "R"],
    ["friday", "F"],
    ["saturday", "S"],
    ["sunday", "U"],
  ];
  const days = dayFlags
    .filter(([k]) => Boolean(mt[k]))
    .map(([, ch]) => ch)
    .join("");

  const begin = formatBannerClock(mt.beginTime);
  const end = formatBannerClock(mt.endTime);
  const time = begin && end ? `${begin}–${end}` : begin || "TBA";

  const building = mt.building?.trim() || mt.buildingDescription?.trim() || "";
  const room = mt.room?.trim() || "";
  const where = building && room ? `${building} ${room}` : building || room || "location TBA";
  const kind = mt.meetingTypeDescription?.trim() || mt.meetingType?.trim() || "";

  return [kind, days || "TBA", time, where].filter(Boolean).join(" · ");
}

function formatFacultyNames(faculty: BannerFaculty[] | undefined): string {
  if (!faculty?.length) return "";
  const sorted = [...faculty].sort(
    (a, b) => Number(Boolean(b.primaryIndicator)) - Number(Boolean(a.primaryIndicator)),
  );
  const names = sorted
    .map((f) => cleanBannerHtml(f.displayName ?? "", 100))
    .filter(Boolean);
  return names.join(", ");
}

export function formatBannerSearchResults(opts: {
  subject: string;
  number: string;
  termName: string;
  sections: BannerSection[];
  totalCount?: number;
  openOnly?: boolean;
  limit?: number;
  timestampLabel?: string;
}): string {
  const subj = opts.subject.trim().toUpperCase();
  const num = padCourseNumber(opts.number);
  const all = opts.sections;
  const stamp = opts.timestampLabel ?? campusNowLabel();

  if (!all.length) {
    return `No ${subj} ${num} sections found in ${opts.termName}.`;
  }

  const cap = opts.limit ?? 25;
  const checked = all.slice(0, cap);
  const shown = opts.openOnly
    ? checked.filter((s) => (s.seatsAvailable ?? 0) > 0)
    : checked;

  if (!shown.length) {
    return `Every ${subj} ${num} section in ${opts.termName} is full (${checked.length} checked).`;
  }

  const body = shown
    .map((s) => {
      const code = `${s.subject ?? subj} ${s.courseNumber ?? num}`.trim();
      const seq = s.sequenceNumber ? ` ${s.sequenceNumber}` : "";
      const kind = s.scheduleTypeDescription ? ` (${s.scheduleTypeDescription})` : "";
      const crn = s.courseReferenceNumber ?? "?";

      const hasSeatCounts =
        typeof s.seatsAvailable === "number" && typeof s.maximumEnrollment === "number";
      const seats = hasSeatCounts
        ? `${s.seatsAvailable} of ${s.maximumEnrollment} seats open (${s.enrollment ?? 0} enrolled)`
        : "seat data unavailable";
      const wl =
        typeof s.waitCapacity === "number" && s.waitCapacity > 0
          ? ` · waitlist ${s.waitCount ?? 0}/${s.waitCapacity}`
          : "";

      const meetings = (s.meetingsFaculty ?? []).map(formatBannerMeeting).filter(Boolean);
      const meetLines = meetings.map((m) => `\n  ${m}`).join("");
      const instructors = formatFacultyNames(s.faculty);
      const instrLine = instructors ? `\n  Instructor: ${instructors}` : "";

      return `${code}${seq}${kind} — CRN ${crn}\n  ${seats}${wl}${meetLines}${instrLine}`;
    })
    .join("\n\n");

  const totalAvailable = opts.totalCount ?? all.length;
  const totalOpen = checked.reduce((n, s) => n + Math.max(0, s.seatsAvailable ?? 0), 0);
  const scope =
    totalAvailable > checked.length
      ? `${shown.length} shown of ${checked.length} checked (${totalAvailable} sections exist — raise limit to check the rest)`
      : `${shown.length} shown of ${totalAvailable} section(s)`;

  return (
    `${subj} ${num} — ${opts.termName} (${stamp})\n` +
    `${scope} · ${totalOpen} seats open across the ${checked.length} checked\n\n${body}`
  );
}

export function parseEnrollmentInfoHtml(raw: string): {
  seats: { capacity: number; actual: number; remaining: number } | null;
  waitlist: { capacity: number; actual: number; remaining: number } | null;
} {
  const num = (re: RegExp): number | null => {
    const m = re.exec(raw);
    return m ? Number(m[1]) : null;
  };
  const cap = num(/Enrollment\s*Maximum[^0-9-]*(-?\d+)/i);
  const actual = num(/Enrollment\s*Actual[^0-9-]*(-?\d+)/i);
  const rem = num(/Enrollment\s*Seats\s*Available[^0-9-]*(-?\d+)/i);

  const wCap = num(/Waitlist\s*Capacity[^0-9-]*(-?\d+)/i);
  const wActual = num(/Waitlist\s*Actual[^0-9-]*(-?\d+)/i);
  const wRem = num(/Waitlist\s*Seats\s*Available[^0-9-]*(-?\d+)/i);

  return {
    seats: cap !== null && actual !== null && rem !== null
      ? { capacity: cap, actual, remaining: rem }
      : null,
    waitlist: wCap !== null && wActual !== null && wRem !== null
      ? { capacity: wCap, actual: wActual, remaining: wRem }
      : null,
  };
}

export function formatSectionDetails(opts: {
  crn: string;
  termName: string;
  section?: BannerSection | null;
  enrollmentFallback?: ReturnType<typeof parseEnrollmentInfoHtml> | null;
  prerequisites?: string;
  restrictions?: string;
  description?: string;
  timestampLabel?: string;
}): string {
  const stamp = opts.timestampLabel ?? campusNowLabel();
  const s = opts.section;
  const headerCourse =
    s?.subject && s?.courseNumber
      ? `${s.subject} ${s.courseNumber}${s.sequenceNumber ? ` ${s.sequenceNumber}` : ""}${s.courseTitle ? ` — ${cleanBannerHtml(s.courseTitle, 140)}` : ""} (CRN ${opts.crn})`
      : `CRN ${opts.crn}`;

  const out: string[] = [`${headerCourse} — ${opts.termName} (${stamp})`];

  const seats =
    s && typeof s.seatsAvailable === "number" && typeof s.maximumEnrollment === "number"
      ? {
          capacity: s.maximumEnrollment,
          actual: s.enrollment ?? 0,
          remaining: s.seatsAvailable,
        }
      : opts.enrollmentFallback?.seats ?? null;

  const waitlist =
    s && typeof s.waitCapacity === "number"
      ? {
          capacity: s.waitCapacity,
          actual: s.waitCount ?? 0,
          remaining: s.waitAvailable ?? Math.max(0, s.waitCapacity - (s.waitCount ?? 0)),
        }
      : opts.enrollmentFallback?.waitlist ?? null;

  if (seats) {
    out.push(`\nSeats: ${seats.remaining} open — ${seats.actual} enrolled of ${seats.capacity}`);
  }
  if (waitlist && (waitlist.capacity > 0 || waitlist.actual > 0)) {
    out.push(`Waitlist: ${waitlist.remaining} open — ${waitlist.actual} of ${waitlist.capacity}`);
  }

  const meetings = (s?.meetingsFaculty ?? []).map(formatBannerMeeting).filter(Boolean);
  if (meetings.length) {
    out.push(`\nMeetings:\n  ${meetings.join("\n  ")}`);
  }
  const instructors = formatFacultyNames(s?.faculty);
  if (instructors) {
    out.push(`Instructor: ${instructors}`);
  }

  if (opts.description) out.push(`\nDescription:\n  ${opts.description}`);
  if (opts.restrictions) out.push(`\nRestrictions:\n  ${opts.restrictions}`);
  if (opts.prerequisites) out.push(`\nPrerequisites:\n  ${opts.prerequisites}`);

  return out.join("\n");
}

function asArray(val: unknown): unknown[] {
  return Array.isArray(val) ? val : [];
}

function extractMeetingStrings(item: Record<string, unknown>): string[] {
  const mf = asArray(item.meetingsFaculty ?? item.meetingTimes);
  const out: string[] = [];
  for (const entry of mf) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    if ("meetingTime" in rec) {
      const formatted = formatBannerMeeting(rec as BannerMeetingFaculty);
      if (formatted) out.push(formatted);
    } else {
      const formatted = formatBannerMeeting({ meetingTime: rec as BannerMeetingTime });
      if (formatted) out.push(formatted);
    }
  }
  return out;
}

export function parseBannerSchedule(raw: unknown): BannerEnrolledSection[] {
  let rows: unknown[] = [];
  if (Array.isArray(raw)) {
    rows = raw;
  } else if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const dataObj =
      obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
        ? (obj.data as Record<string, unknown>)
        : null;
    const candidate =
      obj.registrationHistoryList ??
      obj.studentSchedule ??
      obj.schedule ??
      dataObj?.registrations ??
      obj.registrations ??
      (Array.isArray(obj.data) ? obj.data : null);
    if (Array.isArray(candidate)) rows = candidate;
  }

  const out: BannerEnrolledSection[] = [];
  for (const entry of rows) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const status = cleanBannerHtml(
      String(
        rec.courseRegistrationStatusDescription ??
          rec.registrationStatusDescription ??
          rec.statusDescription ??
          rec.registrationStatusCode ??
          "Registered",
      ),
      60,
    );
    if (/\b(drop|dropped|deleted|cancel|cancelled|withdrawn)\b/i.test(status)) {
      continue;
    }
    const crn = String(rec.courseReferenceNumber ?? rec.crn ?? "").trim();
    const displayMatch = /^([A-Z]{2,5})\s+(\d{3,5}[A-Z]?)$/i.exec(
      String(rec.courseDisplay ?? "").trim(),
    );
    const subject = String(rec.subject ?? displayMatch?.[1] ?? rec.subjectDescription ?? "").trim();
    const courseNumber = String(rec.courseNumber ?? displayMatch?.[2] ?? "").trim();
    const sequenceNumber = String(rec.sequenceNumber ?? "").trim();
    const title = cleanBannerHtml(String(rec.courseTitle ?? rec.title ?? ""), 160);
    const creditRaw = rec.creditHour ?? rec.creditHours;
    const creditHours =
      typeof creditRaw === "number" && Number.isFinite(creditRaw) ? creditRaw : null;

    const rawInstructors = rec.faculty ?? rec.instructors ?? rec.instructorNames;
    const instructors = (
      typeof rawInstructors === "string"
        ? rawInstructors.split(/;\s*/).filter(Boolean)
        : asArray(rawInstructors)
    )
      .map((f) => {
        if (typeof f === "string") return cleanBannerHtml(f, 80);
        if (f && typeof f === "object") {
          const fr = f as Record<string, unknown>;
          return cleanBannerHtml(String(fr.displayName ?? fr.name ?? ""), 80);
        }
        return "";
      })
      .filter(Boolean);

    out.push({
      crn,
      subject,
      courseNumber,
      sequenceNumber,
      title,
      creditHours,
      status: status || "Registered",
      scheduleType: cleanBannerHtml(
        String(rec.scheduleDescription ?? rec.scheduleTypeDescription ?? rec.instructionalMethodDescription ?? ""),
        60,
      ),
      gradeMode: cleanBannerHtml(String(rec.gradingModeDescription ?? rec.gradeModeDescription ?? ""), 60),
      meetings: extractMeetingStrings(rec),
      instructors,
    });
  }
  return out;
}

export function formatBannerSchedule(opts: {
  termName: string;
  termCode: string;
  sections: BannerEnrolledSection[];
  timestampLabel?: string;
}): string {
  const stamp = opts.timestampLabel ?? campusNowLabel();
  if (!opts.sections.length) {
    return `No enrolled sections found for ${opts.termName} (${opts.termCode}).`;
  }

  const totalCredits = opts.sections.reduce((sum, s) => sum + (s.creditHours ?? 0), 0);
  const creditSummary =
    totalCredits > 0 ? ` · ${totalCredits} credit hour(s)` : "";

  const lines = opts.sections.map((s) => {
    const code = [s.subject, s.courseNumber, s.sequenceNumber].filter(Boolean).join(" ") || "Section";
    const title = s.title ? ` — ${s.title}` : "";
    const crn = s.crn ? `CRN ${s.crn}` : "";
    const credits = s.creditHours !== null ? `${s.creditHours} cr` : "";
    const meta = [crn, s.scheduleType, credits, s.status].filter(Boolean).join(" · ");
    const meet = s.meetings.map((m) => `\n  ${m}`).join("");
    const instr = s.instructors.length ? `\n  Instructor: ${s.instructors.join(", ")}` : "";
    return `${code}${title}\n  ${meta}${meet}${instr}`;
  });

  return (
    `My Schedule — ${opts.termName} (${opts.termCode}) · ${stamp}\n` +
    `${opts.sections.length} enrolled section(s)${creditSummary}\n\n` +
    lines.join("\n\n")
  );
}

function normalizeTicketTime(raw: unknown): string | undefined {
  const cleaned = cleanBannerHtml(String(raw ?? ""), 20);
  if (!cleaned) return undefined;
  return /^\d{4}$/.test(cleaned) ? formatClockHhmm(cleaned) : cleaned;
}

function readProfileStandingLabel(
  v: StudentProfileInput["academicStanding"] | StudentProfileInput["standingAsOf"],
): string | undefined {
  if (!v) return undefined;
  if (typeof v === "string") return v.trim() || undefined;
  if (v.fullDescription) return v.fullDescription.trim() || undefined;
  const base = v.standingDescription ?? v.description ?? "";
  if (!base) return undefined;
  return v.termDescription ? `${base} (${v.termDescription})` : base;
}

function toNonNegativeNumber(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Merge Student Self-Service profile data (time tickets, holds, eligibility, hours) into Banner registration status JSON. */
export function mergeProfileIntoRegistrationStatus(
  histRaw: Record<string, unknown> | null,
  profile: StudentProfileInput | null,
): Record<string, unknown> {
  const base: Record<string, unknown> = { ...(histRaw ?? {}) };
  if (!profile) return base;

  const existingStatus =
    base.studentStatus && typeof base.studentStatus === "object"
      ? (base.studentStatus as Record<string, unknown>)
      : {};
  const existingData =
    base.data && typeof base.data === "object"
      ? (base.data as Record<string, unknown>)
      : {};

  const mergedStatus: Record<string, unknown> = { ...existingStatus };

  const hasTickets =
    (Array.isArray(existingStatus.timeTickets) && existingStatus.timeTickets.length > 0) ||
    (Array.isArray(base.timeTickets) && base.timeTickets.length > 0) ||
    (Array.isArray(existingStatus.registrationTimeTickets) &&
      existingStatus.registrationTimeTickets.length > 0);
  if (!hasTickets && profile.timeTickets?.length) {
    mergedStatus.timeTickets = profile.timeTickets;
  }

  if (
    mergedStatus.registrationPermitted === undefined &&
    base.registrationPermitted === undefined &&
    profile.regStudentStatus &&
    typeof profile.regStudentStatus === "object" &&
    typeof profile.regStudentStatus.allowsRegistration === "boolean"
  ) {
    mergedStatus.registrationPermitted = profile.regStudentStatus.allowsRegistration;
  }

  if (!mergedStatus.academicStanding && !existingData.academicStanding) {
    const standing =
      readProfileStandingLabel(profile.academicStanding) ??
      readProfileStandingLabel(profile.standingAsOf);
    if (standing) mergedStatus.academicStanding = standing;
  }

  if (profile.htmlSummary) {
    if (!mergedStatus.classification && profile.htmlSummary.classification) {
      mergedStatus.classification = profile.htmlSummary.classification;
    }
    if (!mergedStatus.major && profile.htmlSummary.major) {
      mergedStatus.major = profile.htmlSummary.major;
    }
    if (!mergedStatus.program && profile.htmlSummary.college) {
      mergedStatus.program = profile.htmlSummary.college;
    }
  }

  const hasHolds =
    (Array.isArray(existingStatus.holds) && existingStatus.holds.length > 0) ||
    (Array.isArray(base.holds) && base.holds.length > 0);
  if (!hasHolds && typeof profile.holdCount === "number" && profile.holdCount > 0) {
    mergedStatus.holds = [
      {
        description: `${profile.holdCount} active hold(s) on Student Profile${
          profile.hasHiddenHolds ? " (additional hidden holds may apply)" : ""
        }`,
      },
    ];
  }

  if (mergedStatus.totalCredit === undefined && existingData.totalCredit === undefined) {
    const regHours = toNonNegativeNumber(profile.registeredHours);
    if (regHours !== undefined) mergedStatus.totalCredit = regHours;
  }
  if (mergedStatus.minHours === undefined && existingData.minHours === undefined) {
    const minH = toNonNegativeNumber(profile.minHours);
    if (minH !== undefined) mergedStatus.minHours = minH;
  }
  if (mergedStatus.maxHours === undefined && existingData.maxHours === undefined) {
    const maxH = toNonNegativeNumber(profile.maxHours);
    if (maxH !== undefined) mergedStatus.maxHours = maxH;
  }
  if (
    !Array.isArray(mergedStatus.registrations) &&
    !Array.isArray(existingData.registrations) &&
    Array.isArray(profile.registeredCourses)
  ) {
    mergedStatus.registrations = profile.registeredCourses;
  }

  return {
    ...base,
    studentStatus: mergedStatus,
  };
}

export function parseRegistrationStatus(raw: unknown): BannerRegistrationStatus {
  if (typeof raw === "string") {
    return {
      registrationPermitted: null,
      pinRequired: null,
      holds: [],
      timeTickets: [],
      failureReasons: [],
      rawTextFallback: cleanBannerHtml(raw, 2000),
    };
  }

  const root = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const dataObj =
    root.data && typeof root.data === "object"
      ? (root.data as Record<string, unknown>)
      : null;
  const inner =
    (root.studentStatus && typeof root.studentStatus === "object"
      ? (root.studentStatus as Record<string, unknown>)
      : null) ??
    dataObj ??
    root;

  const holdsRaw = asArray(inner.holds ?? root.holds ?? inner.studentHolds);
  const holds: BannerHold[] = holdsRaw
    .filter((h): h is Record<string, unknown> => Boolean(h && typeof h === "object"))
    .map((h) => ({
      description: cleanBannerHtml(
        String(h.description ?? h.holdTypeDescription ?? h.holdDescription ?? "Hold"),
        160,
      ),
      reason: cleanBannerHtml(String(h.reason ?? h.holdReason ?? ""), 240) || undefined,
      originator: cleanBannerHtml(String(h.originator ?? h.originatorDescription ?? ""), 120) || undefined,
      fromDate: cleanBannerHtml(String(h.fromDate ?? h.startDate ?? ""), 40) || undefined,
      toDate: cleanBannerHtml(String(h.toDate ?? h.endDate ?? ""), 40) || undefined,
    }));

  const ticketsRaw = asArray(
    inner.timeTickets ?? root.timeTickets ?? inner.registrationTimeTickets,
  );
  const timeTickets: BannerTimeTicket[] = ticketsRaw
    .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
    .map((t) => ({
      description: cleanBannerHtml(String(t.description ?? t.ticketDescription ?? t.text ?? t.title ?? ""), 140) || undefined,
      startDate: cleanBannerHtml(String(t.startDateDescription ?? t.startDate ?? t.beginDate ?? ""), 40) || undefined,
      endDate: cleanBannerHtml(String(t.endDateDescription ?? t.endDate ?? ""), 40) || undefined,
      beginTime: normalizeTicketTime(t.beginTime ?? t.startTime),
      endTime: normalizeTicketTime(t.endTime),
    }));

  const failuresRaw = asArray(
    inner.failureReasons ?? root.failureReasons ?? inner.failures ?? root.failures,
  );
  const failureReasons = failuresRaw
    .map((f) => {
      if (typeof f === "string") return cleanBannerHtml(f, 200);
      if (f && typeof f === "object") {
        const rec = f as Record<string, unknown>;
        return cleanBannerHtml(String(rec.message ?? rec.description ?? rec.reason ?? ""), 200);
      }
      return "";
    })
    .filter(Boolean);

  const permittedRaw = inner.registrationPermitted ?? inner.eligibleToRegister ?? root.registrationPermitted;
  const pinRaw = inner.pinRequired ?? inner.alternatePinRequired ?? root.pinRequired;
  const numOrNull = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const regs = Array.isArray(inner.registrations)
    ? inner.registrations
    : Array.isArray(dataObj?.registrations)
      ? dataObj.registrations
      : null;

  return {
    registrationPermitted: typeof permittedRaw === "boolean" ? permittedRaw : null,
    pinRequired: typeof pinRaw === "boolean" ? pinRaw : null,
    studentLevel: cleanBannerHtml(String(inner.studentLevel ?? inner.level ?? ""), 80) || undefined,
    classification: cleanBannerHtml(String(inner.classification ?? inner.classCode ?? ""), 80) || undefined,
    academicStanding: cleanBannerHtml(String(inner.academicStanding ?? ""), 100) || undefined,
    program: cleanBannerHtml(String(inner.program ?? inner.programDescription ?? ""), 120) || undefined,
    major: cleanBannerHtml(String(inner.major ?? inner.majorDescription ?? ""), 120) || undefined,
    totalCredit: numOrNull(inner.totalCredit ?? dataObj?.totalCredit),
    minHours: numOrNull(inner.minHours ?? dataObj?.minHours),
    maxHours: numOrNull(inner.maxHours ?? dataObj?.maxHours),
    registeredCount: regs ? regs.length : null,
    holds,
    timeTickets,
    failureReasons,
  };
}

export function formatRegistrationStatus(opts: {
  termName: string;
  termCode: string;
  status: BannerRegistrationStatus;
  timestampLabel?: string;
}): string {
  const stamp = opts.timestampLabel ?? campusNowLabel();
  const st = opts.status;

  if (
    st.rawTextFallback &&
    !st.holds.length &&
    !st.timeTickets.length &&
    st.registrationPermitted === null &&
    st.totalCredit === null
  ) {
    return `Registration Status — ${opts.termName} (${opts.termCode}) · ${stamp}\n\n${st.rawTextFallback}`;
  }

  const out: string[] = [`Registration Status — ${opts.termName} (${opts.termCode}) · ${stamp}`];

  if (st.registrationPermitted !== null) {
    out.push(`Eligible to Register: ${st.registrationPermitted ? "Yes" : "No"}`);
  }
  if (st.pinRequired !== null) {
    out.push(`Registration PIN Required: ${st.pinRequired ? "Yes" : "No"}`);
  }
  if (st.totalCredit !== null || st.maxHours !== null) {
    const parts = [
      st.totalCredit !== null ? `Enrolled Credits: ${st.totalCredit}` : "",
      st.registeredCount !== null ? `Sections: ${st.registeredCount}` : "",
      st.minHours !== null || st.maxHours !== null
        ? `Allowed Hours: ${st.minHours ?? 0}–${st.maxHours ?? "?"}`
        : "",
    ].filter(Boolean);
    if (parts.length) out.push(parts.join(" · "));
  }

  const profile = [
    st.studentLevel ? `Level: ${st.studentLevel}` : "",
    st.classification ? `Class: ${st.classification}` : "",
    st.academicStanding ? `Standing: ${st.academicStanding}` : "",
    st.program ? `Program: ${st.program}` : "",
    st.major ? `Major: ${st.major}` : "",
  ].filter(Boolean);
  if (profile.length) out.push(profile.join(" · "));

  if (st.failureReasons.length) {
    out.push(`\nNotices / Restrictions:\n  - ${st.failureReasons.join("\n  - ")}`);
  }

  if (st.timeTickets.length) {
    const tLines = st.timeTickets.map((t) => {
      const window = [
        t.startDate && t.beginTime ? `${t.startDate} ${t.beginTime}` : t.startDate,
        t.endDate && t.endTime ? `${t.endDate} ${t.endTime}` : t.endDate,
      ]
        .filter(Boolean)
        .join(" → ");
      return [t.description, window].filter(Boolean).join(": ") || "Time ticket present";
    });
    out.push(`\nTime Tickets / Events:\n  - ${tLines.join("\n  - ")}`);
  } else {
    out.push("\nTime Tickets / Events: None reported");
  }

  if (st.holds.length) {
    const hLines = st.holds.map((h) => {
      const dates = h.fromDate || h.toDate ? ` (${h.fromDate ?? "?"} → ${h.toDate ?? "indefinite"})` : "";
      const extras = [h.reason, h.originator ? `from ${h.originator}` : ""].filter(Boolean).join(" · ");
      return `${h.description}${dates}${extras ? ` — ${extras}` : ""}`;
    });
    out.push(`\nHolds (${st.holds.length}):\n  - ${hLines.join("\n  - ")}`);
  } else {
    out.push("\nHolds: None");
  }

  return out.join("\n");
}

// Serialize stateful Banner 9 session actions so concurrent calls do not clash on JSESSIONID.
function createBannerLock() {
  let chain: Promise<void> = Promise.resolve();
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = chain;
    let release!: () => void;
    chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

const withBannerAuthLock = createBannerLock();

const BANNER_TERMS_TTL_MS = 60 * 60_000; // 1h
const BANNER_AVAILABILITY_TTL_MS = 45_000; // 45s
const BANNER_FRAGMENT_TTL_MS = 2 * 60 * 60_000; // 2h
const BANNER_TERM_JAR_TTL_MS = 10 * 60_000; // 10m

interface BannerTermJar {
  jar: PublicCookieJar;
  selectedAt: number;
  inFlightSelect: Promise<PublicCookieJar> | null;
}

const termsCookieJar = new PublicCookieJar();
const termJars = new Map<string, BannerTermJar>();

const bannerTermsCache = new TtlCache<BannerTerm[]>({ maxEntries: 4 });
const bannerAvailabilityCache = new TtlCache<{
  term: BannerTerm;
  sections: BannerSection[];
  totalCount: number;
}>({ maxEntries: 256 });
const bannerFragmentCache = new TtlCache<string>({ maxEntries: 512 });

function normalizeBannerTermCodeHint(hint: string): string | null {
  const raw = hint.trim();
  if (/^\d{6}$/.test(raw)) return raw;
  const unitimeMatch = /^(Spring|Fall|Summer|Winter)(\d{4})(?:PWL|PIN|[A-Z0-9]+)?$/i.exec(raw);
  if (unitimeMatch) {
    const season = unitimeMatch[1].toLowerCase();
    const year = Number(unitimeMatch[2]);
    if (season === "fall") return `${year + 1}10`;
    if (season === "winter") return `${year + 1}13`;
    if (season === "spring") return `${year}20`;
    return `${year}30`;
  }
  return null;
}

/**
 * Invalidate cached `course_availability` entries (e.g. immediately after UniTime
 * `apply_course_requests` or `apply_schedule_change` mutates registration).
 */
export function invalidateBannerAvailabilityCache(termHint?: string): number {
  if (!termHint?.trim()) {
    return bannerAvailabilityCache.invalidatePrefix("avail:");
  }
  const code = normalizeBannerTermCodeHint(termHint);
  if (code) {
    return bannerAvailabilityCache.invalidatePrefix(`avail:${code}:`);
  }
  return bannerAvailabilityCache.invalidatePrefix("avail:");
}

/** Clear all public Banner caches and term cookie jars (for tests). */
export function clearBannerPublicCaches(): void {
  bannerTermsCache.clear();
  bannerAvailabilityCache.clear();
  bannerFragmentCache.clear();
  termsCookieJar.clear();
  termJars.clear();
}

function getOrCreateTermJar(termCode: string): BannerTermJar {
  let entry = termJars.get(termCode);
  if (!entry) {
    entry = { jar: new PublicCookieJar(), selectedAt: 0, inFlightSelect: null };
    termJars.set(termCode, entry);
  }
  return entry;
}

async function publicBannerFetch(
  path: string,
  init: RequestInit = {},
  cookieJar: PublicCookieJar = termsCookieJar,
): Promise<Response> {
  return directFetch(`${BASE}/${path}`, {
    ...init,
    cookieJar,
    timeoutMs: 30_000,
  });
}

async function publicBannerGetJson<T = unknown>(
  path: string,
  cookieJar: PublicCookieJar = termsCookieJar,
): Promise<T> {
  const res = await publicBannerFetch(
    path,
    {
      headers: { Accept: "application/json, text/javascript, */*; q=0.01" },
    },
    cookieJar,
  );
  const body = await res.text();
  if (!res.ok) throw new Error(`Banner returned ${res.status} for ${path}`);
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new Error(`Banner returned non-JSON response for ${path}`);
  }
}

async function publicBannerPostForm(
  path: string,
  params: Record<string, string>,
  cookieJar: PublicCookieJar = termsCookieJar,
): Promise<Response> {
  const form = new URLSearchParams(params);
  return publicBannerFetch(
    path,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Accept: "application/json, text/html, */*; q=0.01",
      },
      body: form.toString(),
    },
    cookieJar,
  );
}

async function fetchBannerTerms(): Promise<BannerTerm[]> {
  return bannerTermsCache.getOrLoad(
    "terms",
    BANNER_TERMS_TTL_MS,
    async () => {
      const data = await publicBannerGetJson<unknown>(
        "classSearch/getTerms?searchTerm=&offset=1&max=20",
        termsCookieJar,
      );
      return parseBannerTerms(data);
    },
    { shouldCache: (terms) => terms.length > 0 },
  );
}

async function fetchPurdueIoTermsSafe(): Promise<PurdueIoTerm[]> {
  try {
    const res = await getJSON<{ value?: PurdueIoTerm[] }>(PURDUE_IO_TERMS, {
      ttlMs: 6 * 60 * 60_000,
    });
    return res.value ?? [];
  } catch {
    return [];
  }
}

async function resolveTerm(input?: string): Promise<{ term?: BannerTerm; all: BannerTerm[] }> {
  const all = await fetchBannerTerms();
  const purdueIo = input?.trim() ? [] : await fetchPurdueIoTermsSafe();
  return { term: resolveBannerTerm(all, purdueIo, input), all };
}

/** Resolve a Banner term name or code for other authenticated Banner tools. */
export async function resolveBannerTermForTool(
  input?: string,
): Promise<{ term?: BannerTerm; all: BannerTerm[] }> {
  return resolveTerm(input);
}

async function ensureTermJar(termCode: string, forceRefresh = false): Promise<PublicCookieJar> {
  const entry = getOrCreateTermJar(termCode);
  if (
    !forceRefresh &&
    entry.selectedAt > 0 &&
    Date.now() - entry.selectedAt < BANNER_TERM_JAR_TTL_MS &&
    entry.jar.size > 0
  ) {
    return entry.jar;
  }

  if (entry.inFlightSelect && !forceRefresh) {
    return entry.inFlightSelect;
  }

  const work = (async () => {
    if (forceRefresh) {
      entry.jar.clear();
      entry.selectedAt = 0;
    }
    const res = await publicBannerPostForm(
      "term/search?mode=search",
      { term: termCode },
      entry.jar,
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Banner returned ${res.status} selecting search term ${termCode}`);
    }
    await res.body?.cancel().catch(() => {});
    await publicBannerPostForm("classSearch/resetDataForm", {}, entry.jar)
      .then((r) => r.body?.cancel().catch(() => {}))
      .catch(() => undefined);
    entry.selectedAt = Date.now();
    return entry.jar;
  })().finally(() => {
    if (entry.inFlightSelect === work) {
      entry.inFlightSelect = null;
    }
  });

  entry.inFlightSelect = work;
  return work;
}

async function runWithTermJar<T>(
  termCode: string,
  fn: (jar: PublicCookieJar) => Promise<{ retryAuth?: boolean; value: T }>,
): Promise<T> {
  let jar = await ensureTermJar(termCode);
  const first = await fn(jar);
  if (!first.retryAuth) return first.value;
  jar = await ensureTermJar(termCode, true);
  const second = await fn(jar);
  return second.value;
}

async function fetchSectionDetailHtmlLive(
  endpoint: string,
  termCode: string,
  crn: string,
): Promise<string> {
  return runWithTermJar(termCode, async (jar) => {
    const res = await publicBannerPostForm(
      `searchResults/${endpoint}`,
      {
        term: termCode,
        courseReferenceNumber: crn,
      },
      jar,
    );
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      return { retryAuth: true, value: "" };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { value: "" };
    }
    return { value: await res.text() };
  });
}

async function fetchCachedSectionFragment(
  endpoint: "getSectionPrerequisites" | "getRestrictions" | "getCourseDescription",
  termCode: string,
  crn: string,
): Promise<string> {
  const cleanCrn = crn.trim();
  const key = `frag:${endpoint}:${termCode}:${cleanCrn}`;
  return bannerFragmentCache
    .getOrLoad(key, BANNER_FRAGMENT_TTL_MS, async () =>
      runWithTermJar(termCode, async (jar) => {
        const res = await publicBannerPostForm(
          `searchResults/${endpoint}`,
          {
            term: termCode,
            courseReferenceNumber: cleanCrn,
          },
          jar,
        );
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel().catch(() => {});
          return { retryAuth: true, value: "" };
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`Banner returned ${res.status} for ${endpoint}`);
        }
        return { value: await res.text() };
      }),
    )
    .catch(() => "");
}

/** Fetch live Banner 9 sections for a subject/course/term (reused by availability and planner). */
export async function fetchBannerCourseSections(
  subject: string,
  number: string,
  term?: string,
  pageSize = 60,
): Promise<{ term: BannerTerm; sections: BannerSection[]; totalCount: number }> {
  const { term: t } = await resolveTerm(term);
  if (!t) {
    throw new Error(`Unknown term "${term ?? ""}". Call banner_terms.`);
  }
  const subj = subject.trim().toUpperCase();
  const num = padCourseNumber(number);
  const maxSize = Math.max(pageSize, 60);
  const cacheKey = `avail:${t.code}:${subj}:${num}:${maxSize}`;

  return bannerAvailabilityCache.getOrLoad(
    cacheKey,
    BANNER_AVAILABILITY_TTL_MS,
    async () => {
      const resp = await runWithTermJar(t.code, async (jar) => {
        const qs = new URLSearchParams({
          txt_subject: subj,
          txt_courseNumber: num,
          txt_term: t.code,
          startDatepicker: "",
          endDatepicker: "",
          pageOffset: "0",
          pageMaxSize: String(maxSize),
          sortColumn: "subjectDescription",
          sortDirection: "asc",
        });
        const res = await publicBannerFetch(
          `searchResults/searchResults?${qs}`,
          { headers: { Accept: "application/json, text/javascript, */*; q=0.01" } },
          jar,
        );
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel().catch(() => {});
          return { retryAuth: true, value: {} as BannerSearchResponse };
        }
        const body = await res.text();
        if (!res.ok) throw new Error(`Banner returned ${res.status} for searchResults/searchResults`);
        let parsed: BannerSearchResponse;
        try {
          parsed = JSON.parse(body) as BannerSearchResponse;
        } catch {
          throw new Error("Banner returned non-JSON response for searchResults/searchResults");
        }
        if (parsed.success === false) {
          return { retryAuth: true, value: parsed };
        }
        return { value: parsed };
      });

      const sections = resp.data ?? [];
      return {
        term: t,
        sections,
        totalCount: resp.totalCount ?? sections.length,
      };
    },
  );
}

/** Fetch prerequisites and restrictions text for a specific Banner CRN. */
export async function fetchBannerSectionRestrictions(
  termCode: string,
  crn: string,
): Promise<{ prerequisites: string; restrictions: string }> {
  const cleanCrn = crn.trim();
  const [prereqHtml, restrictHtml] = await Promise.all([
    fetchCachedSectionFragment("getSectionPrerequisites", termCode, cleanCrn),
    fetchCachedSectionFragment("getRestrictions", termCode, cleanCrn),
  ]);
  return {
    prerequisites: cleanBannerHtml(prereqHtml, 1200),
    restrictions: cleanBannerHtml(restrictHtml, 1200),
  };
}

async function bannerAuthGetJson<T = unknown>(path: string): Promise<T | null> {
  return withBannerAuthLock(async () => {
    const res = await authenticatedFetch(BANNER_CONFIG, `${BASE}/${path}`, {
      headers: { Accept: "application/json, text/javascript, */*; q=0.01" },
      timeoutMs: 30_000,
    });
    if (res.status === 403 || res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const body = await res.text();
    if (!res.ok) throw new Error(`Banner returned ${res.status} for ${path}`);
    try {
      return JSON.parse(body) as T;
    } catch {
      return null;
    }
  });
}

export function registerBanner(server: McpServer) {
  server.registerTool(
    "banner_terms",
    {
      title: "List Banner registration terms",
      description:
        "Terms available in Purdue's Banner 9 live registration system, newest first. Terms marked 'View Only' are closed to registration. Source: Purdue Banner 9 StudentRegistrationSsb.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (): Promise<ToolResult> =>
      runWithEntraHandling("Purdue Banner", async () => {
        const all = await fetchBannerTerms();
        if (!all.length) return text("No terms returned by Banner 9.");
        return text(all.map((t) => `${t.code} — ${t.name}`).join("\n"));
      }),
  );

  server.registerTool(
    "course_availability",
    {
      title: "Live seat and waitlist counts for a course",
      description:
        "How many seats are actually open in each section of a course right now, with waitlist counts, CRNs, meeting times, and instructors. Authoritative live registration data from Purdue Banner 9 StudentRegistrationSsb.",
      inputSchema: {
        subject: z.string().describe("Subject abbreviation, e.g. 'CS', 'MA', 'ENGL'."),
        number: z.string().describe("Course number, e.g. '18000' or '180'."),
        term: z
          .string()
          .optional()
          .describe(
            "Term code ('202710') or name ('Fall 2026'). Defaults to the current campus term (or next upcoming term between semesters).",
          ),
        open_only: z.boolean().optional().describe("Only sections with seats remaining."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(60)
          .optional()
          .describe("Max sections to return. Default 25."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ subject, number, term, open_only, limit }): Promise<ToolResult> =>
      runWithEntraHandling("Purdue Banner", async () => {
        const subj = subject.trim().toUpperCase();
        const num = padCourseNumber(number);
        const cap = limit ?? 25;
        const { term: t, sections, totalCount } = await fetchBannerCourseSections(
          subj,
          num,
          term,
          cap,
        );

        return text(
          formatBannerSearchResults({
            subject: subj,
            number: num,
            termName: t.name,
            sections,
            totalCount,
            openOnly: open_only,
            limit: cap,
          }),
        );
      }),
  );

  server.registerTool(
    "section_details",
    {
      title: "Full registration detail for one CRN",
      description:
        "Everything Banner 9 knows about one section: seats, waitlist, meetings, prerequisites, restrictions, and course description. Answers 'why can't I register for this'. Source: Purdue Banner 9 StudentRegistrationSsb.",
      inputSchema: {
        crn: z.string().describe("The 5-digit CRN, e.g. '13610'."),
        term: z
          .string()
          .optional()
          .describe(
            "Term code or name. Defaults to the current campus term (or next upcoming term between semesters).",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ crn, term }): Promise<ToolResult> =>
      runWithEntraHandling("Purdue Banner", async () => {
        const { term: t } = await resolveTerm(term);
        if (!t) return text(`Unknown term "${term ?? ""}". Call banner_terms.`, true);

        const cleanCrn = crn.trim();
        recordCacheOutcome(false);
        const [matched, prereqHtml, restrictHtml, descHtml] = await Promise.all([
          runWithTermJar(t.code, async (jar) => {
            const qs = new URLSearchParams({
              txt_term: t.code,
              txt_courseReferenceNumber: cleanCrn,
              pageOffset: "0",
              pageMaxSize: "10",
              sortColumn: "subjectDescription",
              sortDirection: "asc",
            });
            const res = await publicBannerFetch(
              `searchResults/searchResults?${qs}`,
              { headers: { Accept: "application/json, text/javascript, */*; q=0.01" } },
              jar,
            );
            if (res.status === 401 || res.status === 403) {
              await res.body?.cancel().catch(() => {});
              return { retryAuth: true, value: null };
            }
            const body = await res.text();
            if (!res.ok) throw new Error(`Banner returned ${res.status} for searchResults/searchResults`);
            let parsed: BannerSearchResponse;
            try {
              parsed = JSON.parse(body) as BannerSearchResponse;
            } catch {
              throw new Error("Banner returned non-JSON response for searchResults/searchResults");
            }
            if (parsed.success === false) {
              return { retryAuth: true, value: null };
            }
            const found = (parsed.data ?? []).find((s) => s.courseReferenceNumber === cleanCrn) ?? null;
            return { value: found };
          }),
          fetchCachedSectionFragment("getSectionPrerequisites", t.code, cleanCrn),
          fetchCachedSectionFragment("getRestrictions", t.code, cleanCrn),
          fetchCachedSectionFragment("getCourseDescription", t.code, cleanCrn),
        ]);

        const enrollHtml = matched
          ? ""
          : await fetchSectionDetailHtmlLive("getEnrollmentInfo", t.code, cleanCrn);

        const prerequisites = cleanBannerHtml(prereqHtml, 1200);
        const restrictions = cleanBannerHtml(restrictHtml, 1200);
        const description = cleanBannerHtml(descHtml, 1200);
        const enrollmentFallback = enrollHtml ? parseEnrollmentInfoHtml(enrollHtml) : null;

        const hasRealText = (val: string) =>
          Boolean(val) &&
          !/^No\s+(?:prerequisite|restriction|course\s+description)\s+information\s+available\.?$/i.test(
            val,
          );

        if (
          !matched &&
          !enrollmentFallback?.seats &&
          !hasRealText(prerequisites) &&
          !hasRealText(restrictions) &&
          !hasRealText(description)
        ) {
          return text(`No section found for CRN ${cleanCrn} in ${t.name}.`);
        }

        return text(
          formatSectionDetails({
            crn: cleanCrn,
            termName: t.name,
            section: matched,
            enrollmentFallback,
            prerequisites,
            restrictions,
            description,
          }),
        );
      }),
  );

  server.registerTool(
    "my_schedule",
    {
      title: "My enrolled Purdue class schedule",
      description:
        "Strictly read-only lookup of your enrolled sections, CRNs, credit hours, meeting times, and instructors for a term from Purdue Banner 9 (Entra SSO authenticated). Never modifies registration.",
      inputSchema: {
        term: z
          .string()
          .optional()
          .describe(
            "Term code ('202710') or name ('Fall 2026'). Defaults to the current campus term (or next upcoming term).",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ term }): Promise<ToolResult> =>
      runWithEntraHandling("Purdue Banner", async () => {
        const { term: t } = await resolveTerm(term);
        if (!t) return text(`Unknown term "${term ?? ""}". Call banner_terms.`, true);

        const raw = await bannerAuthGetJson<unknown>(
          `registrationHistory/reset?term=${encodeURIComponent(t.code)}`,
        );

        const sections = parseBannerSchedule(raw);
        return text(
          formatBannerSchedule({
            termName: t.name,
            termCode: t.code,
            sections,
          }),
        );
      }),
  );

  server.registerTool(
    "my_registration_status",
    {
      title: "My Purdue registration time ticket and holds",
      description:
        "Strictly read-only lookup of your Banner 9 credit hours, registration events/time tickets, and holds for a term (Entra SSO authenticated). Never modifies registration.",
      inputSchema: {
        term: z
          .string()
          .optional()
          .describe(
            "Term code ('202710') or name ('Fall 2026'). Defaults to the current campus term (or next upcoming term).",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ term }): Promise<ToolResult> =>
      runWithEntraHandling("Purdue Banner", async () => {
        const { term: t } = await resolveTerm(term);
        if (!t) return text(`Unknown term "${term ?? ""}". Call banner_terms.`, true);

        const [histRaw, profile] = await Promise.all([
          bannerAuthGetJson<Record<string, unknown>>(
            `registrationHistory/reset?term=${encodeURIComponent(t.code)}`,
          ),
          fetchStudentProfileData(t.code).catch((err) => {
            if (isEntraAuthRequiredError(err)) throw err;
            return null;
          }),
        ]);

        const status = parseRegistrationStatus(
          mergeProfileIntoRegistrationStatus(histRaw, profile),
        );
        return text(
          formatRegistrationStatus({
            termName: t.name,
            termCode: t.code,
            status,
          }),
        );
      }),
  );
}
