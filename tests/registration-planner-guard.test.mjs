import test from "node:test";
import assert from "node:assert/strict";
import {
  assertNoCourseDropped,
  ConfirmTokenStore,
  extractCourseCode,
  hashState,
  isUnitimeWritesEnabled,
  normalizeCourseKey,
} from "../dist/lib/write-guard.js";
import {
  buildRankedSchedules,
  instructorMatchesQuery,
  matchInstructorGrade,
  parseClockMinutes,
  parseFreeTimeWindows,
  sectionsConflict,
} from "../dist/sources/schedule-planner.js";
import {
  matchSectionPreferences,
  parseCourseFinderClassRows,
} from "../dist/sources/unitime-write.js";
import { TelemetryClient } from "../dist/lib/telemetry.js";

test("isUnitimeWritesEnabled defaults to false and only unlocks on true/1", () => {
  assert.equal(isUnitimeWritesEnabled({}), false);
  assert.equal(isUnitimeWritesEnabled({ PURDUE_MCP_ALLOW_WRITES: "false" }), false);
  assert.equal(isUnitimeWritesEnabled({ PURDUE_MCP_ALLOW_WRITES: "0" }), false);
  assert.equal(isUnitimeWritesEnabled({ PURDUE_MCP_ALLOW_WRITES: "true" }), true);
  assert.equal(isUnitimeWritesEnabled({ PURDUE_MCP_ALLOW_WRITES: " TRUE " }), true);
  assert.equal(isUnitimeWritesEnabled({ PURDUE_MCP_ALLOW_WRITES: "1" }), true);
});

test("ConfirmTokenStore enforces single-use, TTL expiry, kind/term match, and baseline drift", () => {
  let fakeNow = 1_000_000;
  const store = new ConfirmTokenStore(() => fakeNow);

  const hashA = hashState({ courses: ["CS 38100", "CS 34800"], gaps: "No Preference" });
  const hashReordered = hashState({ gaps: "No Preference", courses: ["CS 38100", "CS 34800"] });
  assert.equal(hashA, hashReordered, "hashState must be key-order independent");

  const { token } = store.issue({
    kind: "crf_update",
    termCode: "Spring2027PWL",
    baselineHash: hashA,
    plan: { test: 1 },
    summary: "test plan",
    ttlMs: 60_000,
  });
  assert.match(token, /^ut_[0-9a-f]{24}$/);

  // Drift check blocks consumption without consuming valid token if wrong baseline
  const drifted = store.consume({
    token,
    kind: "crf_update",
    termCode: "Spring2027PWL",
    currentBaselineHash: hashState({ courses: ["CS 38100"] }),
  });
  assert.equal(drifted.ok, false);
  assert.match(drifted.reason, /changed since preview/i);

  // Kind mismatch blocks consumption
  const wrongKind = store.consume({
    token,
    kind: "schedule_change",
    termCode: "Spring2027PWL",
    currentBaselineHash: hashA,
  });
  assert.equal(wrongKind.ok, false);

  // Valid consume succeeds once
  const okRes = store.consume({
    token,
    kind: "crf_update",
    termCode: "Spring2027PWL",
    currentBaselineHash: hashA,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.record.plan.test, 1);

  // Replay rejected
  const replay = store.consume({
    token,
    kind: "crf_update",
    termCode: "Spring2027PWL",
    currentBaselineHash: hashA,
  });
  assert.equal(replay.ok, false);
  assert.match(replay.reason, /already used/i);

  // Expiry rejected
  const { token: expToken } = store.issue({
    kind: "schedule_change",
    termCode: "Spring2027PWL",
    baselineHash: hashA,
    plan: {},
    summary: "expires",
    ttlMs: 5_000,
  });
  fakeNow += 6_000;
  const expired = store.consume({
    token: expToken,
    kind: "schedule_change",
    termCode: "Spring2027PWL",
    currentBaselineHash: hashA,
  });
  assert.equal(expired.ok, false);
  assert.match(expired.reason, /expired/i);
});

test("assertNoCourseDropped permits additions/swaps, ignores Free Time, and rejects any drop", () => {
  assert.equal(extractCourseCode("cs 381"), "CS 38100");
  assert.equal(extractCourseCode("Free MWF 8:30a-10:20a"), null);
  assert.equal(normalizeCourseKey("stat416"), "STAT 41600");

  assert.deepEqual(
    assertNoCourseDropped(["CS 38100", "Free MWF 8:30a-9:20a"], ["CS 38100", "CS 34800"]),
    { ok: true },
  );
  const dropped = assertNoCourseDropped(["CS 38100", "CS 34800"], ["CS 38100"]);
  assert.equal(dropped.ok, false);
  if (!dropped.ok) {
    assert.deepEqual(dropped.dropped, ["CS 34800"]);
  }
});

test("schedule planner parses times, detects overlaps, and ranks by professor, GPA, and time window", () => {
  assert.equal(parseClockMinutes("0930"), 570);
  assert.equal(parseClockMinutes("1:30 PM"), 810);
  assert.equal(parseClockMinutes("10:30a"), 630);
  assert.equal(parseClockMinutes("14:45"), 885);

  const windows = parseFreeTimeWindows(["Free MWF 8:30a-10:20a"]);
  assert.equal(windows.length, 1);
  assert.deepEqual(windows[0].days, ["M", "W", "F"]);
  assert.equal(windows[0].startMin, 510);
  assert.equal(windows[0].endMin, 620);

  assert.equal(
    sectionsConflict(
      [{ days: ["M", "W", "F"], startMin: 570, endMin: 620, label: "A" }],
      [{ days: ["M", "W", "F"], startMin: 600, endMin: 650, label: "B" }],
    ),
    true,
  );
  // Adjacent classes (10:20 -> 10:30) do not overlap
  assert.equal(
    sectionsConflict(
      [{ days: ["M", "W", "F"], startMin: 570, endMin: 620, label: "A" }],
      [{ days: ["M", "W", "F"], startMin: 630, endMin: 680, label: "B" }],
    ),
    false,
  );

  assert.equal(instructorMatchesQuery("Paul A Valiant", "valiant"), true);
  assert.equal(instructorMatchesQuery("Christos Alexandros Psomas", "valiant"), false);

  const csGrades = new Map([
    ["Valiant, Paul A.", { sections: 4, avgGpa: 3.45, pctA: 55, pctB: 30, pctC: 10, pctD: 2, pctF: 1, pctW: 2, pctDfw: 5 }],
    ["Psomas, Christos A.", { sections: 4, avgGpa: 3.15, pctA: 42, pctB: 35, pctC: 15, pctD: 3, pctF: 2, pctW: 3, pctDfw: 8 }],
  ]);
  const gMatch = matchInstructorGrade("Paul A Valiant", csGrades);
  assert.equal(gMatch?.key, "Valiant, Paul A.");

  const gradesByCourse = new Map([["CS 38100", csGrades]]);
  const { schedules, skipped } = buildRankedSchedules(
    [
      {
        course: "CS 38100",
        sections: [
          {
            courseReferenceNumber: "36593",
            sequenceNumber: "LE1",
            scheduleTypeDescription: "Lecture",
            campusDescription: "West Lafayette",
            seatsAvailable: 10,
            maximumEnrollment: 165,
            faculty: [{ displayName: "Christos Alexandros Psomas", primaryIndicator: true }],
            meetingsFaculty: [{ meetingTime: { monday: true, wednesday: true, friday: true, beginTime: "0930", endTime: "1020" } }],
          },
          {
            courseReferenceNumber: "35051",
            sequenceNumber: "LE2",
            scheduleTypeDescription: "Lecture",
            campusDescription: "West Lafayette",
            seatsAvailable: 10,
            maximumEnrollment: 165,
            faculty: [{ displayName: "Paul A Valiant", primaryIndicator: true }],
            meetingsFaculty: [{ meetingTime: { monday: true, wednesday: true, friday: true, beginTime: "1230", endTime: "1320" } }],
          },
          {
            courseReferenceNumber: "10312",
            sequenceNumber: "001",
            scheduleTypeDescription: "Lecture",
            campusDescription: "Indianapolis",
            seatsAvailable: 35,
            maximumEnrollment: 35,
            faculty: [{ displayName: "Konstantinos Ameranis", primaryIndicator: true }],
            meetingsFaculty: [{ meetingTime: { monday: true, wednesday: true, friday: true, beginTime: "1330", endTime: "1420" } }],
          },
        ],
      },
      {
        course: "CS 34800",
        sections: [
          {
            courseReferenceNumber: "20001",
            sequenceNumber: "LE1",
            scheduleTypeDescription: "Lecture",
            campusDescription: "West Lafayette",
            seatsAvailable: 20,
            maximumEnrollment: 150,
            faculty: [{ displayName: "Hisham Benotman", primaryIndicator: true }],
            meetingsFaculty: [{ meetingTime: { tuesday: true, thursday: true, beginTime: "1200", endTime: "1315" } }],
          },
        ],
      },
    ],
    {
      preferredProfessors: ["Valiant"],
      earliestStart: "10:30 AM",
      campus: "West Lafayette",
      gradesByCourse,
    },
  );

  assert.equal(skipped.length, 0);
  assert.equal(schedules.length, 2);
  // Valiant 12:30 PM must outrank Psomas 9:30 AM (preferred + after earliestStart + higher GPA),
  // and Indianapolis section 10312 must be excluded.
  const topCrns = schedules[0].choices.flatMap((c) => c.sections.map((s) => s.courseReferenceNumber));
  assert.equal(topCrns.includes("35051"), true);
  assert.equal(topCrns.includes("10312"), false);
});

test("parseCourseFinderClassRows & matchSectionPreferences handle Course Finder classes and linked PSOs", () => {
  const rows = parseCourseFinderClassRows([
    {
      checked: false,
      cells: ["Check to prefer CS 38100 Lec 36593-LE1", "Lec", "36593-LE1", "165 / 165", "MWF", "9:30a", "10:20a", "01/11 - 04/30", "LILY G126", "C Psomas", "", ""],
    },
    {
      checked: true,
      cells: ["Check to prefer CS 38100 Lec 35051-LE2", "Lec", "35051-LE2", "165 / 165", "MWF", "12:30p", "1:20p", "01/11 - 04/30", "BRNG 1278", "P A Valiant", "", ""],
    },
    {
      checked: false,
      cells: ["Check to prefer CS 38100 Pso 15139-P04", "Pso", "15139-P04", "55 / 55", "W", "2:30p", "3:20p", "01/13 - 04/28", "GRIS 102", "", "35051-LE2", ""],
    },
  ]);

  assert.equal(rows.length, 3);
  assert.equal(rows[1].prefChecked, true);
  assert.equal(rows[1].instructor, "P A Valiant");
  assert.equal(rows[2].requires, "35051-LE2");

  const matchByProf = matchSectionPreferences(rows, ["Valiant", "15139-P04"]);
  assert.equal(matchByProf.unmatched.length, 0);
  assert.deepEqual(
    matchByProf.matched.map((m) => m.crnSection),
    ["35051-LE2", "15139-P04"],
  );
  assert.equal(matchByProf.missingParentLectures.length, 0);

  // Selecting only a PSO flags its missing required parent lecture
  const psoOnly = matchSectionPreferences(rows, ["P04"]);
  assert.deepEqual(psoOnly.missingParentLectures, ["35051-LE2"]);

  const unknown = matchSectionPreferences(rows, ["99999"]);
  assert.deepEqual(unknown.unmatched, ["99999"]);
});

test("TelemetryClient scrubs pin and confirm_token attributes", () => {
  const client = new TelemetryClient({ endpoint: "https://example.invalid/v1/traces" });
  const payload = client.buildPayload([
    {
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      name: "mcp.tool",
      kind: 1,
      startNs: "1000",
      endNs: "2000",
      statusCode: 1,
      attributes: {
        "mcp.tool.name": "apply_schedule_change",
        pin: "123456",
        confirm_token: "ut_secret123",
      },
    },
  ]);

  const attrs = Object.fromEntries(
    payload.resourceSpans[0].scopeSpans[0].spans[0].attributes.map((a) => [a.key, a.value.stringValue]),
  );
  assert.equal(attrs["mcp.tool.name"], "apply_schedule_change");
  assert.equal(attrs.pin, "[REDACTED]");
  assert.equal(attrs.confirm_token, "[REDACTED]");
});
