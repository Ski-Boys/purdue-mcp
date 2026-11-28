import test from "node:test";
import assert from "node:assert/strict";
import { pathMatches, toStoredCookies } from "../dist/lib/entra-auth.js";
import {
  normalizeUnitimeTerm,
  parseAdvisorRecommendationsLines,
  parseCourseRequestsData,
  parseUnitimeScheduleRows,
  parseUnitimeSessions,
} from "../dist/sources/unitime.js";
import {
  extractStudentIdFromHtml,
  formatStudentProfile,
} from "../dist/sources/student-profile.js";

test("unitime: parseUnitimeSessions computes PWL/PIN codes and normalizes Banner & human terms", () => {
  const sessions = parseUnitimeSessions([
    { year: "2027", term: "Spring", campus: "West Lafayette", mode: "Course Requests" },
    { year: "2027", term: "Spring", campus: "Indianapolis", mode: "Scheduling Assistant" },
    { year: "2026", term: "Winter", campus: "West Lafayette", mode: "Scheduling Assistant" },
    { year: "2026", term: "Fall", campus: "West Lafayette", mode: "Scheduling Assistant" },
  ]);

  assert.equal(sessions.length, 4);
  assert.equal(sessions[0].code, "Spring2027PWL");
  assert.equal(sessions[1].code, "Spring2027PIN");
  assert.equal(sessions[2].code, "Winter2026PWL");
  assert.equal(sessions[3].code, "Fall2026PWL");

  assert.equal(normalizeUnitimeTerm("202720"), "Spring2027PWL");
  assert.equal(normalizeUnitimeTerm("202710"), "Fall2026PWL");
  assert.equal(normalizeUnitimeTerm("202713"), "Winter2026PWL");
  assert.equal(normalizeUnitimeTerm("202630"), "Summer2026PWL");
  assert.equal(normalizeUnitimeTerm("Spring 2027"), "Spring2027PWL");
  assert.equal(normalizeUnitimeTerm("Spring 2027 Indianapolis"), "Spring2027PIN");
  assert.equal(normalizeUnitimeTerm("spring2027pwl"), "Spring2027PWL");

  assert.equal(normalizeUnitimeTerm(undefined, sessions, "requests"), "Spring2027PWL");
  assert.equal(normalizeUnitimeTerm(undefined, sessions, "sectioning"), "Winter2026PWL");
});

test("unitime: parseCourseRequestsData filters placeholders and extracts priorities/alternatives/substitutes", () => {
  const parsed = parseCourseRequestsData({
    session: "Spring 2027 (PWL)",
    totalCredits: "18",
    entries: [
      { slotLabel: "1. Priority", value: "CS 38100", waitlist: true },
      { slotLabel: "1. Alternative", value: "Alternative to CS 38100" },
      { slotLabel: "2. Priority", value: "MA 41600", waitlist: false },
      { slotLabel: "1. Alternative", value: "STAT 41600" },
      { slotLabel: "7. Priority", value: "" },
      { slotLabel: "8. Priority", value: "Course with the lowest priority." },
      { slotLabel: "1. Substitute", value: "CS 47100" },
      { slotLabel: "2. Substitute", value: "Substitute request if course(s) above not available." },
    ],
  });

  assert.equal(parsed.session, "Spring 2027 (PWL)");
  assert.equal(parsed.totalCredits, "18");
  assert.equal(parsed.priorities.length, 2);
  assert.deepEqual(parsed.priorities[0], {
    slot: "1. Priority",
    primary: "CS 38100",
    alternatives: [],
    waitlist: true,
  });
  assert.deepEqual(parsed.priorities[1], {
    slot: "2. Priority",
    primary: "MA 41600",
    alternatives: ["STAT 41600"],
    waitlist: false,
  });
  assert.deepEqual(parsed.substitutes, ["CS 47100"]);
});

test("unitime: parseAdvisorRecommendationsLines redacts PIN by default and reveals when requested", () => {
  const lines = [
    "Advisor Course Recommendations",
    "Priority\tCourse\tTitle\tCredit\tNotes",
    "1. Priority\tCS 38100\tIntro Analysis Algor\t3",
    "CS MAIN requirement",
    "2. Priority\tMA 41600\tProbability\t3",
    "STAT 41600\tProbability",
    "Total Priority Credit Hours\t\t18",
    "Things to know next:",
    "1. Submit your Course Request Form no later than 5:00 pm ET Nov. 20.",
    "PIN: 999888",
    "ApplyClose",
  ];

  const redacted = parseAdvisorRecommendationsLines(lines, false, "Spring 2027 (PWL)");
  assert.equal(redacted.pin, undefined);
  assert.equal(redacted.pinRedacted, true);
  assert.equal(redacted.totalCredits, "18");
  assert.equal(redacted.items.length, 2);
  assert.equal(redacted.items[0].notes, "CS MAIN requirement");
  assert.deepEqual(redacted.items[1].alternatives, ["STAT 41600 — Probability"]);

  const revealed = parseAdvisorRecommendationsLines(lines, true, "Spring 2027 (PWL)");
  assert.equal(revealed.pin, "999888");
  assert.equal(revealed.pinRedacted, false);
});

test("unitime: parseUnitimeScheduleRows parses Scheduling Assistant regular & Arrange Hours cells", () => {
  const parsed = parseUnitimeScheduleRows(
    [
      [
        "",
        "CS",
        "39699",
        "Expr",
        "11505-PPI",
        "∞",
        "Arrange Hours",
        "08/24 - 12/12",
        "TBA",
        "J. Instructor",
        "Permission of instructor",
        "",
        "0",
        "S",
      ],
    ],
    "Fall 2026 (PWL)",
    ["All approval requests have been approved and applied."],
  );

  assert.equal(parsed.classes.length, 1);
  assert.equal(parsed.classes[0].subject, "CS");
  assert.equal(parsed.classes[0].course, "39699");
  assert.equal(parsed.classes[0].crnSection, "11505-PPI");
  assert.equal(parsed.classes[0].dates, "08/24 - 12/12");
  assert.equal(parsed.classes[0].instructor, "J. Instructor");
  assert.equal(parsed.classes[0].gradeMode, "S");
  assert.deepEqual(parsed.approvalsNote, ["All approval requests have been approved and applied."]);
});

test("student-profile: extractStudentIdFromHtml, formatStudentProfile objects/PUID redaction, and pathMatches isolation", () => {
  assert.equal(extractStudentIdFromHtml('<script>var studentId = "037400930";</script>'), "037400930");
  assert.equal(extractStudentIdFromHtml("<div>No id here</div>"), null);

  const formatted = formatStudentProfile({
    academicStanding: { termDescription: "Summer 2026", description: "Good Standing" },
    standingAsOf: { standingDescription: "Continued Good Standing", fullDescription: "Continued Good Standing, as of Spring 2026" },
    overallGpa: "3.50",
    overallHours: "90",
    gpas: [{ levelDesc: "Undergraduate", typeDesc: "Institution", gpa: "3.50", hours: 72 }],
    holdCount: 0,
    enrollmentStatus: {},
    regStudentStatus: { description: "Active" },
    timeTickets: [{ startDate: "12/07/2026", endDate: "12/07/2026", startTime: "1245", endTime: "2359" }],
    registeredHours: 0,
    minHours: "-1",
    maxHours: "-1",
    htmlSummary: { classification: "Senior", college: "College of Science" },
  });
  assert.match(formatted, /Academic Standing: Good Standing \(Summer 2026\) · Continued Good Standing, as of Spring 2026/);
  assert.match(formatted, /Overall GPA: 3.50 · Overall Earned Hours: 90/);
  assert.match(formatted, /Undergraduate \(Institution\): GPA 3\.50 · 72 hrs/);
  assert.match(formatted, /Registration Status: Active/);
  assert.match(formatted, /12\/07\/2026 12:45 PM → 12\/07\/2026 11:59 PM/);
  assert.equal(/\bMin: -1\b/.test(formatted), false);
  assert.match(formatted, /Holds: 0/);
  assert.equal(/\b\d{9}\b/.test(formatted), false);

  assert.equal(pathMatches("/StudentSelfService", "/StudentSelfService"), true);
  assert.equal(pathMatches("/", "/StudentSelfService"), true);
  assert.equal(pathMatches("/StudentRegistrationSsb", "/StudentSelfService"), false);

  const isolated = toStoredCookies(
    [
      { name: "JSESSIONID", value: "reg", domain: "apps.mypurdue.purdue.edu", path: "/StudentRegistrationSsb" },
      { name: "JSESSIONID", value: "self", domain: "apps.mypurdue.purdue.edu", path: "/StudentSelfService" },
      { name: "BIGIP", value: "pool", domain: "apps.mypurdue.purdue.edu", path: "/" },
    ],
    ["apps.mypurdue.purdue.edu"],
    "/StudentSelfService",
  );
  assert.deepEqual(
    isolated.map((c) => `${c.name}=${c.value}`),
    ["JSESSIONID=self", "BIGIP=pool"],
  );
});
