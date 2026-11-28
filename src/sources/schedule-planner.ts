import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { campusNowLabel } from "../lib/time.js";
import { text, type ToolResult } from "../lib/result.js";
import { extractCourseCode } from "../lib/write-guard.js";
import {
  type BannerMeetingFaculty,
  type BannerSection,
  fetchBannerCourseSections,
  formatBannerMeeting,
  runWithEntraHandling,
} from "./banner.js";
import { fetchBoilerGradesByCourse, type GradeAggregate } from "./grades.js";
import { fetchPurdueRmpProfessor, type RmpTeacherSummary } from "./ratemyprofessors.js";

export type DayCode = "M" | "T" | "W" | "R" | "F" | "S" | "U";

export interface PlannerMeeting {
  days: DayCode[];
  startMin: number | null;
  endMin: number | null;
  label: string;
}

export interface TimeWindow {
  days: DayCode[];
  startMin: number;
  endMin: number;
  raw: string;
}

export interface CourseComponentChoice {
  course: string;
  sections: BannerSection[];
  meetings: PlannerMeeting[];
  instructors: string[];
  minSeatsAvailable: number | null;
}

export interface PlannerPreferences {
  preferredProfessors?: readonly string[];
  avoidProfessors?: readonly string[];
  earliestStart?: string;
  latestEnd?: string;
  avoidDays?: readonly string[];
  freeTimes?: readonly string[];
  strictTimeFilter?: boolean;
  preferBackToBack?: "no_preference" | "prefer" | "avoid";
  openOnly?: boolean;
  campus?: string;
  maxSchedules?: number;
  gradesByCourse?: ReadonlyMap<string, ReadonlyMap<string, GradeAggregate>>;
  rmpByInstructor?: ReadonlyMap<string, RmpTeacherSummary>;
}

export interface RankedSchedule {
  score: number;
  choices: CourseComponentChoice[];
  notes: string[];
  instructorGrades: Array<{ course: string; instructor: string; stats: GradeAggregate }>;
  instructorRmp: Array<{ course: string; instructor: string; rmp: RmpTeacherSummary }>;
}

const DAY_TOKEN_MAP: Record<string, DayCode> = {
  MON: "M",
  MONDAY: "M",
  M: "M",
  TUE: "T",
  TUES: "T",
  TUESDAY: "T",
  T: "T",
  WED: "W",
  WEDNESDAY: "W",
  W: "W",
  THU: "R",
  THUR: "R",
  THURS: "R",
  THURSDAY: "R",
  R: "R",
  FRI: "F",
  FRIDAY: "F",
  F: "F",
  SAT: "S",
  SATURDAY: "S",
  S: "S",
  SUN: "U",
  SUNDAY: "U",
  U: "U",
};

const COMPACT_DAYS_RE = /^[MTWRFSU]+$/i;
const MAX_TUPLES_PER_COURSE = 40;
const MAX_SEARCH_STATES = 5000;

/** Parse `"0930"`, `"9:30 AM"`, `"1:30p"`, `"10:30a"`, `"14:30"`, `"8am"` into minutes from midnight. */
export function parseClockMinutes(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;

  // Banner 4-digit HHmm
  if (/^\d{3,4}$/.test(s)) {
    const padded = s.padStart(4, "0");
    const h = Number(padded.slice(0, 2));
    const m = Number(padded.slice(2, 4));
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) return h * 60 + m;
    return null;
  }

  const m = /^(\d{1,2})(?::(\d{2}))?\s*(a|am|p|pm)?$/i.exec(s);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const meridiem = m[3]?.toLowerCase() ?? "";
  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) return null;

  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    const isPm = meridiem.startsWith("p");
    if (isPm && hour !== 12) hour += 12;
    if (!isPm && hour === 12) hour = 0;
  }
  return hour * 60 + minute;
}

/** Parse day tokens (`"MWF"`, `"Monday Wednesday"`, `"T R"`) into normalized DayCode array. */
export function parseDayTokens(raw: string): DayCode[] {
  const cleaned = raw.replace(/[,/]+/g, " ").trim();
  if (!cleaned) return [];
  const days = new Set<DayCode>();
  for (const tok of cleaned.split(/\s+/)) {
    const upper = tok.toUpperCase();
    if (DAY_TOKEN_MAP[upper]) {
      days.add(DAY_TOKEN_MAP[upper]);
    } else if (COMPACT_DAYS_RE.test(upper)) {
      for (const ch of upper) {
        days.add(ch as DayCode);
      }
    }
  }
  return [...days];
}

/** Parse free-time blocks like `"MWF 8:30a-10:20a"` or `"Friday 12:00 PM - 5:00 PM"`. */
export function parseFreeTimeWindows(rawList: readonly string[]): TimeWindow[] {
  const out: TimeWindow[] = [];
  for (const raw of rawList) {
    const trimmed = raw.replace(/^free\s+/i, "").trim();
    const m = /^(.+?)\s+(\d{1,2}(?::\d{2})?\s*(?:am?|pm?)?)\s*[-–—to]+\s*(\d{1,2}(?::\d{2})?\s*(?:am?|pm?)?)$/i.exec(
      trimmed,
    );
    if (!m) continue;
    const days = parseDayTokens(m[1]);
    const startMin = parseClockMinutes(m[2]);
    const endMin = parseClockMinutes(m[3]);
    if (!days.length || startMin === null || endMin === null || endMin <= startMin) continue;
    out.push({ days, startMin, endMin, raw });
  }
  return out;
}

function bannerMeetingToPlanner(mf: BannerMeetingFaculty): PlannerMeeting {
  const mt = mf.meetingTime;
  if (!mt) {
    return { days: [], startMin: null, endMin: null, label: "" };
  }
  const days: DayCode[] = [];
  if (mt.monday) days.push("M");
  if (mt.tuesday) days.push("T");
  if (mt.wednesday) days.push("W");
  if (mt.thursday) days.push("R");
  if (mt.friday) days.push("F");
  if (mt.saturday) days.push("S");
  if (mt.sunday) days.push("U");
  return {
    days,
    startMin: mt.beginTime ? parseClockMinutes(mt.beginTime) : null,
    endMin: mt.endTime ? parseClockMinutes(mt.endTime) : null,
    label: formatBannerMeeting(mf),
  };
}

/** Return true if any pair of dated/timed meetings overlap in both day and clock window. */
export function sectionsConflict(
  a: readonly PlannerMeeting[],
  b: readonly PlannerMeeting[],
): boolean {
  for (const ma of a) {
    if (!ma.days.length || ma.startMin === null || ma.endMin === null) continue;
    for (const mb of b) {
      if (!mb.days.length || mb.startMin === null || mb.endMin === null) continue;
      if (!ma.days.some((d) => mb.days.includes(d))) continue;
      if (ma.startMin < mb.endMin && mb.startMin < ma.endMin) {
        return true;
      }
    }
  }
  return false;
}

function normalizePersonTokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

/** Fuzzy-match a professor preference substring against a section instructor name. */
export function instructorMatchesQuery(instructor: string, query: string): boolean {
  const iLower = instructor.trim().toLowerCase();
  const qLower = query.trim().toLowerCase();
  if (!iLower || !qLower) return false;
  if (iLower.includes(qLower)) return true;
  const qTokens = normalizePersonTokens(qLower);
  const iTokens = normalizePersonTokens(iLower);
  if (!qTokens.length || !iTokens.length) return false;
  return qTokens.every((qt) => iTokens.some((it) => it.startsWith(qt)));
}

/** Match a Banner instructor (`"Paul A Valiant"`) to a BoilerGrades instructor (`"Valiant, Paul A."`). */
export function matchInstructorGrade(
  bannerInstructor: string,
  gradeMap: ReadonlyMap<string, GradeAggregate> | undefined,
): { key: string; stats: GradeAggregate } | null {
  if (!gradeMap || gradeMap.size === 0 || !bannerInstructor.trim()) return null;
  const bTokens = normalizePersonTokens(bannerInstructor);
  if (!bTokens.length) return null;
  const bLast = bTokens[bTokens.length - 1];
  const bFirst = bTokens[0];

  let best: { key: string; stats: GradeAggregate; score: number } | null = null;
  for (const [key, stats] of gradeMap.entries()) {
    const parts = key.split(",").map((s) => s.trim());
    const lastPartTokens = normalizePersonTokens(parts[0] ?? key);
    const firstPartTokens = normalizePersonTokens(parts[1] ?? "");
    const gLast = lastPartTokens[lastPartTokens.length - 1] ?? lastPartTokens[0];
    if (!gLast || gLast !== bLast) continue;

    let score = 10;
    const gFirst = firstPartTokens[0];
    if (gFirst && bFirst) {
      if (gFirst === bFirst) score += 20;
      else if (gFirst[0] === bFirst[0]) score += 10;
      else score -= 5;
    }
    if (!best || score > best.score) {
      best = { key, stats, score };
    }
  }
  return best && best.score >= 10 ? { key: best.key, stats: best.stats } : null;
}

function sectionInstructors(sec: BannerSection): string[] {
  return (sec.faculty ?? [])
    .map((f) => f.displayName?.trim() ?? "")
    .filter(Boolean);
}

function matchesCampus(sec: BannerSection, campusFilter?: string): boolean {
  if (!campusFilter || /^all$/i.test(campusFilter.trim())) return true;
  const desc = sec.campusDescription?.trim() ?? "";
  if (!desc) return true;
  const target = campusFilter.trim().toLowerCase();
  if (target === "pwl" || target.includes("west lafayette")) {
    return !/indianapolis/i.test(desc);
  }
  return desc.toLowerCase().includes(target);
}

function expandCourseTuples(
  course: string,
  rawSections: readonly BannerSection[],
  prefs: PlannerPreferences,
): { tuples: CourseComponentChoice[]; droppedByFilter: string | null } {
  const openOnly = prefs.openOnly ?? true;
  const byCampus = rawSections.filter((s) => matchesCampus(s, prefs.campus ?? "West Lafayette"));
  if (!byCampus.length) {
    return { tuples: [], droppedByFilter: "no sections matched campus filter" };
  }

  const eligible = openOnly
    ? byCampus.filter((s) => typeof s.seatsAvailable !== "number" || s.seatsAvailable > 0)
    : byCampus;
  if (!eligible.length) {
    return { tuples: [], droppedByFilter: `all ${byCampus.length} section(s) are currently full` };
  }

  // Group sections by scheduleTypeDescription (e.g. Lecture, Practice Study Observation, Laboratory).
  const byType = new Map<string, BannerSection[]>();
  for (const sec of eligible) {
    const key = (sec.scheduleTypeDescription ?? "Section").trim();
    const list = byType.get(key) ?? [];
    list.push(sec);
    byType.set(key, list);
  }

  // Deduplicate identical time/instructor sections within each component type, preferring most open seats.
  const componentGroups: BannerSection[][] = [];
  for (const group of byType.values()) {
    const bestBySig = new Map<string, BannerSection>();
    for (const sec of group) {
      const meetings = (sec.meetingsFaculty ?? []).map(bannerMeetingToPlanner);
      const timeSig = meetings
        .map((m) => `${m.days.join("")}:${m.startMin ?? "?"}-${m.endMin ?? "?"}`)
        .sort()
        .join("|");
      const instrSig = sectionInstructors(sec).sort().join(",");
      const sig = `${timeSig}#${instrSig || sec.sequenceNumber || sec.courseReferenceNumber || ""}`;
      const cur = bestBySig.get(sig);
      if (!cur || (sec.seatsAvailable ?? 0) > (cur.seatsAvailable ?? 0)) {
        bestBySig.set(sig, sec);
      }
    }
    const deduped = [...bestBySig.values()].sort(
      (a, b) => (b.seatsAvailable ?? 0) - (a.seatsAvailable ?? 0),
    );
    componentGroups.push(deduped.slice(0, 12));
  }

  let combinations: BannerSection[][] = [[]];
  for (const group of componentGroups) {
    const next: BannerSection[][] = [];
    for (const prefix of combinations) {
      for (const sec of group) {
        const secMeetings = (sec.meetingsFaculty ?? []).map(bannerMeetingToPlanner);
        const prefixMeetings = prefix.flatMap((p) =>
          (p.meetingsFaculty ?? []).map(bannerMeetingToPlanner),
        );
        if (!sectionsConflict(prefixMeetings, secMeetings)) {
          next.push([...prefix, sec]);
        }
        if (next.length >= MAX_TUPLES_PER_COURSE * 3) break;
      }
      if (next.length >= MAX_TUPLES_PER_COURSE * 3) break;
    }
    combinations = next;
    if (!combinations.length) break;
  }

  const choices: CourseComponentChoice[] = combinations.map((sections) => {
    const meetings = sections.flatMap((s) => (s.meetingsFaculty ?? []).map(bannerMeetingToPlanner));
    const instructors = [...new Set(sections.flatMap(sectionInstructors))];
    const seatNums = sections
      .map((s) => s.seatsAvailable)
      .filter((n): n is number => typeof n === "number");
    return {
      course,
      sections,
      meetings,
      instructors,
      minSeatsAvailable: seatNums.length ? Math.min(...seatNums) : null,
    };
  });

  // Sort single-course tuples roughly by professor match + seat availability before truncation.
  const prefProfs = prefs.preferredProfessors ?? [];
  const avoidProfs = prefs.avoidProfessors ?? [];
  choices.sort((a, b) => {
    const rankTuple = (ch: CourseComponentChoice): number => {
      let s = 0;
      for (const instr of ch.instructors) {
        if (prefProfs.some((p) => instructorMatchesQuery(instr, p))) s += 40;
        if (avoidProfs.some((p) => instructorMatchesQuery(instr, p))) s -= 60;
      }
      if ((ch.minSeatsAvailable ?? 0) > 0) s += 5;
      return s;
    };
    return rankTuple(b) - rankTuple(a);
  });

  if (!choices.length) {
    return { tuples: [], droppedByFilter: "no non-conflicting component combination found" };
  }
  return { tuples: choices.slice(0, MAX_TUPLES_PER_COURSE), droppedByFilter: null };
}

function countBackToBackTransitions(allMeetings: readonly PlannerMeeting[]): number {
  const byDay = new Map<DayCode, Array<{ start: number; end: number }>>();
  for (const m of allMeetings) {
    if (m.startMin === null || m.endMin === null) continue;
    for (const d of m.days) {
      const list = byDay.get(d) ?? [];
      list.push({ start: m.startMin, end: m.endMin });
      byDay.set(d, list);
    }
  }
  let count = 0;
  for (const slots of byDay.values()) {
    slots.sort((a, b) => a.start - b.start);
    for (let i = 1; i < slots.length; i++) {
      const gap = slots[i].start - slots[i - 1].end;
      if (gap >= 0 && gap <= 20) count += 1;
    }
  }
  return count;
}

/**
 * Pure schedule optimizer: builds conflict-free multi-course schedules from Banner sections
 * and scores them against professor, BoilerGrades GPA, time-window, and gap preferences.
 */
export function buildRankedSchedules(
  courseSections: ReadonlyArray<{ course: string; sections: BannerSection[] }>,
  prefs: PlannerPreferences = {},
): { schedules: RankedSchedule[]; skipped: Array<{ course: string; reason: string }> } {
  const skipped: Array<{ course: string; reason: string }> = [];
  const earliestMin = prefs.earliestStart ? parseClockMinutes(prefs.earliestStart) : null;
  const latestMin = prefs.latestEnd ? parseClockMinutes(prefs.latestEnd) : null;
  const avoidDays = new Set(parseDayTokens((prefs.avoidDays ?? []).join(" ")));
  const freeWindows = parseFreeTimeWindows(prefs.freeTimes ?? []);
  const prefProfs = prefs.preferredProfessors ?? [];
  const avoidProfs = prefs.avoidProfessors ?? [];

  const prepared: Array<{ course: string; tuples: CourseComponentChoice[] }> = [];
  for (const entry of courseSections) {
    const { tuples, droppedByFilter } = expandCourseTuples(entry.course, entry.sections, prefs);
    if (!tuples.length) {
      skipped.push({ course: entry.course, reason: droppedByFilter ?? "no sections available" });
      continue;
    }
    if (prefs.strictTimeFilter) {
      const filtered = tuples.filter((t) =>
        t.meetings.every((m) => {
          if (m.days.some((d) => avoidDays.has(d))) return false;
          if (earliestMin !== null && m.startMin !== null && m.startMin < earliestMin) return false;
          if (latestMin !== null && m.endMin !== null && m.endMin > latestMin) return false;
          for (const fw of freeWindows) {
            if (
              m.startMin !== null &&
              m.endMin !== null &&
              m.days.some((d) => fw.days.includes(d)) &&
              m.startMin < fw.endMin &&
              fw.startMin < m.endMin
            ) {
              return false;
            }
          }
          return true;
        }),
      );
      if (!filtered.length) {
        skipped.push({
          course: entry.course,
          reason: "strict_time_filter excluded every section",
        });
        continue;
      }
      prepared.push({ course: entry.course, tuples: filtered });
    } else {
      prepared.push({ course: entry.course, tuples });
    }
  }

  if (!prepared.length) {
    return { schedules: [], skipped };
  }

  // Order courses with fewest tuples first to prune conflicts early.
  prepared.sort((a, b) => a.tuples.length - b.tuples.length);

  let states = 0;
  const solutions: CourseComponentChoice[][] = [];

  const backtrack = (
    idx: number,
    chosen: CourseComponentChoice[],
    chosenMeetings: PlannerMeeting[],
  ): void => {
    if (states >= MAX_SEARCH_STATES) return;
    if (idx === prepared.length) {
      solutions.push([...chosen]);
      return;
    }
    for (const tuple of prepared[idx].tuples) {
      states += 1;
      if (states > MAX_SEARCH_STATES) return;
      if (sectionsConflict(chosenMeetings, tuple.meetings)) continue;
      chosen.push(tuple);
      backtrack(idx + 1, chosen, [...chosenMeetings, ...tuple.meetings]);
      chosen.pop();
    }
  };

  backtrack(0, [], []);

  const ranked: RankedSchedule[] = solutions.map((choices) => {
    let score = 0;
    const notes = new Set<string>();
    const instructorGrades: RankedSchedule["instructorGrades"] = [];
    const instructorRmp: RankedSchedule["instructorRmp"] = [];
    const seenGradeKey = new Set<string>();
    const seenRmpKey = new Set<string>();

    for (const ch of choices) {
      if (prefs.openOnly === false && (ch.minSeatsAvailable ?? 0) > 0) {
        score += 5;
      }
      for (const instr of ch.instructors) {
        if (prefProfs.some((p) => instructorMatchesQuery(instr, p))) {
          score += 40;
          notes.add(`Preferred prof: ${instr}`);
        }
        if (avoidProfs.some((p) => instructorMatchesQuery(instr, p))) {
          score -= 60;
          notes.add(`Avoided prof: ${instr}`);
        }
        const gradeMap = prefs.gradesByCourse?.get(ch.course);
        const matched = matchInstructorGrade(instr, gradeMap);
        if (matched && matched.stats.avgGpa !== null) {
          score += Number(((matched.stats.avgGpa - 3.0) * 12).toFixed(2));
          const gk = `${ch.course}|${instr}`;
          if (!seenGradeKey.has(gk)) {
            seenGradeKey.add(gk);
            instructorGrades.push({ course: ch.course, instructor: instr, stats: matched.stats });
          }
        }
        const rmp = prefs.rmpByInstructor?.get(instr);
        if (rmp && rmp.avgRating > 0) {
          if (rmp.numRatings >= 3) {
            score += Number(((rmp.avgRating - 3.5) * 8).toFixed(2));
          }
          const rk = `${ch.course}|${instr}`;
          if (!seenRmpKey.has(rk)) {
            seenRmpKey.add(rk);
            instructorRmp.push({ course: ch.course, instructor: instr, rmp });
          }
        }
      }
      for (const m of ch.meetings) {
        if (m.days.some((d) => avoidDays.has(d))) {
          score -= 25;
          notes.add(`Meets on avoided day (${[...avoidDays].join("/")})`);
        }
        if (earliestMin !== null && m.startMin !== null && m.startMin < earliestMin) {
          score -= 25;
          notes.add(`Starts before ${prefs.earliestStart}`);
        }
        if (latestMin !== null && m.endMin !== null && m.endMin > latestMin) {
          score -= 25;
          notes.add(`Ends after ${prefs.latestEnd}`);
        }
        for (const fw of freeWindows) {
          if (
            m.startMin !== null &&
            m.endMin !== null &&
            m.days.some((d) => fw.days.includes(d)) &&
            m.startMin < fw.endMin &&
            fw.startMin < m.endMin
          ) {
            score -= 30;
            notes.add(`Overlaps free time (${fw.raw})`);
          }
        }
      }
    }

    const allMeetings = choices.flatMap((c) => c.meetings);
    const b2b = countBackToBackTransitions(allMeetings);
    if (prefs.preferBackToBack === "prefer" && b2b > 0) {
      score += b2b * 8;
      notes.add(`${b2b} back-to-back transition(s)`);
    } else if (prefs.preferBackToBack === "avoid" && b2b > 0) {
      score -= b2b * 8;
      notes.add(`${b2b} back-to-back transition(s)`);
    }

    return {
      score: Math.round(score * 10) / 10,
      choices,
      notes: [...notes],
      instructorGrades,
      instructorRmp,
    };
  });

  ranked.sort((a, b) => b.score - a.score);

  // Keep distinct top combinations (avoid repeating identical CRN sets).
  const maxOut = Math.max(1, Math.min(prefs.maxSchedules ?? 3, 5));
  const out: RankedSchedule[] = [];
  const seenSig = new Set<string>();
  for (const sol of ranked) {
    const sig = sol.choices
      .flatMap((c) => c.sections.map((s) => s.courseReferenceNumber ?? ""))
      .sort()
      .join(",");
    if (seenSig.has(sig)) continue;
    seenSig.add(sig);
    out.push(sol);
    if (out.length >= maxOut) break;
  }

  return { schedules: out, skipped };
}

export function registerSchedulePlanner(server: McpServer): void {
  server.registerTool(
    "plan_schedule",
    {
      title: "Build conflict-free Purdue schedules ranked by professor, GPA & time preferences",
      description:
        "Strictly read-only schedule optimizer combining live Banner 9 seats, BoilerGrades historical professor GPAs, and your time/professor/gap preferences. Never modifies registration.",
      inputSchema: {
        courses: z
          .array(z.string())
          .min(1)
          .max(8)
          .describe("Courses to schedule, e.g. ['CS 38100', 'CS 34800', 'MA 41600']."),
        term: z
          .string()
          .optional()
          .describe("Banner term code ('202720') or name ('Spring 2027'). Defaults to current/next term."),
        preferred_professors: z
          .array(z.string())
          .optional()
          .describe("Professor names or last names to boost, e.g. ['Valiant', 'Psomas']."),
        avoid_professors: z
          .array(z.string())
          .optional()
          .describe("Professor names or last names to avoid."),
        earliest_start: z
          .string()
          .optional()
          .describe("Earliest desired class start time, e.g. '10:30 AM'."),
        latest_end: z
          .string()
          .optional()
          .describe("Latest desired class end time, e.g. '4:30 PM'."),
        avoid_days: z
          .array(z.string())
          .optional()
          .describe("Days to avoid, e.g. ['F'] for no Friday classes."),
        free_times: z
          .array(z.string())
          .optional()
          .describe("Blocked time windows, e.g. ['MWF 8:30a-10:20a', 'R 2:00p-4:00p']."),
        strict_time_filter: z
          .boolean()
          .optional()
          .describe("If true, drop sections violating time/day/free_time constraints instead of soft-penalizing them. Default false."),
        prefer_back_to_back: z
          .enum(["no_preference", "prefer", "avoid"])
          .optional()
          .describe("Back-to-back class preference. Default 'no_preference'."),
        open_only: z
          .boolean()
          .optional()
          .describe("Only consider sections with open seats. Default true (pass false during pre-registration CRF)."),
        campus: z
          .string()
          .optional()
          .describe("Campus filter ('West Lafayette', 'Indianapolis', or 'all'). Default 'West Lafayette'."),
        max_schedules: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe("Maximum ranked schedules to return (1-5). Default 3."),
        include_rmp: z
          .boolean()
          .optional()
          .describe("Enrich & rank instructors with RateMyProfessors ratings. Default true."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args): Promise<ToolResult> =>
      runWithEntraHandling("Purdue Schedule Planner", async () => {
        const parsedCourses = args.courses
          .map((c) => extractCourseCode(c))
          .filter((c): c is string => Boolean(c));
        if (!parsedCourses.length) {
          return text("No valid Purdue course codes supplied (expected e.g. 'CS 38100').", true);
        }

        let resolvedTermName = args.term ?? "target term";
        const fetchedSections: Array<{ course: string; sections: BannerSection[] }> = [];
        const gradeEntries = await Promise.all(
          parsedCourses.map(async (course) => [course, await fetchBoilerGradesByCourse(course)] as const),
        );
        const gradesByCourse = new Map(gradeEntries);

        for (const course of parsedCourses) {
          const [subj, num] = course.split(" ");
          const res = await fetchBannerCourseSections(subj, num, args.term, 60);
          resolvedTermName = res.term.name;
          fetchedSections.push({ course, sections: res.sections });
        }

        const rmpByInstructor = new Map<string, RmpTeacherSummary>();
        if (args.include_rmp ?? true) {
          const uniqueInstructors = [
            ...new Set(
              fetchedSections.flatMap((entry) =>
                entry.sections
                  .filter((s) => matchesCampus(s, args.campus ?? "West Lafayette"))
                  .flatMap(sectionInstructors),
              ),
            ),
          ].slice(0, 16);

          const rmpResults = await Promise.all(
            uniqueInstructors.map(async (name) => [name, await fetchPurdueRmpProfessor(name, 2)] as const),
          );
          for (const [name, summary] of rmpResults) {
            if (summary) rmpByInstructor.set(name, summary);
          }
        }

        const { schedules, skipped } = buildRankedSchedules(fetchedSections, {
          preferredProfessors: args.preferred_professors,
          avoidProfessors: args.avoid_professors,
          earliestStart: args.earliest_start,
          latestEnd: args.latest_end,
          avoidDays: args.avoid_days,
          freeTimes: args.free_times,
          strictTimeFilter: args.strict_time_filter,
          preferBackToBack: args.prefer_back_to_back,
          openOnly: args.open_only,
          campus: args.campus,
          maxSchedules: args.max_schedules,
          gradesByCourse,
          rmpByInstructor,
        });

        const out = [
          `Purdue Schedule Planner — ${resolvedTermName} · ${campusNowLabel()}`,
          `Requested: ${parsedCourses.join(", ")}`,
        ];

        if (skipped.length) {
          out.push("");
          out.push("Excluded / Unsatisfiable Courses:");
          for (const s of skipped) {
            out.push(`  - ${s.course}: ${s.reason}`);
          }
        }

        if (!schedules.length) {
          out.push("");
          out.push(
            "No conflict-free combination satisfied all active courses/filters. Try open_only: false or relaxing strict_time_filter.",
          );
          return text(out.join("\n"));
        }

        schedules.forEach((sched, idx) => {
          out.push("");
          out.push(`=== Option ${idx + 1} (score ${sched.score}) ===`);
          if (sched.notes.length) {
            out.push(`  Highlights: ${sched.notes.join("; ")}`);
          }
          for (const ch of sched.choices) {
            for (const sec of ch.sections) {
              const crn = sec.courseReferenceNumber ?? "?";
              const seq = sec.sequenceNumber ?? "";
              const kind = sec.scheduleTypeDescription ? ` (${sec.scheduleTypeDescription})` : "";
              const seats =
                typeof sec.seatsAvailable === "number" && typeof sec.maximumEnrollment === "number"
                  ? `${sec.seatsAvailable}/${sec.maximumEnrollment} open`
                  : "seats n/a";
              const meetings = (sec.meetingsFaculty ?? []).map(formatBannerMeeting).filter(Boolean).join("; ") || "TBA";
              const instr = sectionInstructors(sec).join(", ") || "Instructor TBA";
              out.push(`  ${ch.course} ${seq}${kind} · CRN ${crn} · ${seats}`);
              out.push(`    ${meetings} · ${instr}`);
            }
          }
          if (sched.instructorGrades.length) {
            out.push("  BoilerGrades Instructor History:");
            for (const ig of sched.instructorGrades) {
              const gpa = ig.stats.avgGpa !== null ? ig.stats.avgGpa.toFixed(2) : "n/a";
              out.push(
                `    ${ig.course} · ${ig.instructor}: avg GPA ${gpa} (${ig.stats.pctA.toFixed(1)}% A, ${ig.stats.sections} sec)`,
              );
            }
          }
          if (sched.instructorRmp.length) {
            out.push("  RateMyProfessors:");
            for (const ir of sched.instructorRmp) {
              const wta =
                ir.rmp.wouldTakeAgainPercent >= 0
                  ? `, ${Math.round(ir.rmp.wouldTakeAgainPercent)}% retake`
                  : "";
              out.push(
                `    ${ir.course} · ${ir.instructor} (${ir.rmp.name}): ${ir.rmp.avgRating.toFixed(1)}/5 (diff ${ir.rmp.avgDifficulty.toFixed(1)}, ${ir.rmp.numRatings} ratings${wta}) · ${ir.rmp.url}`,
              );
            }
          }
        });

        return text(out.join("\n"));
      }),
  );
}
