import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import {
  extractCourseInsightsContent,
  extractDocxXmlText,
  filterCourseInsightsDocs,
  parseCourseInsightsDocsHtml,
  parseCourseInsightsInstructorCoursesHtml,
} from "../dist/sources/course-insights.js";

function buildMinimalZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.from(entry.content, "utf8");
    const compBuf = deflateRawSync(rawBuf);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(8, 8);
    localHdr.writeUInt32LE(0, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    const cdHdr = Buffer.alloc(46);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(8, 10);
    cdHdr.writeUInt32LE(compBuf.length, 20);
    cdHdr.writeUInt32LE(rawBuf.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt32LE(offset, 42);

    localParts.push(localHdr, nameBuf, compBuf);
    cdParts.push(cdHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("parseCourseInsightsDocsHtml extracts files, pages, authors, updated dates, and locked terms", () => {
  const sampleHtml = `
    <div class="panel">
      <h4><a href="#collapse202620">Spring 2026 Resources</a></h4>
      <div id="collapse202620">
        <p><a href="/CourseInsights/courseDocument/downloadFile/65321">MA 41600-002</a>
           Added by Bong, Heejong - Last Updated on 01-11-2026</p>
      </div>
    </div>
    <div class="panel">
      <h4><a href="#collapse202610">Fall 2025 Resources</a></h4>
      <div id="collapse202610">
        <p><a href="/CourseInsights/courseDocument/downloadFile/57387">416 Glubokov MA 131</a>
           Added by Glubokov, Andrey - Last Updated on 08-23-2025</p>
      </div>
    </div>
    <div class="panel">
      <h4><a href="#collapse202030">Summer 2020 Resources</a></h4>
      <div id="collapse202030">
        <p><a href="/CourseInsights/content/showCoursePage/2346">EAPS 12000 Introduction to Geography</a>
           Updated by Casebeer, Elizabeth - Last Updated on 01-29-2020</p>
      </div>
    </div>
    <div class="panel">
      <h4><a href="#collapse202520">Spring 2025 Resources</a></h4>
      <div id="collapse202520">
        <span class="securedResourceLabel">Login required</span>
      </div>
    </div>
  `;

  const parsed = parseCourseInsightsDocsHtml(sampleHtml, "MA 41600");
  assert.equal(parsed.docs.length, 3);
  assert.deepEqual(parsed.lockedTerms, ["Spring 2025"]);

  assert.equal(parsed.docs[0].docId, "65321");
  assert.equal(parsed.docs[0].kind, "file");
  assert.equal(parsed.docs[0].term, "Spring 2026");
  assert.equal(parsed.docs[0].author, "Bong, Heejong");
  assert.equal(parsed.docs[0].updatedAt, "01-11-2026");

  assert.equal(parsed.docs[1].docId, "57387");
  assert.equal(parsed.docs[1].author, "Glubokov, Andrey");

  assert.equal(parsed.docs[2].docId, "2346");
  assert.equal(parsed.docs[2].kind, "page");
  assert.equal(parsed.docs[2].author, "Casebeer, Elizabeth");

  const byInstr = filterCourseInsightsDocs(parsed.docs, { instructor: "glubokov" });
  assert.equal(byInstr.length, 1);
  assert.equal(byInstr[0].docId, "57387");

  const byTerm = filterCourseInsightsDocs(parsed.docs, { term: "spring 2026" });
  assert.equal(byTerm.length, 1);
  assert.equal(byTerm[0].docId, "65321");
});

test("parseCourseInsightsInstructorCoursesHtml tracks courses with published doc icons", () => {
  const html = `
    <div id="listCourses">
      <span class="resultItem btn-link" id="CS_38100">CS 38100</span> <br />
      <span class="resultItem btn-link" id="MA_41600">MA 41600</span> <i class="fa fa-file-text-o"></i> <br />
    </div>
  `;
  const parsed = parseCourseInsightsInstructorCoursesHtml(html);
  assert.deepEqual(parsed, [
    { course: "CS 38100", hasDocs: false },
    { course: "MA 41600", hasDocs: true },
  ]);
});

test("extractDocxXmlText and extractCourseInsightsContent parse DOCX and HTML cleanly", async () => {
  const docXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    "<w:document><w:body>" +
    "<w:p><w:r><w:t>MA 41600 Syllabus</w:t></w:r></w:p>" +
    "<w:p><w:r><w:t>Midterm 1 &amp; 2: 50%</w:t></w:r></w:p>" +
    "</w:body></w:document>";
  const zip = buildMinimalZip([
    { name: "[Content_Types].xml", content: "<Types/>" },
    { name: "word/document.xml", content: docXml },
  ]);

  const xmlText = extractDocxXmlText(zip);
  assert.match(xmlText, /MA 41600 Syllabus/);
  assert.match(xmlText, /Midterm 1 & 2: 50%/);

  const fromHelper = await extractCourseInsightsContent(zip, "application/octet-stream", "syllabus.docx");
  assert.match(fromHelper, /Midterm 1 & 2: 50%/);

  const htmlText = await extractCourseInsightsContent(
    Buffer.from("<!doctype html><html><body><h1>EAPS 120</h1><p>Weekly quizzes &amp; readings.</p></body></html>"),
    "text/html; charset=utf-8",
  );
  assert.match(htmlText, /EAPS 120/);
  assert.match(htmlText, /Weekly quizzes & readings\./);
});
