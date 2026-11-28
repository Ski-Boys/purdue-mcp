import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BUILDINGS } from "../dist/data/buildings.js";
import {
  HttpRequestError,
  SERVER_VERSION,
  isLoopbackHost,
  parseRequestUrl,
} from "../dist/http.js";
import {
  eventEpoch,
  isUpcomingEvent,
  parseNuxtRosterPlayers,
} from "../dist/sources/athletics.js";
import {
  assessFeedFreshness,
  formatBlockedMessage,
  formatExponentRss,
} from "../dist/sources/community.js";
import { resolveDiningDate, validateCoordPair } from "../dist/sources/dining.js";
import {
  daysUntil,
  dedupeUpcomingExamRows,
  normalizeExamCourseCode,
  normalizeExamCourseNumber,
  parseTermYear,
  toISO,
} from "../dist/sources/exams.js";
import { matchesLibraryQuery } from "../dist/sources/libraries.js";
import { normalizeRecwellStamp, resolveCampusOffset } from "../dist/sources/recreation.js";
import {
  extractMyRideToken,
  formatGtfsDepartureLine,
  resolveTransitDate,
} from "../dist/sources/transit.js";

test("recreation: resolves dynamic EST (-05:00) and EDT (-04:00) offsets", () => {
  assert.equal(resolveCampusOffset("2026-01-15T12:00:00"), "-05:00");
  assert.equal(resolveCampusOffset("2026-07-15T12:00:00"), "-04:00");
  assert.equal(resolveCampusOffset("2026-11-25T18:18:00"), "-05:00");

  assert.equal(normalizeRecwellStamp("2026-01-15T12:00:00"), "2026-01-15T12:00:00-05:00");
  assert.equal(normalizeRecwellStamp("2026-07-15T12:00:00"), "2026-07-15T12:00:00-04:00");
  assert.equal(normalizeRecwellStamp("2026-07-15T12:00:00Z"), "2026-07-15T12:00:00Z");
  assert.equal(normalizeRecwellStamp(null), null);
});

test("exams: zero-pads short course numbers and codes", () => {
  assert.equal(normalizeExamCourseNumber("180"), "18000");
  assert.equal(normalizeExamCourseNumber("261"), "26100");
  assert.equal(normalizeExamCourseNumber("26100"), "26100");
  assert.equal(normalizeExamCourseNumber("18000blk"), "18000BLK");
  assert.equal(normalizeExamCourseCode("cs 180"), "CS 18000");
  assert.equal(normalizeExamCourseCode("ma261"), "MA 26100");
});

test("exams: uses parsed term year and campus calendar days", () => {
  assert.equal(parseTermYear(["UniTime 4.9.41", "Fall 2026 Evening Exam Schedule"]), 2026);
  assert.equal(parseTermYear(["Spring 2027 Final Exam Schedule"]), 2027);
  assert.equal(toISO("11/18", 2026), "2026-11-18");
  assert.equal(toISO("01/15", "2026-12-20"), "2027-01-15");
  assert.equal(daysUntil("2026-11-28", "2026-11-27"), 1);
  assert.equal(daysUntil("2026-11-27", "2026-11-27"), 0);
});

test("exams: upcoming_exams dedupe preserves distinct exam times on the same date", () => {
  const baseExam = {
    subject: "CS",
    course: "18000",
    section: "",
    enrolled: 300,
    day: "Wed",
    date: "11/18",
    rooms: ["ELLT 116"],
  };
  const deduped = dedupeUpcomingExamRows([
    {
      exam: { ...baseExam, start: "08:00p", end: "09:00p" },
      kind: "evening",
      iso: "2026-11-18",
      line: "CS 18000 — Wed 2026-11-18 08:00p-09:00p (in 1d) · ELLT 116  [evening]",
    },
    {
      exam: { ...baseExam, start: "06:30p", end: "07:30p" },
      kind: "evening",
      iso: "2026-11-18",
      line: "CS 18000 — Wed 2026-11-18 06:30p-07:30p (in 1d) · ELLT 116  [evening]",
    },
    {
      exam: { ...baseExam, start: "06:30p", end: "07:30p" },
      kind: "evening",
      iso: "2026-11-18",
      line: "CS 18000 — Wed 2026-11-18 06:30p-07:30p (in 1d) · WTHR 200  [evening]",
    },
  ]);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].exam.start, "06:30p");
  assert.equal(deduped[1].exam.start, "08:00p");
});

test("transit: validates calendar dates and preserves (in N min) at midnight (after === 0)", () => {
  assert.equal(resolveTransitDate("2026-13-45"), null);
  assert.equal(resolveTransitDate("2026-02-29"), null);
  assert.equal(resolveTransitDate("2026-11-27"), "2026-11-27");

  const midnightLine = formatGtfsDepartureLine({
    departureTime: "00:15:00",
    route: "4B",
    headsign: "Purdue West",
    secs: 900,
    afterSeconds: 0,
    showMinutes: true,
  });
  assert.match(midnightLine, /\(in 15 min\)$/);

  const futureDateLine = formatGtfsDepartureLine({
    departureTime: "08:30:00",
    route: "4B",
    headsign: "Purdue West",
    secs: 8 * 3600 + 30 * 60,
    afterSeconds: 0,
    showMinutes: false,
  });
  assert.doesNotMatch(futureDateLine, /\(in \d+ min\)/);
});

test("transit: extracts and decodes MyRide base64 RequestVerificationToken", () => {
  const expected = "cookiePart123:formPart456";
  const b64 = Buffer.from(expected, "utf8").toString("base64");
  const homeHtml = `<script>var home = new Home.HomeViewModel("/", "AIzaKey", decoderFn, "${b64}", el);</script>`;
  assert.equal(extractMyRideToken(homeHtml), expected);

  const atobHtml = `<script>const RequestVerificationToken = atob("${b64}");</script>`;
  assert.equal(extractMyRideToken(atobHtml), expected);

  assert.equal(extractMyRideToken("<html><body>no token</body></html>"), null);
});

test("buildings: BHEE is Electrical Engineering Building and distinct from BRNG", () => {
  assert.equal(BUILDINGS.BHEE.name, "Electrical Engineering Building");
  assert.ok(Math.abs(BUILDINGS.BHEE.lat - 40.4285) < 0.001);
  assert.ok(Math.abs(BUILDINGS.BHEE.lon - -86.912) < 0.001);
  assert.equal(BUILDINGS.BRNG.name, "Beering Hall of Lib Arts & Ed");
  assert.notEqual(BUILDINGS.BHEE.lat, BUILDINGS.BRNG.lat);
});

test("community: detects stale Exponent RSS (>30 days) and formats 429/404 blocks", () => {
  const now = Date.parse("2026-11-27T12:00:00Z");
  const staleCheck = assessFeedFreshness(["Sun, 19 May 2024 12:00:00 GMT"], 30, now);
  assert.equal(staleCheck.stale, true);
  assert.ok((staleCheck.ageDays ?? 0) > 900);

  const staleXml = `
    <rss><channel>
      <item>
        <title>Old May 2024 Story</title>
        <pubDate>Sun, 19 May 2024 12:00:00 GMT</pubDate>
        <link>https://www.purdueexponent.org/news/old</link>
        <description>Archived headline</description>
      </item>
    </channel></rss>`;
  const staleOut = formatExponentRss(staleXml, "news", 10, now);
  assert.match(staleOut, /STATUS NOTE:.*stale/i);

  const freshXml = `
    <rss><channel>
      <item>
        <title>Current Story</title>
        <pubDate>Wed, 25 Nov 2026 12:00:00 GMT</pubDate>
        <link>https://www.purdueexponent.org/news/now</link>
      </item>
    </channel></rss>`;
  const freshOut = formatExponentRss(freshXml, "news", 10, now);
  assert.doesNotMatch(freshOut, /STATUS NOTE:/);

  assert.match(formatBlockedMessage("r/Purdue (hot)", 429, "https://reddit.com/r/Purdue"), /429/);
  assert.match(formatBlockedMessage("r/Purdue (hot)", 404, "https://reddit.com/r/Purdue"), /404/);
});

test("dining: validates calendar dates and rejects partial lat/lon", () => {
  assert.equal(resolveDiningDate("2026-02-30"), null);
  assert.equal(resolveDiningDate("2026-11-27"), "2026-11-27");

  assert.deepEqual(validateCoordPair(40.42, undefined), {
    ok: false,
    error: "Provide both lat and lon together, or omit both and pass a building name/code in place.",
  });
  assert.deepEqual(validateCoordPair(undefined, -86.91), {
    ok: false,
    error: "Provide both lat and lon together, or omit both and pass a building name/code in place.",
  });
  assert.deepEqual(validateCoordPair(40.42, -86.91), { ok: true, hasCoords: true });
  assert.deepEqual(validateCoordPair(undefined, undefined), { ok: true, hasCoords: false });
});

test("athletics: preserves TBA games on upcoming_only, sorts by epoch, and parses Nuxt roster", () => {
  const now = Date.parse("2026-11-27T12:00:00Z");
  assert.equal(
    isUpcomingEvent({ datetime: "2027-01-30T19:28:00Z", tba: "time_tba", result: null }, now),
    true,
  );
  assert.equal(
    isUpcomingEvent({ datetime: "", tba: "date_tba", result: null }, now),
    true,
  );
  assert.equal(
    isUpcomingEvent(
      { datetime: "2027-01-30T19:28:00Z", tba: "time_tba", result: { team_score: 80, opponent_score: 70 } },
      now,
    ),
    false,
  );

  // Offset-aware epoch sorting puts 2026-11-28T00:00:00Z before 2026-11-27T20:00:00-05:00 (= 2026-11-28T01:00:00Z)
  const a = { datetime: "2026-11-27T20:00:00-05:00" };
  const b = { datetime: "2026-11-28T00:00:00Z" };
  assert.ok(eventEpoch(b) < eventEpoch(a));

  const mockNuxt = JSON.stringify([
    {
      player_id: 1,
      roster_id: 2,
      player: 3,
      jersey_number_label: 4,
      player_position: 5,
      class_level: 6,
      height_feet: 7,
      height_inches: 8,
      weight: 9,
    },
    101,
    572,
    { full_name: 10, hometown: 11, major: 12 },
    "3",
    { abbreviation: 13 },
    { name: 14 },
    6,
    5,
    205,
    "Braden Smith",
    "Westfield, Ind.",
    "Management",
    "G",
    "Senior",
  ]);
  const players = parseNuxtRosterPlayers(`<script id="__NUXT_DATA__">${mockNuxt}</script>`);
  assert.equal(players.length, 1);
  assert.equal(players[0].fullName, "Braden Smith");
  assert.equal(players[0].jersey, "3");
  assert.equal(players[0].position, "G");
  assert.equal(players[0].height, "6'5\"");
});

test("libraries: matches common campus acronyms", () => {
  assert.equal(matchesLibraryQuery("Humanities, Social Sciences and Education Library", "HSSE"), true);
  assert.equal(matchesLibraryQuery("Wilmeth Active Learning Center", "WALC"), true);
  assert.equal(matchesLibraryQuery("Hicks Undergraduate Library", "HIKS"), true);
  assert.equal(matchesLibraryQuery("Mathematical Sciences Library", "MATH"), true);
  assert.equal(matchesLibraryQuery("Veterinary Medical Library", "VETM"), true);
  assert.equal(matchesLibraryQuery("Mathematical Sciences Library", "HSSE"), false);
});

test("http: reads package.json version, validates Host header, and detects loopback", () => {
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.equal(SERVER_VERSION, pkg.version);
  assert.notEqual(SERVER_VERSION, "0.3.0");

  assert.throws(
    () => parseRequestUrl("/mcp", "bad host header"),
    (err) => err instanceof HttpRequestError && err.status === 400 && err.code === -32700,
  );
  assert.equal(parseRequestUrl("/health", "localhost:8971").pathname, "/health");
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
});
