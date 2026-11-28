import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatItServiceStatus,
  parseItServiceStatuses,
  parseRcacRss,
} from "../dist/sources/itstatus.js";
import {
  computeWaitzPercent,
  formatWaitzLocations,
  normalizeWaitzLocations,
} from "../dist/sources/spaces.js";
import {
  computeGradeStats,
  formatBoilerGradesReport,
  matchInstructorIndex,
  normalizeCourseQuery,
} from "../dist/sources/grades.js";
import {
  formatAccessibility,
  formatClosures,
  formatEmergencyStatus,
  formatParkingData,
  formatUnionAndSurplusPages,
  stripWpHtml,
} from "../dist/sources/campus.js";

test("itstatus: filters null services/categories and formats issues", () => {
  const categories = parseItServiceStatuses([
    null,
    {
      id: 1,
      name: "Academic",
      services: [
        null,
        {
          id: 10,
          name: "Brightspace",
          status: "Up",
          statusLastUpdate: "2026-11-27T10:00:00",
          messageTitle: null,
          messageBody: null,
        },
        {
          id: 11,
          name: "myPurdue",
          status: "Degraded",
          statusLastUpdate: "2026-11-27T11:00:00",
          messageTitle: "Slow logins",
          messageBody: "<p>Investigating &amp; mitigating.</p>",
        },
      ],
    },
    {
      id: 2,
      name: "Empty Category",
      services: [null],
    },
  ]);

  assert.equal(categories.length, 1);
  assert.equal(categories[0].services.length, 2);
  assert.equal(categories[0].services[1].messageBody, "Investigating & mitigating.");

  const formatted = formatItServiceStatus({
    banner: { title: "Partial Degradation", body: "Visit status page" },
    categories,
    rcacItems: [
      {
        kind: "Outage",
        title: "Scholar Maintenance",
        link: "https://www.rcac.purdue.edu/news/1",
        pubDate: "Fri, 27 Nov 2026 12:00:00 EST",
        description: "Node reboot",
      },
    ],
  });

  assert.match(formatted, /Overall: Partial Degradation — Visit status page/);
  assert.match(formatted, /Active service issues \(1\):/);
  assert.match(formatted, /\[DEGRADED\] myPurdue/);
  assert.match(formatted, /\[Outage\] Scholar Maintenance/);
});

test("itstatus: parses RCAC RSS feeds with CDATA and HTML entities", () => {
  const xml = `<?xml version="1.0"?>
  <rss version="2.0"><channel>
    <item>
      <title><![CDATA[Geddes Storage Outage]]></title>
      <link>https://www.rcac.purdue.edu/news/7951</link>
      <pubDate>Fri, 27 Nov 2026 11:00:00 EST</pubDate>
      <description><![CDATA[<p>Storage issues on <b>Geddes</b> &amp; Scholar.</p>]]></description>
    </item>
  </channel></rss>`;

  const items = parseRcacRss(xml, "Outage");
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "Outage");
  assert.equal(items[0].title, "Geddes Storage Outage");
  assert.equal(items[0].description, "Storage issues on Geddes & Scholar.");
  assert.equal(items[0].link, "https://www.rcac.purdue.edu/news/7951");
});

test("spaces: normalizes Waitz subLocs=false, computes percentages, and filters WALC zones", () => {
  assert.equal(computeWaitzPercent(8, 375, 0.02), 2);
  assert.equal(computeWaitzPercent(0, 0, 0.45), 45);

  const locs = normalizeWaitzLocations([
    {
      id: 1,
      name: "Hicks Library",
      people: 8,
      capacity: 375,
      percentage: 0.02,
      isOpen: true,
      hourSummary: "open",
      subLocs: false,
    },
    {
      id: 2,
      name: "Wilmeth Active Learning Center",
      people: 10,
      capacity: 100,
      percentage: 0.1,
      isOpen: true,
      hourSummary: "Partially Open",
      subLocs: [
        {
          id: 21,
          name: "2nd Floor - Open Computers",
          people: 10,
          capacity: 53,
          percentage: 0.19,
          isOpen: true,
          hourSummary: "open",
        },
        {
          id: 22,
          name: "3rd Floor - East",
          people: 0,
          capacity: 48,
          percentage: 0,
          isOpen: false,
          hourSummary: "closed",
        },
      ],
    },
  ]);

  assert.equal(locs.length, 2);
  assert.equal(locs[0].zones.length, 0);
  assert.equal(locs[0].percent, 2);

  const walcOpen = formatWaitzLocations(locs, { query: "WALC", openOnly: true });
  assert.match(walcOpen, /Wilmeth Active Learning Center — 10\/100/);
  assert.match(walcOpen, /2nd Floor - Open Computers — 10\/53/);
  assert.doesNotMatch(walcOpen, /3rd Floor - East/);
  assert.doesNotMatch(walcOpen, /Hicks Library/);
});

test("grades: normalizes course codes, fuzzy-matches instructors, and computes GPA/%A/%DFW", () => {
  assert.equal(normalizeCourseQuery("cs 180"), "CS 18000");
  assert.equal(normalizeCourseQuery("MA261"), "MA 26100");
  assert.equal(normalizeCourseQuery("CS 18000"), "CS 18000");
  assert.equal(normalizeCourseQuery("invalid"), null);

  const indexes = [
    null,
    "CS18000",
    "Dunsmore, Hubert E.",
    "Adams, George B.",
    "Smith, John A.",
    "Smith, Jane B.",
  ];
  const exact = matchInstructorIndex("Dunsmore, Hubert E.", indexes);
  assert.equal(exact.exact, "Dunsmore, Hubert E.");

  const fuzzy = matchInstructorIndex("Hubert Dunsmore", indexes);
  assert.equal(fuzzy.exact, "Dunsmore, Hubert E.");

  const multi = matchInstructorIndex("Smith", indexes);
  assert.equal(multi.exact, null);
  assert.deepEqual(multi.matches, ["Smith, Jane B.", "Smith, John A."]);

  const rows = [
    {
      subject: "CS",
      course_num: 18000,
      title: "Prob Solving & O-O Programming",
      academic_period: 202620,
      academic_period_desc: "Spring 2026",
      section: "LE1",
      crn: 13105,
      instructor: "Dunsmore, Hubert E.",
      a: "50.0%",
      b: "20.0%",
      c: "10.0%",
      d: "5.0%",
      f: "5.0%",
      w: "10.0%",
    },
    {
      subject: "CS",
      course_num: 18000,
      title: "Prob Solving & O-O Programming",
      academic_period: null,
      academic_period_desc: "Fall 2023",
      section: null,
      crn: null,
      instructor: "Adams, George B.",
      a: "100.0%",
    },
  ];

  const stats = computeGradeStats([rows[0]]);
  // Graded = 90%: (50*4 + 20*3 + 10*2 + 5*1 + 5*0) / 90 = 285/90 = 3.1667
  assert.ok(Math.abs((stats.avgGpa ?? 0) - 285 / 90) < 1e-6);
  assert.equal(stats.pctA, 50);
  assert.equal(stats.pctDfw, 20);

  const report = formatBoilerGradesReport({
    heading: "CS 18000 — Prob Solving & O-O Programming",
    rows,
    groupBy: "instructor",
  });
  assert.match(report, /Dunsmore, Hubert E\./);
  assert.match(report, /Fall 2023 · CS 18000 · Adams, George B\./);
});

test("campus: strips WordPress table HTML and formats ArcGIS parking/accessibility/closures", () => {
  const tableHtml =
    "<style>table.wpDataTable { table-layout: fixed !important; }</style>" +
    "<script>window.wpdt = 1;</script>" +
    "<table><tr><th>Date</th><th>Hours</th></tr><tr><td>Monday</td><td>5:30 a.m. - 12:30 a.m.</td></tr></table>";
  const stripped = stripWpHtml(tableHtml);
  assert.equal(stripped, "Date Hours\nMonday 5:30 a.m. - 12:30 a.m.");
  assert.doesNotMatch(stripped, /wpDataTable|table-layout|window\.wpdt/);

  const closures = formatClosures(
    [
      {
        id: 1,
        date: "2026-11-11T19:17:29",
        link: "https://www.purdue.edu/operations/blog/1",
        title: { rendered: "MacArthur Drive &amp; Sidewalk Closure" },
        excerpt: { rendered: "<p>Closed <strong>Nov 22-25</strong>.</p>" },
        categoryLabel: "Construction",
      },
    ],
    { query: "macarthur" },
  );
  assert.match(closures, /\[Construction\] MacArthur Drive & Sidewalk Closure/);
  assert.match(closures, /Closed Nov 22-25\./);

  const parking = formatParkingData({
    lots: [
      {
        attributes: {
          LotName: "Grant Street Garage",
          LOT_PERM: "PG",
          ReportDesc: "Grant St Garage",
          PTYPE: "Garage",
          SnowRoute: "Area 1",
        },
      },
    ],
    meters: [
      {
        attributes: { Lot_Abbr: "Armory", Lot_Numb: 86, Layer: "Park Mobile" },
        geometry: { x: -86.91621, y: 40.42892 },
      },
    ],
    ada: [
      {
        attributes: {
          LOT_NAME: "PUSH",
          LOT_NUMB: 101,
          PLACARD: "Handicap Parking A Permit Required",
          Lot_Type: "Surface",
          SpOpen: "Yes",
        },
      },
    ],
    notices: [],
    guides: [],
    query: "grant",
    type: "lots",
  });
  assert.match(parking, /Grant Street Garage \[Permit PG\]/);

  const access = formatAccessibility({
    entries: [
      {
        attributes: { Join_: "WALC11" },
        geometry: { x: -86.91352, y: 40.42702 },
      },
      {
        attributes: { Join_: "FORD1" },
        geometry: { x: -86.919, y: 40.432 },
      },
    ],
    adaSpaces: [
      {
        attributes: {
          LOT_NAME: "WALC",
          LOT_NUMB: 12,
          PLACARD: "ADA Space",
          Lot_Type: "Surface",
          SpOpen: "Yes",
        },
      },
    ],
    building: "Wilmeth",
  });
  assert.match(access, /WALC — Wilmeth Active Learning Center/);
  assert.match(access, /WALC11/);
  assert.doesNotMatch(access, /FORD1/);

  const emergency = formatEmergencyStatus({
    id: 7,
    date: "2023-12-21T13:31:17",
    modified: "2026-05-07T11:43:45",
    link: "https://www.purdue.edu/emergency/",
    title: { rendered: "Home" },
    content: { rendered: "<p>West Lafayette location under normal operations</p>" },
  });
  assert.match(emergency, /West Lafayette location under normal operations/);

  const union = formatUnionAndSurplusPages(
    [
      {
        id: 10,
        slug: "stew-hours",
        date: "2026-04-16T14:56:51",
        link: "https://www.purdue.edu/operations/pmu/visit/stew-hours/",
        title: { rendered: "STEW Hours" },
        content: { rendered: tableHtml },
      },
      {
        id: 11,
        slug: "lost-found",
        date: "2026-01-29T21:30:05",
        link: "https://www.purdue.edu/operations/surplus/lost-found/",
        title: { rendered: "Central Lost and Found" },
        content: { rendered: "<p>698 Ahlers Dr.</p>" },
      },
    ],
    "stew",
  );
  assert.match(union, /STEW Hours/);
  assert.doesNotMatch(union, /Central Lost and Found/);
});
