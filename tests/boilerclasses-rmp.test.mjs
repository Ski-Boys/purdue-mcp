import test from "node:test";
import assert from "node:assert/strict";
import {
  ALL_LEVELS,
  ALL_SCHEDULE_TYPES,
  buildBoilerClassesSearchUrl,
  formatBoilerClassDetail,
  normalizeBannerTermCode,
  summarizeBoilerClassGpa,
} from "../dist/sources/boilerclasses.js";
import {
  formatRmpProfessorReviews,
  normalizeRmpCourseCode,
  pickBestRmpTeacher,
} from "../dist/sources/ratemyprofessors.js";
import { buildRankedSchedules } from "../dist/sources/schedule-planner.js";

test("buildBoilerClassesSearchUrl always sets levels and sched defaults plus optional filters", () => {
  const url = new URL(
    buildBoilerClassesSearchUrl({
      query: "earth",
      subjects: ["eaps"],
      genEds: ["sts"],
      minGpa: 3.5,
      terms: ["Spring 2027"],
      limit: 5,
    }),
  );
  assert.equal(url.searchParams.get("levels"), ALL_LEVELS.join(","));
  assert.equal(url.searchParams.get("sched"), ALL_SCHEDULE_TYPES.join(","));
  assert.equal(url.searchParams.get("sub"), "EAPS");
  assert.equal(url.searchParams.get("gen"), "STS");
  assert.equal(url.searchParams.get("gmin"), "3.5");
  assert.equal(url.searchParams.get("gmax"), "4");
  assert.equal(url.searchParams.get("term"), "Spring 2027");
  assert.equal(url.searchParams.get("maxlim"), "5");

  assert.equal(normalizeBannerTermCode("Spring 2027"), "202720");
  assert.equal(normalizeBannerTermCode("Fall 2026"), "202710");
  assert.equal(normalizeBannerTermCode("202720"), "202720");
});

test("summarizeBoilerClassGpa & formatBoilerClassDetail parse per-professor GPA arrays and sort cleanly", () => {
  const summaries = summarizeBoilerClassGpa({
    "Christos Psomas": {
      "Fall 2023": [1.3, 18.1, 10.3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2.96],
      "Fall 2025": [2.4, 17.7, 11.3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3.0],
    },
    "Paul Valiant": {
      "Spring 2025": [15, 25, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3.28],
    },
  });

  assert.equal(summaries.length, 2);
  assert.equal(summaries[0].instructor, "Paul Valiant");
  assert.equal(summaries[0].avgGpa, 3.28);
  assert.equal(summaries[0].avgPctA, 60);
  assert.equal(summaries[1].instructor, "Christos Psomas");
  assert.equal(summaries[1].avgGpa, 2.98);
  assert.equal(summaries[1].latestTerm, "Fall 2025");

  const detail = formatBoilerClassDetail(
    {
      subjectCode: "CS",
      courseCode: 38100,
      title: "Introduction To The Analysis Of Algorithms",
      detailId: "CS38100IntroductionToTheAnalysisOfAlgorithms",
      credits: [3, 3],
      gened: [],
      terms: ["Fall 2026", "Spring 2027"],
      averageGpa: 2.81,
      gpa: {
        "Paul Valiant": { "Spring 2025": [15, 25, 20, 3.28] },
      },
    },
    [
      {
        crn: 35051,
        type: "Lecture",
        instructors: ["Paul A Valiant"],
        meetings: [{ days: ["Mon", "Wed", "Fri"], start: "12:30", end: "13:20", room: "BRNG 1278" }],
      },
    ],
  );
  assert.match(detail, /CS 38100 — Introduction To The Analysis Of Algorithms/);
  assert.match(detail, /https:\/\/boilerclasses\.com\/detail\/CS38100IntroductionToTheAnalysisOfAlgorithms/);
  assert.match(detail, /Paul Valiant: GPA 3\.28/);
  assert.match(detail, /CRN 35051 \(Lecture\)/);
});

test("normalizeRmpCourseCode & pickBestRmpTeacher handle Purdue codes and middle/nickname matches", () => {
  assert.equal(normalizeRmpCourseCode("CS 38100"), "CS381");
  assert.equal(normalizeRmpCourseCode("STAT 416"), "STAT416");
  assert.equal(normalizeRmpCourseCode("MA26100"), "MA261");

  const psomasNode = {
    id: "VGVhY2hlci0yNzUwNzk5",
    legacyId: 2750799,
    firstName: "Alex",
    lastName: "Psomas",
    department: "Computer Science",
    avgRating: 4.9,
    avgDifficulty: 4.1,
    numRatings: 18,
    wouldTakeAgainPercent: 94,
    teacherRatingTags: [{ tagName: "Respected", tagCount: 9 }],
    ratings: {
      edges: [
        {
          node: {
            class: "CS381",
            comment: "Great lecturer",
            date: "2026-02-16",
            difficultyRating: 4,
            clarityRating: 5,
            grade: "A",
            ratingTags: "Respected--Lots of homework",
          },
        },
        {
          node: {
            class: "CS580",
            comment: "Grad course",
            date: "2025-12-01",
            difficultyRating: 4,
            clarityRating: 5,
            grade: "A",
          },
        },
      ],
    },
  };
  const valiantNode = {
    id: "VGVhY2hlci0yNzk4MTQ3",
    legacyId: 2798147,
    firstName: "Paul",
    lastName: "Valiant",
    department: "Computer Science",
    avgRating: 4.1,
    avgDifficulty: 4.1,
    numRatings: 16,
    wouldTakeAgainPercent: 75,
  };

  const pickedPsomas = pickBestRmpTeacher("Christos Alexandros Psomas", [valiantNode, psomasNode]);
  assert.equal(pickedPsomas?.legacyId, 2750799);
  assert.equal(pickBestRmpTeacher("Paul A Valiant", [psomasNode, valiantNode])?.legacyId, 2798147);
  assert.equal(pickBestRmpTeacher("Jane Doe", [psomasNode, valiantNode]), null);

  const formatted = formatRmpProfessorReviews(psomasNode, { course: "CS 38100", limit: 5 });
  assert.match(formatted, /Alex Psomas — Computer Science/);
  assert.match(formatted, /https:\/\/www\.ratemyprofessors\.com\/professor\/2750799/);
  assert.match(formatted, /Recent Reviews for CS381 \(1 shown of 1\)/);
  assert.match(formatted, /Great lecturer/);
  assert.doesNotMatch(formatted, /Grad course/);
});

test("buildRankedSchedules boosts instructors with stronger RateMyProfessors ratings", () => {
  const rmpByInstructor = new Map([
    [
      "Christos Alexandros Psomas",
      {
        id: "1",
        legacyId: 2750799,
        name: "Alex Psomas",
        department: "CS",
        avgRating: 4.9,
        avgDifficulty: 4.1,
        numRatings: 18,
        wouldTakeAgainPercent: 94,
        url: "https://www.ratemyprofessors.com/professor/2750799",
        topTags: [],
      },
    ],
    [
      "Low Rated Prof",
      {
        id: "2",
        legacyId: 99999,
        name: "Low Rated Prof",
        department: "CS",
        avgRating: 2.0,
        avgDifficulty: 4.5,
        numRatings: 20,
        wouldTakeAgainPercent: 10,
        url: "https://www.ratemyprofessors.com/professor/99999",
        topTags: [],
      },
    ],
  ]);

  const { schedules } = buildRankedSchedules(
    [
      {
        course: "CS 38100",
        sections: [
          {
            courseReferenceNumber: "11111",
            sequenceNumber: "LE1",
            scheduleTypeDescription: "Lecture",
            seatsAvailable: 10,
            maximumEnrollment: 100,
            faculty: [{ displayName: "Low Rated Prof" }],
            meetingsFaculty: [{ meetingTime: { monday: true, beginTime: "1030", endTime: "1120" } }],
          },
          {
            courseReferenceNumber: "22222",
            sequenceNumber: "LE2",
            scheduleTypeDescription: "Lecture",
            seatsAvailable: 10,
            maximumEnrollment: 100,
            faculty: [{ displayName: "Christos Alexandros Psomas" }],
            meetingsFaculty: [{ meetingTime: { monday: true, beginTime: "1030", endTime: "1120" } }],
          },
        ],
      },
    ],
    { rmpByInstructor },
  );

  assert.equal(schedules.length, 2);
  assert.equal(schedules[0].choices[0].sections[0].courseReferenceNumber, "22222");
  assert.equal(schedules[0].instructorRmp[0].rmp.legacyId, 2750799);
});
