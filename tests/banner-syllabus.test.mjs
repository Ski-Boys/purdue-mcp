import assert from "node:assert/strict";
import test from "node:test";
import { EntraAuthRequiredError } from "../dist/lib/entra-auth.js";
import {
  cleanBannerHtml,
  formatBannerSchedule,
  formatBannerSearchResults,
  formatEntraAuthError,
  formatRegistrationStatus,
  formatSectionDetails,
  mergeProfileIntoRegistrationStatus,
  padCourseNumber,
  parseBannerSchedule,
  parseBannerTerms,
  parseEnrollmentInfoHtml,
  parseRegistrationStatus,
  resolveBannerTerm,
  runWithEntraHandling,
} from "../dist/sources/banner.js";
import {
  filterSyllabusMatches,
  formatSyllabus,
  parseSyllabusDetail,
  parseSyllabusSearch,
} from "../dist/sources/syllabus.js";

test("parseBannerTerms parses Banner 9 getTerms JSON and flags View Only", () => {
  const terms = parseBannerTerms([
    { code: "202720", description: "Spring 2027" },
    { code: "202710", description: "Fall 2026 (View Only)" },
    { code: "999999", description: "The End of Time" },
    { code: "bad", description: "Invalid" },
  ]);
  assert.deepEqual(terms, [
    { code: "202720", name: "Spring 2027", viewOnly: false },
    { code: "202710", name: "Fall 2026 (View Only)", viewOnly: true },
  ]);
});

test("resolveBannerTerm fixes PR #1 view-only jump and EndDate ISO timestamp boundary", () => {
  const bannerTerms = parseBannerTerms([
    { code: "202720", description: "Spring 2027" },
    { code: "202710", description: "Fall 2026 (View Only)" },
    { code: "202630", description: "Summer 2026 (View Only)" },
  ]);
  const purdueIoTerms = [
    {
      Code: "202720",
      Name: "Spring 2027",
      StartDate: "2027-01-11T00:00:00Z",
      EndDate: "2027-05-08T00:00:00Z",
    },
    {
      Code: "202710",
      Name: "Fall 2026",
      StartDate: "2026-08-24T00:00:00Z",
      EndDate: "2026-12-12T00:00:00Z",
    },
    {
      Code: "202630",
      Name: "Summer 2026",
      StartDate: "2026-05-18T00:00:00Z",
      EndDate: "2026-08-08T00:00:00Z",
    },
  ];

  // Active term marked View Only must still be picked over future Spring 2027.
  assert.equal(
    resolveBannerTerm(bannerTerms, purdueIoTerms, undefined, "2026-11-27")?.code,
    "202710",
  );
  // Exact EndDate ("2026-12-12" vs "2026-12-12T00:00:00Z") must still match Fall 2026!
  assert.equal(
    resolveBannerTerm(bannerTerms, purdueIoTerms, undefined, "2026-12-12")?.code,
    "202710",
  );
  // Winter break between Fall 2026 and Spring 2027 picks upcoming Spring 2027.
  assert.equal(
    resolveBannerTerm(bannerTerms, purdueIoTerms, undefined, "2026-12-20")?.code,
    "202720",
  );
  // Explicit term lookup strips "(View Only)" cleanly.
  assert.equal(resolveBannerTerm(bannerTerms, purdueIoTerms, "Fall 2026")?.code, "202710");
  assert.equal(resolveBannerTerm(bannerTerms, purdueIoTerms, "202720")?.code, "202720");
});

test("formatBannerSearchResults formats Banner 9 sections, waitlists, meetings, and open_only", () => {
  const sections = [
    {
      courseReferenceNumber: "13610",
      subject: "CS",
      courseNumber: "18000",
      sequenceNumber: "001",
      scheduleTypeDescription: "Lecture",
      maximumEnrollment: 250,
      enrollment: 250,
      seatsAvailable: 0,
      waitCapacity: 30,
      waitCount: 12,
      waitAvailable: 18,
      faculty: [{ displayName: "Dunsmore, Hubert E.", primaryIndicator: true }],
      meetingsFaculty: [
        {
          meetingTime: {
            beginTime: "0930",
            endTime: "1020",
            monday: true,
            wednesday: true,
            friday: true,
            building: "WALC",
            room: "1055",
            meetingTypeDescription: "Lecture",
          },
        },
      ],
    },
    {
      courseReferenceNumber: "13611",
      subject: "CS",
      courseNumber: "18000",
      sequenceNumber: "002",
      scheduleTypeDescription: "Lecture",
      maximumEnrollment: 200,
      enrollment: 190,
      seatsAvailable: 10,
      waitCapacity: 0,
      waitCount: 0,
      faculty: [{ displayName: "Turkstra, Jeffrey A.", primaryIndicator: true }],
      meetingsFaculty: [
        {
          meetingTime: {
            beginTime: "1330",
            endTime: "1420",
            tuesday: true,
            thursday: true,
            building: "LWSN",
            room: "B155",
            meetingTypeDescription: "Lecture",
          },
        },
      ],
    },
  ];

  const allOut = formatBannerSearchResults({
    subject: "cs",
    number: "180",
    termName: "Fall 2026 (View Only)",
    sections,
    timestampLabel: "Fri Nov 27, 9:00 PM",
  });
  assert.match(allOut, /CS 18000 — Fall 2026 \(View Only\)/);
  assert.match(allOut, /2 shown of 2 section\(s\) · 10 seats open/);
  assert.match(allOut, /CRN 13610[\s\S]*0 of 250 seats open \(250 enrolled\) · waitlist 12\/30/);
  assert.match(allOut, /MWF · 9:30 AM–10:20 AM · WALC 1055/);
  assert.match(allOut, /Instructor: Dunsmore, Hubert E\./);

  const openOut = formatBannerSearchResults({
    subject: "CS",
    number: "18000",
    termName: "Fall 2026",
    sections,
    openOnly: true,
    timestampLabel: "Fri Nov 27, 9:00 PM",
  });
  assert.doesNotMatch(openOut, /CRN 13610/);
  assert.match(openOut, /CRN 13611/);
});

test("cleanBannerHtml, parseEnrollmentInfoHtml, and formatSectionDetails strip HTML safely", () => {
  const prereq = cleanBannerHtml(
    '<script>alert(1)</script><p><span class="status-bold">Prerequisites:</span>&nbsp;CS 18000 (Minimum Grade of C) &amp; MA 16100</p>',
  );
  assert.equal(prereq, "Prerequisites: CS 18000 (Minimum Grade of C) & MA 16100");

  const restrict = cleanBannerHtml(
    "<div>Must be enrolled in one of the following Majors:<br/>&nbsp;&nbsp;Computer Science</div>",
  );
  assert.match(restrict, /Must be enrolled in one of the following Majors:/);
  assert.match(restrict, /Computer Science/);

  const enroll = parseEnrollmentInfoHtml(
    "<span>Enrollment Maximum:</span> 120 <span>Enrollment Actual:</span> 115 <span>Enrollment Seats Available:</span> 5 " +
      "<span>Waitlist Capacity:</span> 20 <span>Waitlist Actual:</span> 4 <span>Waitlist Seats Available:</span> 16",
  );
  assert.deepEqual(enroll, {
    seats: { capacity: 120, actual: 115, remaining: 5 },
    waitlist: { capacity: 20, actual: 4, remaining: 16 },
  });

  const detail = formatSectionDetails({
    crn: "13610",
    termName: "Fall 2026",
    enrollmentFallback: enroll,
    prerequisites: prereq,
    restrictions: restrict,
    description: "Problem Solving and Object-Oriented Programming.",
    timestampLabel: "Fri Nov 27, 9:00 PM",
  });
  assert.match(detail, /Seats: 5 open — 115 enrolled of 120/);
  assert.match(detail, /Waitlist: 16 open — 4 of 20/);
  assert.match(detail, /Restrictions:/);
  assert.match(detail, /Prerequisites:/);
  assert.match(detail, /Description:/);
});

test("parseBannerSchedule & parseRegistrationStatus handle enrolled schedule, holds, and tickets", () => {
  const enrolled = parseBannerSchedule({
    data: {
      registrations: [
        {
          courseDisplay: "CS 18000",
          courseReferenceNumber: "13610",
          subject: "CS",
          courseNumber: "18000",
          sequenceNumber: "001",
          courseTitle: "Problem Solving And Object-Oriented Programming",
          creditHour: 4,
          courseRegistrationStatusDescription: "Registered",
          scheduleDescription: "Lecture",
          instructorNames: ["Dunsmore, Hubert E."],
          meetingTimes: [
            { beginTime: "0930", endTime: "1020", monday: true, wednesday: true, friday: true, building: "WALC", room: "1055" },
          ],
        },
        {
          courseReferenceNumber: "99999",
          subject: "MA",
          courseNumber: "16100",
          courseRegistrationStatusDescription: "Web Dropped",
        },
      ],
    },
  });
  assert.equal(enrolled.length, 1);
  assert.equal(enrolled[0].crn, "13610");
  assert.deepEqual(enrolled[0].instructors, ["Dunsmore, Hubert E."]);

  const schedText = formatBannerSchedule({
    termName: "Fall 2026",
    termCode: "202710",
    sections: enrolled,
    timestampLabel: "Fri Nov 27, 9:00 PM",
  });
  assert.match(schedText, /1 enrolled section\(s\) · 4 credit hour\(s\)/);
  assert.match(schedText, /CS 18000 001 — Problem Solving/);
  assert.doesNotMatch(schedText, /99999/);

  const status = parseRegistrationStatus({
    data: {
      totalCredit: 15,
      minHours: 0,
      maxHours: 18,
      registrations: [{ crn: "13610" }],
    },
    studentStatus: {
      registrationPermitted: false,
      pinRequired: true,
      studentLevel: "Undergraduate",
      holds: [{ description: "Advisor Hold", reason: "Meet advisor", originator: "CS" }],
      timeTickets: [{ startDate: "2026-11-02", beginTime: "08:00 AM", endDate: "2026-12-01", endTime: "05:00 PM" }],
      failureReasons: ["You have holds which prevent registration."],
    },
  });
  const statusText = formatRegistrationStatus({
    termName: "Spring 2027",
    termCode: "202720",
    status,
    timestampLabel: "Fri Nov 27, 9:00 PM",
  });
  assert.match(statusText, /Eligible to Register: No/);
  assert.match(statusText, /Registration PIN Required: Yes/);
  assert.match(statusText, /Holds \(1\):/);
  assert.match(statusText, /Advisor Hold/);
  assert.match(statusText, /Time Tickets \/ Events:/);

  const ignoredEvents = parseRegistrationStatus({
    events: [{ title: "Information Systems" }, { title: "Planet Earth" }],
  });
  assert.equal(ignoredEvents.timeTickets.length, 0);

  const ssbTickets = parseRegistrationStatus({
    timeTickets: [
      {
        startDateDescription: "12/07/2026",
        endDateDescription: "12/07/2026",
        startTime: "1245",
        endTime: "2359",
      },
    ],
  });
  const ssbText = formatRegistrationStatus({
    termName: "Spring 2027",
    termCode: "202720",
    status: ssbTickets,
    timestampLabel: "Mon, Dec 7, 8:00 AM",
  });
  assert.match(ssbText, /12\/07\/2026 12:45 PM → 12\/07\/2026 11:59 PM/);

  const mergedStatus = parseRegistrationStatus(
    mergeProfileIntoRegistrationStatus(
      { data: { registrations: [{ crn: "35051" }] } },
      {
        regStudentStatus: { allowsRegistration: true, description: "Active" },
        holdCount: 1,
        registeredHours: 12,
        minHours: "-1",
        maxHours: "-1",
        timeTickets: [
          {
            startDateDescription: "12/07/2026",
            endDateDescription: "12/07/2026",
            startTime: "1245",
            endTime: "2359",
          },
        ],
      },
    ),
  );
  assert.equal(mergedStatus.registrationPermitted, true);
  assert.equal(mergedStatus.totalCredit, 12);
  assert.equal(mergedStatus.minHours, null);
  assert.equal(mergedStatus.maxHours, null);
  assert.equal(mergedStatus.registeredCount, 1);
  assert.equal(mergedStatus.holds.length, 1);
  assert.match(mergedStatus.holds[0].description, /1 active hold/);
  assert.equal(mergedStatus.timeTickets[0].beginTime, "12:45 PM");
  assert.equal(mergedStatus.timeTickets[0].endTime, "11:59 PM");
});

test("Simple Syllabus JSON & HTML parsing and formatting", () => {
  const results = parseSyllabusSearch({
    items: [
      {
        code: "abc123",
        title: "CS (WL) 18000 001",
        sub_title: "Problem Solving And Object-Oriented Programming",
        term_name: "WL Fall 2026",
        editors: [{ name: "Dunsmore, Hubert E." }],
      },
      {
        code: "xyz999",
        title: "MA (WL) 16100 001",
        sub_title: "Plane Analytic Geometry And Calculus I",
        term_name: "WL Fall 2026",
        editors: [{ name: "Chen, Alex" }],
      },
    ],
  });
  const filtered = filterSyllabusMatches(results, {
    subject: "cs",
    number: "180",
    term: "Fall 2026",
    instructor: "dunsmore",
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].url, "https://purdue.simplesyllabus.com/en-US/doc/abc123");

  const htmlDetail = parseSyllabusDetail(
    `<html><body>
      <h1>CS 18000 — Problem Solving</h1>
      <h2>Course Description</h2><p>Introduction to Java and OOP.</p>
      <h2>Grading Policy</h2><p>Exams 60%, Labs 20%, Projects 20%.</p>
      <h2>Required Textbooks</h2><p>Start Concurrent (free online).</p>
      <h2>Course Schedule</h2><p>Week 1: Types &amp; Loops.</p>
    </body></html>`,
    filtered[0],
  );
  const out = formatSyllabus(htmlDetail);
  assert.match(out, /CS 18000 — CS \(WL\) 18000 001 — Problem Solving And Object-Oriented Programming/);
  assert.match(out, /Instructor: Dunsmore, Hubert E\./);
  assert.match(out, /URL: https:\/\/purdue\.simplesyllabus\.com\/en-US\/doc\/abc123/);
  assert.match(out, /Description:\nIntroduction to Java and OOP\./);
  assert.match(out, /Grading:\nExams 60%, Labs 20%, Projects 20%\./);
  assert.match(out, /Textbooks & Materials:\nStart Concurrent \(free online\)\./);
  assert.match(out, /Schedule:\nWeek 1: Types & Loops\./);
});

test("formatEntraAuthError relays MFA number verbatim and explains env/CLI setup", () => {
  const mfaMsg = formatEntraAuthError(
    { code: "MFA_NUMBER_MATCH", mfaNumber: "42", message: "Approve 42" },
    "Purdue Banner",
  );
  assert.match(mfaMsg, /42/);
  assert.match(mfaMsg, /PURDUE_ENTRA_TOTP_SECRET/);
  assert.match(mfaMsg, /purdue-mcp-auth login/);

  const notCfg = formatEntraAuthError(
    { code: "NOT_CONFIGURED", message: "No credentials" },
    "Purdue Simple Syllabus",
  );
  assert.match(notCfg, /PURDUE_ENTRA_USERNAME/);
  assert.match(notCfg, /PURDUE_ENTRA_PASSWORD/);
  assert.match(notCfg, /PURDUE_ENTRA_TOTP_SECRET/);
  assert.match(notCfg, /purdue-mcp-auth login/);

  assert.equal(padCourseNumber("180"), "18000");
  assert.equal(padCourseNumber("18000"), "18000");
});

test("runWithEntraHandling catches real EntraAuthRequiredError instances cleanly", async () => {
  const res = await runWithEntraHandling("Purdue Banner", async () => {
    throw new EntraAuthRequiredError("MFA_NUMBER_MATCH", "Tap the number", "73");
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /73/);
  assert.match(res.content[0].text, /purdue-mcp-auth login/);
});
