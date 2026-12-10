import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ElementHandle, Page } from "../lib/browser.js";
import { text, type ToolResult } from "../lib/result.js";
import { campusNowLabel } from "../lib/time.js";
import {
  assertNoCourseDropped,
  confirmTokenStore,
  extractCourseCode,
  hashState,
  isUnitimeWritesEnabled,
  normalizeCourseKey,
} from "../lib/write-guard.js";
import {
  type BannerSection,
  fetchBannerCourseSections,
  fetchBannerSectionRestrictions,
  formatBannerMeeting,
  invalidateBannerAvailabilityCache,
  runWithEntraHandling,
} from "./banner.js";
import {
  parseFreeTimeWindows,
  parseClockMinutes,
  parseDayTokens,
  sectionsConflict,
  type PlannerMeeting,
} from "./schedule-planner.js";
import {
  invalidateUnitimeCache,
  openAuthenticatedUnitimePage,
  parseCourseRequestsData,
  parseUnitimeScheduleRows,
  readCourseRequestsFromPage,
  readUnitimeScheduleFromPage,
  resolveUnitimeTerm,
  UNITIME_BASE,
  type ParsedCourseRequests,
} from "./unitime.js";

export interface GlobalPreferencesState {
  modality: string;
  modalityOptions: string[];
  scheduleGaps: string;
  scheduleGapsOptions: string[];
  classStartDate: string;
  classEndDate: string;
}

export interface CourseFinderInstructionalMethod {
  label: string;
  checked: boolean;
}

export interface CourseFinderClassRow {
  prefChecked: boolean;
  type: string;
  crnSection: string;
  avail: string;
  days: string;
  start: string;
  end: string;
  dates: string;
  room: string;
  instructor: string;
  requires: string;
}

export interface CourseFinderInspection {
  course: string;
  instructionalMethods: CourseFinderInstructionalMethod[];
  classes: CourseFinderClassRow[];
}

interface CrfCourseUpdatePlan {
  course: string;
  slotIndex: number; // 1-based existing slot or 0 for newly appended
  sectionPrefCrnSections: string[];
  instructionalMethod?: string;
  selectionRequired?: boolean;
  waitlist?: boolean;
  alternatives?: string[];
  warnings: string[];
}

interface CrfUpdatePlan {
  kind: "crf_update";
  termCode: string;
  sessionLabel: string;
  beforeCourses: string[];
  globalPreferences?: {
    modality?: string;
    scheduleGaps?: string;
  };
  addCourses: CrfCourseUpdatePlan[];
  updateCourses: CrfCourseUpdatePlan[];
  addFreeTimes: string[];
  addSubstitutes: string[];
}

interface ScheduleChangePlan {
  kind: "schedule_change";
  termCode: string;
  sessionLabel: string;
  action: "add_course" | "swap_section";
  course: string;
  targetCrns: string[];
  targetSummaries: string[];
  waitlist: boolean;
  beforeCourses: string[];
}

/** Parse raw checkbox + row cell snapshots from UniTime Course Finder `List of classes`. */
export function parseCourseFinderClassRows(
  rawRows: ReadonlyArray<{ checked: boolean; cells: readonly string[] }>,
): CourseFinderClassRow[] {
  const out: CourseFinderClassRow[] = [];
  for (const row of rawRows) {
    const clean = row.cells.map((c) => c.replace(/\s+/g, " ").trim());
    // Find CRN-Section cell (e.g. "36593-LE1", "22504-P01") to align columns cleanly.
    const crnIdx = clean.findIndex((c) => /^\d{4,6}-[A-Z0-9]+$/i.test(c));
    if (crnIdx < 1) continue;
    const type = clean[crnIdx - 1] ?? "";
    const crnSection = clean[crnIdx] ?? "";
    const avail = clean[crnIdx + 1] ?? "";
    const days = clean[crnIdx + 2] ?? "";
    const isArranged = /arrange/i.test(days);
    const offset = isArranged ? -2 : 0;

    out.push({
      prefChecked: Boolean(row.checked),
      type,
      crnSection,
      avail,
      days,
      start: isArranged ? "" : (clean[crnIdx + 3] ?? ""),
      end: isArranged ? "" : (clean[crnIdx + 4] ?? ""),
      dates: clean[crnIdx + 5 + offset] ?? "",
      room: clean[crnIdx + 6 + offset] ?? "",
      instructor: clean[crnIdx + 7 + offset] ?? "",
      requires: clean[crnIdx + 8 + offset] ?? "",
    });
  }
  return out;
}

/**
 * Resolve user-supplied selectors (`"35051"`, `"35051-LE2"`, `"LE2"`, `"Valiant"`)
 * against Course Finder `List of classes` rows and flag missing required parent lectures.
 */
export function matchSectionPreferences(
  rows: readonly CourseFinderClassRow[],
  selectors: readonly string[],
): {
  matched: CourseFinderClassRow[];
  unmatched: string[];
  missingParentLectures: string[];
} {
  const matched: CourseFinderClassRow[] = [];
  const seenCrn = new Set<string>();
  const unmatched: string[] = [];

  for (const rawSel of selectors) {
    const sel = rawSel.trim();
    if (!sel) continue;
    const selLower = sel.toLowerCase();
    const hits = rows.filter((r) => {
      const [crnPart = "", secPart = ""] = r.crnSection.split("-");
      if (r.crnSection.toLowerCase() === selLower) return true;
      if (crnPart === sel) return true;
      if (secPart && secPart.toLowerCase() === selLower) return true;
      if (r.instructor && r.instructor.toLowerCase().includes(selLower)) return true;
      return false;
    });
    if (!hits.length) {
      unmatched.push(sel);
      continue;
    }
    for (const hit of hits) {
      if (!seenCrn.has(hit.crnSection)) {
        seenCrn.add(hit.crnSection);
        matched.push(hit);
      }
    }
  }

  const missingParentLectures: string[] = [];
  for (const m of matched) {
    const req = m.requires.trim();
    if (req && /^\d{4,6}-[A-Z0-9]+$/i.test(req) && !seenCrn.has(req)) {
      if (!missingParentLectures.includes(req)) {
        missingParentLectures.push(req);
      }
    }
  }

  return { matched, unmatched, missingParentLectures };
}

function formatCrfSummary(parsed: ParsedCourseRequests, globalPrefs: GlobalPreferencesState): string[] {
  const lines: string[] = [
    `Session: ${parsed.session || "Unknown"}`,
    `Total Credits: ${parsed.totalCredits ?? "n/a"}`,
    `Global Preferences: modality="${globalPrefs.modality}", schedule_gaps="${globalPrefs.scheduleGaps}"`,
    "Course Requests:",
  ];
  if (!parsed.priorities.length) {
    lines.push("  (none)");
  } else {
    for (const p of parsed.priorities) {
      const alts = p.alternatives.length ? ` (Alt: ${p.alternatives.join(", ")})` : "";
      const wl = p.waitlist ? " [waitlist]" : "";
      lines.push(`  ${p.slot}: ${p.primary || "(empty)"}${alts}${wl}`);
    }
  }
  if (parsed.substitutes.length) {
    lines.push(`Substitutes: ${parsed.substitutes.join(", ")}`);
  }
  return lines;
}

async function closeAnyVisibleDialog(page: Page, save = false): Promise<void> {
  await page.evaluate((shouldSave) => {
    const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
      (el) => (el as HTMLElement).offsetParent !== null,
    );
    if (!dlg) return;
    const pattern = shouldSave ? /^Save$/i : /^(?:Close|Cancel)$/i;
    const btn = [...dlg.querySelectorAll("button")].find((b) =>
      pattern.test((b.textContent ?? "").trim()),
    );
    if (btn instanceof HTMLElement) {
      btn.click();
    }
  }, save);
  await new Promise((r) => setTimeout(r, 350));
}

async function openAndReadPreferencesDialog(page: Page): Promise<GlobalPreferencesState> {
  const opened = await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find(
      (el) => /^Preferences$/i.test(el.textContent?.trim() || "") && !el.disabled && el.offsetParent !== null,
    );
    if (btn instanceof HTMLElement) {
      btn.click();
      return true;
    }
    return false;
  });
  if (!opened) {
    return {
      modality: "Unavailable (Preferences button disabled or absent)",
      modalityOptions: [],
      scheduleGaps: "Unavailable",
      scheduleGapsOptions: [],
      classStartDate: "",
      classEndDate: "",
    };
  }

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const hasSelect = await page
      .evaluate(() => Boolean(document.querySelector('select[aria-label="Class modality preference"]')))
      .catch(() => false);
    if (hasSelect) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  const state = await page.evaluate((): GlobalPreferencesState => {
    const modSel = document.querySelector('select[aria-label="Class modality preference"]') as HTMLSelectElement | null;
    const gapSel = document.querySelector('select[aria-label="Schedule gaps preference"]') as HTMLSelectElement | null;
    const startInp = document.querySelector('input[aria-label="Class start date"]') as HTMLInputElement | null;
    const endInp = document.querySelector('input[aria-label="Class end date"]') as HTMLInputElement | null;

    const readSelect = (sel: HTMLSelectElement | null): { text: string; options: string[] } => {
      if (!sel) return { text: "", options: [] };
      const options = [...sel.options].map((o) => o.text.trim());
      const cur = sel.options[sel.selectedIndex]?.text?.trim() ?? sel.value ?? "";
      return { text: cur, options };
    };

    const mod = readSelect(modSel);
    const gap = readSelect(gapSel);
    return {
      modality: mod.text,
      modalityOptions: mod.options,
      scheduleGaps: gap.text,
      scheduleGapsOptions: gap.options,
      classStartDate: startInp?.value?.trim() ?? "",
      classEndDate: endInp?.value?.trim() ?? "",
    };
  });

  await closeAnyVisibleDialog(page, false);
  return state;
}

async function applyGlobalPreferencesOnPage(
  page: Page,
  prefs: { modality?: string; scheduleGaps?: string },
): Promise<void> {
  const opened = await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find(
      (el) => /^Preferences$/i.test(el.textContent?.trim() || "") && !el.disabled && el.offsetParent !== null,
    );
    if (btn instanceof HTMLElement) {
      btn.click();
      return true;
    }
    return false;
  });
  if (!opened) {
    throw new Error("UniTime Preferences button is disabled or unavailable for this session.");
  }

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const ready = await page
      .evaluate(() => Boolean(document.querySelector('select[aria-label="Class modality preference"]')))
      .catch(() => false);
    if (ready) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  await page.evaluate((target) => {
    const setByText = (sel: HTMLSelectElement | null, wanted?: string) => {
      if (!sel || !wanted) return;
      const wLower = wanted.trim().toLowerCase();
      const idx = [...sel.options].findIndex(
        (o) => o.text.trim().toLowerCase() === wLower || o.value.trim().toLowerCase() === wLower,
      );
      if (idx >= 0) {
        sel.selectedIndex = idx;
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      }
    };
    setByText(
      document.querySelector('select[aria-label="Class modality preference"]') as HTMLSelectElement | null,
      target.modality,
    );
    setByText(
      document.querySelector('select[aria-label="Schedule gaps preference"]') as HTMLSelectElement | null,
      target.scheduleGaps,
    );
  }, prefs);

  await closeAnyVisibleDialog(page, true);
  await page.waitForLoadState("networkidle", { timeout: 4_000 }).catch(() => {});
}

async function openCourseFinderForSlot(page: Page, slotIndex: number): Promise<boolean> {
  const clicked = await page.evaluate((idx) => {
    const img = document.querySelector(
      `img[title*="Opens Course Finder dialog for priority ${idx} course"]`,
    );
    if (img instanceof HTMLElement) {
      img.click();
      return true;
    }
    return false;
  }, slotIndex);
  if (!clicked) return false;

  const deadline = Date.now() + 6_000;
  while (Date.now() < deadline) {
    const open = await page
      .evaluate(() =>
        Boolean(
          [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
            (el) => (el as HTMLElement).offsetParent !== null,
          ),
        ),
      )
      .catch(() => false);
    if (open) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  await new Promise((r) => setTimeout(r, 600));
  return true;
}

async function clearAndTypeElement(
  page: Page,
  el: ElementHandle<HTMLInputElement>,
  value: string,
  delay = 15,
): Promise<void> {
  await el.click();
  await el
    .evaluate((inp) => {
      if (typeof inp.select === "function") inp.select();
    })
    .catch(() => {});
  await page.keyboard.press("Backspace");
  await page.keyboard.type(value, { delay });
}

async function filterAndInspectCourseFinder(
  page: Page,
  slotIndex: number,
  courseCode: string,
  options: {
    applySelection?: {
      crnSections: string[];
      instructionalMethod?: string;
      selectionRequired?: boolean;
    };
  } = {},
): Promise<CourseFinderInspection> {
  const opened = await openCourseFinderForSlot(page, slotIndex);
  if (!opened) {
    throw new Error(`Could not open Course Finder for priority slot ${slotIndex}.`);
  }

  try {
    // Ensure course is selected/highlighted in Course Finder filter if needed.
    const alreadyPresent = await page.evaluate((target) => {
      const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
        (el) => (el as HTMLElement).offsetParent !== null,
      );
      if (!dlg) return false;
      const norm = target.toUpperCase();
      return (dlg.textContent ?? "").toUpperCase().includes(norm);
    }, courseCode);

    if (!alreadyPresent) {
      const filterHandle = await page.evaluateHandle(() => {
        const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
          (el) => (el as HTMLElement).offsetParent !== null,
        );
        return dlg?.querySelector('input[type="text"]') ?? null;
      });
      const el = filterHandle.asElement();
      if (el) {
        await clearAndTypeElement(page, el as ElementHandle<HTMLInputElement>, courseCode);
        await new Promise((r) => setTimeout(r, 1200));
        await page.evaluate((target) => {
          const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
            (el) => (el as HTMLElement).offsetParent !== null,
          );
          if (!dlg) return;
          const tUpper = target.toUpperCase();
          const row = [...dlg.querySelectorAll("tr")].find((tr) => {
            const cells = [...tr.children]
              .filter((c) => c.tagName === "TD")
              .map((c) => (c.textContent ?? "").trim().toUpperCase());
            return cells.some((c) => c === tUpper.split(" ")[0]) && cells.some((c) => c === tUpper.split(" ")[1]);
          });
          if (row instanceof HTMLElement) row.click();
        }, courseCode);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    // Switch to "List of classes" tab inside Course Finder.
    await page.evaluate(() => {
      const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
        (el) => (el as HTMLElement).offsetParent !== null,
      );
      const tab =
        dlg &&
        [...dlg.querySelectorAll(".gwt-TabBarItem, [role=tab], div")].find((t) =>
          /^List of classes$/i.test(t.textContent?.trim() || ""),
        );
      if (tab instanceof HTMLElement) tab.click();
    });

    const waitRows = Date.now() + 6_000;
    while (Date.now() < waitRows) {
      const count = await page
        .evaluate(() => {
          const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
            (el) => (el as HTMLElement).offsetParent !== null,
          );
          return dlg?.querySelectorAll('input[type="checkbox"]').length ?? 0;
        })
        .catch(() => 0);
      if (count >= 2) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    await new Promise((r) => setTimeout(r, 400));

    if (options.applySelection) {
      const selCfg = options.applySelection;
      await page.evaluate((cfg) => {
        const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
          (el) => (el as HTMLElement).offsetParent !== null,
        );
        if (!dlg) return;

        const targetSet = new Set(cfg.crnSections.map((s) => s.toLowerCase()));
        for (const cb of dlg.querySelectorAll('input[type="checkbox"]') as NodeListOf<HTMLInputElement>) {
          const label = (cb.nextElementSibling?.textContent ?? cb.parentElement?.textContent ?? "").trim();
          const tr = cb.closest("tr");
          const rowCells = tr
            ? [...tr.children]
                .filter((c) => c.tagName === "TD")
                .map((c) => (c.textContent ?? "").replace(/\s+/g, " ").trim())
            : [];
          const crnSection = rowCells.find((c) => /^\d{4,6}-[A-Z0-9]+$/i.test(c));

          if (crnSection) {
            const want = targetSet.has(crnSection.toLowerCase());
            if (cb.checked !== want) cb.click();
            continue;
          }

          if (cfg.selectionRequired !== undefined && /^Selection Required$/i.test(label)) {
            if (cb.checked !== cfg.selectionRequired) cb.click();
            continue;
          }

          if (
            cfg.instructionalMethod &&
            !/^Selection Required$/i.test(label) &&
            !/^Check to /i.test(label)
          ) {
            const rowText = rowCells.join(" ");
            if (/Instructional Method Preference/i.test(rowText)) {
              const want = label.toLowerCase() === cfg.instructionalMethod.trim().toLowerCase();
              if (cb.checked !== want) cb.click();
            }
          }
        }
      }, selCfg);
      await new Promise((r) => setTimeout(r, 400));
    }

    const rawSnapshot = await page.evaluate(() => {
      const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
        (el) => (el as HTMLElement).offsetParent !== null,
      );
      if (!dlg) {
        return {
          methods: [] as CourseFinderInstructionalMethod[],
          rows: [] as Array<{ checked: boolean; cells: string[] }>,
        };
      }
      const methods: CourseFinderInstructionalMethod[] = [];
      const rows: Array<{ checked: boolean; cells: string[] }> = [];
      for (const cb of dlg.querySelectorAll('input[type="checkbox"]') as NodeListOf<HTMLInputElement>) {
        const tr = cb.closest("tr");
        const cells = tr
          ? [...tr.children]
              .filter((c) => c.tagName === "TD")
              .map((c) => (c.textContent ?? "").replace(/\s+/g, " ").trim())
          : [];
        const label = (cb.nextElementSibling?.textContent ?? cb.parentElement?.textContent ?? "").trim();
        if (cells.some((c) => /^\d{4,6}-[A-Z0-9]+$/i.test(c))) {
          rows.push({ checked: cb.checked, cells });
        } else if (cells.some((c) => /Instructional Method Preference/i.test(c)) && label) {
          methods.push({ label, checked: cb.checked });
        }
      }
      return { methods, rows };
    });

    if (options.applySelection) {
      await page.evaluate(() => {
        const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
          (el) => (el as HTMLElement).offsetParent !== null,
        );
        const btn = dlg && [...dlg.querySelectorAll("button")].find((b) => /^Select$/i.test(b.textContent?.trim() || ""));
        if (btn instanceof HTMLElement) btn.click();
      });
      await new Promise((r) => setTimeout(r, 700));
    } else {
      await page.keyboard.press("Escape").catch(() => {});
      await new Promise((r) => setTimeout(r, 350));
    }

    return {
      course: courseCode,
      instructionalMethods: rawSnapshot.methods,
      classes: parseCourseFinderClassRows(rawSnapshot.rows),
    };
  } catch (err) {
    await page.keyboard.press("Escape").catch(() => {});
    throw err;
  }
}

async function setPriorityInputText(
  page: Page,
  ariaPrefix: string,
  value: string,
): Promise<void> {
  const handle = await page.evaluateHandle((prefix) => {
    const inputs = [...document.querySelectorAll('input[type="text"]')] as HTMLInputElement[];
    return (
      inputs.find((inp) => (inp.getAttribute("aria-label") ?? "").toLowerCase().startsWith(prefix.toLowerCase())) ??
      null
    );
  }, ariaPrefix);
  const el = handle.asElement() as ElementHandle<HTMLInputElement> | null;
  if (!el) {
    throw new Error(`Could not locate UniTime CRF input matching "${ariaPrefix}".`);
  }
  await clearAndTypeElement(page, el, value);
  await page.keyboard.press("Enter");
  await new Promise((r) => setTimeout(r, 500));
  await page.keyboard.press("Escape").catch(() => {});
}

async function setSlotWaitlistCheckbox(page: Page, slotIndex: number, waitlist: boolean): Promise<void> {
  await page.evaluate(
    ({ idx, checked }) => {
      const inp = [...document.querySelectorAll('input[type="text"]')].find((el) =>
        (el.getAttribute("aria-label") ?? "").startsWith(`Priority ${idx} course`),
      );
      const tr = inp?.closest("tr");
      const cb = tr?.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
      if (cb && cb.checked !== checked) {
        cb.click();
      }
    },
    { idx: slotIndex, checked: waitlist },
  );
}

function bannerSectionsToMeetings(sec: BannerSection): PlannerMeeting[] {
  return (sec.meetingsFaculty ?? []).map((mf) => {
    const mt = mf.meetingTime;
    if (!mt) return { days: [], startMin: null, endMin: null, label: "" };
    const dayStr = [
      mt.monday ? "M" : "",
      mt.tuesday ? "T" : "",
      mt.wednesday ? "W" : "",
      mt.thursday ? "R" : "",
      mt.friday ? "F" : "",
      mt.saturday ? "S" : "",
      mt.sunday ? "U" : "",
    ]
      .filter(Boolean)
      .join("");
    return {
      days: parseDayTokens(dayStr),
      startMin: mt.beginTime ? parseClockMinutes(mt.beginTime) : null,
      endMin: mt.endTime ? parseClockMinutes(mt.endTime) : null,
      label: formatBannerMeeting(mf),
    };
  });
}

function unitimeClassToMeetings(cls: {
  days: string;
  start: string;
  end: string;
  subject: string;
  course: string;
}): PlannerMeeting[] {
  const days = parseDayTokens(cls.days);
  const startMin = parseClockMinutes(cls.start);
  const endMin = parseClockMinutes(cls.end);
  if (!days.length || startMin === null || endMin === null) return [];
  return [{ days, startMin, endMin, label: `${cls.subject} ${cls.course}` }];
}

function summarizeLiveBannerSection(sec: BannerSection): string {
  const crn = sec.courseReferenceNumber ?? "?";
  const seq = sec.sequenceNumber ?? "";
  const kind = sec.scheduleTypeDescription ?? "Section";
  const seats =
    typeof sec.seatsAvailable === "number" && typeof sec.maximumEnrollment === "number"
      ? `${sec.seatsAvailable}/${sec.maximumEnrollment} open`
      : "seats n/a";
  const meetings = (sec.meetingsFaculty ?? []).map(formatBannerMeeting).filter(Boolean).join("; ") || "TBA";
  const instr = (sec.faculty ?? [])
    .map((f) => f.displayName?.trim() ?? "")
    .filter(Boolean)
    .join(", ");
  return `CRN ${crn} (${seq} · ${kind}) · ${seats} · ${meetings}${instr ? ` · ${instr}` : ""}`;
}

export function registerUnitimeWrite(server: McpServer): void {
  server.registerTool(
    "my_unitime_preferences",
    {
      title: "My Purdue UniTime scheduling, professor & section preferences",
      description:
        "Strictly read-only lookup of your UniTime global preferences (class modality, schedule gaps) and, optionally, per-section preferences & instructors (Course Finder 'List of classes') for one course.",
      inputSchema: {
        term: z
          .string()
          .optional()
          .describe("UniTime code ('Spring2027PWL'), Banner term code ('202720'), or name ('Spring 2027')."),
        course: z
          .string()
          .optional()
          .describe("Optional course code (e.g. 'CS 38100') to inspect section & professor checkboxes in Course Finder."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ term, course }): Promise<ToolResult> =>
      runWithEntraHandling("Purdue UniTime", async () => {
        const { termCode } = await resolveUnitimeTerm(term, "requests");
        const targetCourse = course ? extractCourseCode(course) : null;
        if (course && !targetCourse) {
          return text(`Could not parse course "${course}" (expected e.g. 'CS 38100').`, true);
        }

        const result = await openAuthenticatedUnitimePage(
          `${UNITIME_BASE}/requests?term=${encodeURIComponent(termCode)}`,
          async (page) => {
            const crfRaw = await readCourseRequestsFromPage(page);
            if (!crfRaw.session && crfRaw.sessionPickerVisible) {
              return { crfClosed: true as const };
            }
            const parsedCrf = parseCourseRequestsData(crfRaw);
            const globalPrefs = await openAndReadPreferencesDialog(page);
            let courseInspection: CourseFinderInspection | null = null;

            if (targetCourse) {
              const slotIdx =
                parsedCrf.priorities.findIndex(
                  (p) => extractCourseCode(p.primary) === targetCourse,
                ) + 1 || Math.min(parsedCrf.priorities.length + 1, 8);
              courseInspection = await filterAndInspectCourseFinder(page, slotIdx, targetCourse);
            }

            return { crfClosed: false as const, parsedCrf, globalPrefs, courseInspection };
          },
        );

        if (result.crfClosed) {
          return text(
            [
              `UniTime Preferences — ${termCode} · ${campusNowLabel()}`,
              "",
              `Course Requests (CRF) is closed for ${termCode}; this term is now in Scheduling Assistant mode, so CRF section/professor preferences are unavailable. Use my_unitime_schedule or preview_schedule_change instead.`,
            ].join("\n"),
          );
        }

        const out = [
          `UniTime Preferences — ${result.parsedCrf.session || termCode} · ${campusNowLabel()}`,
          "",
          `Class Modality: ${result.globalPrefs.modality || "No Preference"}`,
          ...(result.globalPrefs.modalityOptions.length
            ? [`  Options: ${result.globalPrefs.modalityOptions.join(", ")}`]
            : []),
          `Schedule Gaps: ${result.globalPrefs.scheduleGaps || "No Preference"}`,
          ...(result.globalPrefs.scheduleGapsOptions.length
            ? [`  Options: ${result.globalPrefs.scheduleGapsOptions.join(", ")}`]
            : []),
        ];

        if (result.courseInspection) {
          const ci = result.courseInspection;
          out.push("");
          out.push(`Course Finder Classes — ${ci.course}:`);
          if (ci.instructionalMethods.length) {
            out.push(
              `  Instructional Method Pref: ${ci.instructionalMethods
                .map((m) => `${m.label}${m.checked ? " [checked]" : ""}`)
                .join(", ")}`,
            );
          }
          if (!ci.classes.length) {
            out.push("  No class rows returned in Course Finder.");
          } else {
            for (const row of ci.classes) {
              const mark = row.prefChecked ? "[PREF] " : "";
              const when =
                row.days && row.start
                  ? `${row.days} ${row.start}${row.end ? `–${row.end}` : ""}`
                  : row.days || "Arrange Hours";
              const instr = row.instructor ? ` · ${row.instructor}` : "";
              const req = row.requires ? ` · requires ${row.requires}` : "";
              out.push(
                `  ${mark}${row.type} ${row.crnSection} (${row.avail}) · ${when} · ${row.room || "TBA"}${instr}${req}`,
              );
            }
          }
        }

        return text(out.join("\n"));
      }),
  );

  server.registerTool(
    "preview_course_requests",
    {
      title: "Preview UniTime Course Request Form (CRF) & preference changes (dry run)",
      description:
        "Strictly read-only dry run for updating UniTime CRF global preferences, per-course professor/section preferences, Free Time blocks, new courses, or substitutes. Never drops existing courses and never saves/submits; returns an exact diff + single-use confirm_token for apply_course_requests.",
      inputSchema: {
        term: z
          .string()
          .optional()
          .describe("UniTime code ('Spring2027PWL'), Banner term code ('202720'), or name ('Spring 2027')."),
        global_preferences: z
          .object({
            modality: z.enum(["No Preference", "Prefer Face-to-Face", "Prefer Online"]).optional(),
            schedule_gaps: z
              .enum(["No Preference", "Prefer Back-to-Backs", "Avoid Back-to-Backs"])
              .optional(),
          })
          .optional()
          .describe("Global Student Scheduling Preferences."),
        update_course_preferences: z
          .array(
            z.object({
              course: z.string().describe("Existing CRF course code, e.g. 'CS 38100'."),
              section_preferences: z
                .array(z.string())
                .optional()
                .describe("Preferred CRNs, CRN-Section IDs, section codes, or professor names (e.g. ['35051', 'Valiant'])."),
              instructional_method: z
                .string()
                .optional()
                .describe("Optional instructional method label (e.g. 'Traditional')."),
              selection_required: z.boolean().optional(),
              waitlist: z.boolean().optional(),
              alternatives: z.array(z.string()).optional(),
            }),
          )
          .optional()
          .describe("Update preferences/waitlist/alternatives on courses already in your CRF."),
        add_courses: z
          .array(
            z.object({
              course: z.string().describe("New course code to append to CRF, e.g. 'CS 47100'."),
              alternatives: z.array(z.string()).optional(),
              waitlist: z.boolean().optional(),
              section_preferences: z.array(z.string()).optional(),
              instructional_method: z.string().optional(),
              selection_required: z.boolean().optional(),
            }),
          )
          .optional()
          .describe("Append new priority courses (never removes existing courses)."),
        add_free_times: z
          .array(z.string())
          .optional()
          .describe("Append Free Time preference rows, e.g. ['Free MWF 8:30a-10:20a']."),
        add_substitutes: z
          .array(z.string())
          .optional()
          .describe("Append Substitute courses, e.g. ['STAT 35000']."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args): Promise<ToolResult> =>
      runWithEntraHandling("Purdue UniTime", async () => {
        const hasAnyEdit = Boolean(
          args.global_preferences?.modality ||
            args.global_preferences?.schedule_gaps ||
            args.update_course_preferences?.length ||
            args.add_courses?.length ||
            args.add_free_times?.length ||
            args.add_substitutes?.length,
        );
        if (!hasAnyEdit) {
          return text(
            "Provide at least one change (global_preferences, update_course_preferences, add_courses, add_free_times, or add_substitutes).",
            true,
          );
        }

        for (const ft of args.add_free_times ?? []) {
          if (!parseFreeTimeWindows([ft]).length) {
            return text(
              `Invalid Free Time format "${ft}". Expected e.g. "Free MWF 8:30a-10:20a" or "Tuesday 2pm-4pm".`,
              true,
            );
          }
        }

        const { termCode } = await resolveUnitimeTerm(args.term, "requests");

        const inspection = await openAuthenticatedUnitimePage(
          `${UNITIME_BASE}/requests?term=${encodeURIComponent(termCode)}`,
          async (page) => {
            const crfRaw = await readCourseRequestsFromPage(page);
            if (!crfRaw.session && crfRaw.sessionPickerVisible) {
              throw new Error(
                `Course Requests (CRF) is closed for ${termCode}; this term is now in Scheduling Assistant mode. Use preview_schedule_change instead.`,
              );
            }
            const parsedCrf = parseCourseRequestsData(crfRaw);
            const globalPrefs = await openAndReadPreferencesDialog(page);

            const beforeCourses = parsedCrf.priorities
              .map((p) => extractCourseCode(p.primary))
              .filter((c): c is string => Boolean(c));

            const updatePlans: CrfCourseUpdatePlan[] = [];
            for (const upd of args.update_course_preferences ?? []) {
              const code = extractCourseCode(upd.course);
              if (!code) {
                throw new Error(`Invalid course code "${upd.course}".`);
              }
              const existingIdx =
                parsedCrf.priorities.findIndex((p) => extractCourseCode(p.primary) === code) + 1;
              if (existingIdx <= 0) {
                throw new Error(
                  `${code} is not currently in your CRF (${beforeCourses.join(", ") || "empty"}). Use add_courses to add it.`,
                );
              }
              let crnSections: string[] = [];
              const warnings: string[] = [];
              if (upd.section_preferences?.length || upd.instructional_method !== undefined || upd.selection_required !== undefined) {
                const finder = await filterAndInspectCourseFinder(page, existingIdx, code);
                if (upd.section_preferences?.length) {
                  const res = matchSectionPreferences(finder.classes, upd.section_preferences);
                  if (res.unmatched.length) {
                    const available = finder.classes
                      .map((c) => `${c.crnSection} (${c.type} · ${c.days} ${c.start}${c.instructor ? ` · ${c.instructor}` : ""})`)
                      .join("; ");
                    throw new Error(
                      `For ${code}, could not match preference selector(s): ${res.unmatched.join(", ")}. Available: ${available || "none"}`,
                    );
                  }
                  crnSections = res.matched.map((m) => m.crnSection);
                  if (res.missingParentLectures.length) {
                    warnings.push(
                      `${code}: selected linked section requires parent lecture ${res.missingParentLectures.join(", ")} (also include it if not already open).`,
                    );
                  }
                }
              }
              updatePlans.push({
                course: code,
                slotIndex: existingIdx,
                sectionPrefCrnSections: crnSections,
                instructionalMethod: upd.instructional_method,
                selectionRequired: upd.selection_required,
                waitlist: upd.waitlist,
                alternatives: upd.alternatives?.map((a) => normalizeCourseKey(a)),
                warnings,
              });
            }

            let nextSlot = parsedCrf.priorities.length + 1;
            const addPlans: CrfCourseUpdatePlan[] = [];
            for (const add of args.add_courses ?? []) {
              const code = extractCourseCode(add.course);
              if (!code) throw new Error(`Invalid course code "${add.course}".`);
              if (beforeCourses.includes(code)) {
                throw new Error(
                  `${code} is already in your CRF. Use update_course_preferences instead of add_courses.`,
                );
              }
              const slotForNew = nextSlot++;
              let crnSections: string[] = [];
              const warnings: string[] = [];
              if (add.section_preferences?.length || add.instructional_method !== undefined || add.selection_required !== undefined) {
                const finder = await filterAndInspectCourseFinder(page, Math.min(slotForNew, 8), code);
                if (add.section_preferences?.length) {
                  const res = matchSectionPreferences(finder.classes, add.section_preferences);
                  if (res.unmatched.length) {
                    const available = finder.classes
                      .map((c) => `${c.crnSection} (${c.type} · ${c.days} ${c.start}${c.instructor ? ` · ${c.instructor}` : ""})`)
                      .join("; ");
                    throw new Error(
                      `For ${code}, could not match preference selector(s): ${res.unmatched.join(", ")}. Available: ${available || "none"}`,
                    );
                  }
                  crnSections = res.matched.map((m) => m.crnSection);
                  if (res.missingParentLectures.length) {
                    warnings.push(
                      `${code}: selected section requires parent lecture ${res.missingParentLectures.join(", ")}.`,
                    );
                  }
                }
              }
              addPlans.push({
                course: code,
                slotIndex: slotForNew,
                sectionPrefCrnSections: crnSections,
                instructionalMethod: add.instructional_method,
                selectionRequired: add.selection_required,
                waitlist: add.waitlist,
                alternatives: add.alternatives?.map((a) => normalizeCourseKey(a)),
                warnings,
              });
            }

            return { parsedCrf, globalPrefs, beforeCourses, updatePlans, addPlans };
          },
        );

        const freeTimes = (args.add_free_times ?? []).map((ft) =>
          /^free\b/i.test(ft.trim()) ? ft.trim() : `Free ${ft.trim()}`,
        );
        const subs = (args.add_substitutes ?? []).map((s) => normalizeCourseKey(s));

        const plan: CrfUpdatePlan = {
          kind: "crf_update",
          termCode,
          sessionLabel: inspection.parsedCrf.session || termCode,
          beforeCourses: inspection.beforeCourses,
          globalPreferences: args.global_preferences
            ? {
                modality: args.global_preferences.modality,
                scheduleGaps: args.global_preferences.schedule_gaps,
              }
            : undefined,
          addCourses: inspection.addPlans,
          updateCourses: inspection.updatePlans,
          addFreeTimes: freeTimes,
          addSubstitutes: subs,
        };

        const baselineHash = hashState({
          crf: inspection.parsedCrf,
          globalPrefs: {
            modality: inspection.globalPrefs.modality,
            scheduleGaps: inspection.globalPrefs.scheduleGaps,
          },
        });

        const diffLines: string[] = [];
        if (plan.globalPreferences?.modality) {
          diffLines.push(
            `Global Modality: "${inspection.globalPrefs.modality}" -> "${plan.globalPreferences.modality}"`,
          );
        }
        if (plan.globalPreferences?.scheduleGaps) {
          diffLines.push(
            `Global Schedule Gaps: "${inspection.globalPrefs.scheduleGaps}" -> "${plan.globalPreferences.scheduleGaps}"`,
          );
        }
        for (const u of plan.updateCourses) {
          const bits: string[] = [];
          if (u.sectionPrefCrnSections.length) bits.push(`prefer [${u.sectionPrefCrnSections.join(", ")}]`);
          if (u.instructionalMethod) bits.push(`method=${u.instructionalMethod}`);
          if (u.waitlist !== undefined) bits.push(`waitlist=${u.waitlist}`);
          if (u.alternatives?.length) bits.push(`alt=[${u.alternatives.join(", ")}]`);
          diffLines.push(`Update ${u.course} (Priority ${u.slotIndex}): ${bits.join("; ")}`);
        }
        for (const a of plan.addCourses) {
          const bits = [
            a.alternatives?.length ? `alt=[${a.alternatives.join(", ")}]` : "",
            a.sectionPrefCrnSections.length ? `prefer=[${a.sectionPrefCrnSections.join(", ")}]` : "",
            a.waitlist ? "waitlist=true" : "",
          ]
            .filter(Boolean)
            .join("; ");
          diffLines.push(`Add ${a.course} at Priority ${a.slotIndex}${bits ? ` (${bits})` : ""}`);
        }
        for (const ft of plan.addFreeTimes) {
          diffLines.push(`Add Free Time: "${ft}"`);
        }
        for (const s of plan.addSubstitutes) {
          diffLines.push(`Add Substitute: ${s}`);
        }

        const warnings = [
          ...plan.updateCourses.flatMap((u) => u.warnings),
          ...plan.addCourses.flatMap((a) => a.warnings),
        ];

        const { token, expiresAt } = confirmTokenStore.issue({
          kind: "crf_update",
          termCode,
          baselineHash,
          plan,
          summary: diffLines.join(" | "),
        });

        const writesEnabled = isUnitimeWritesEnabled();
        const out = [
          `DRY RUN PREVIEW (NO CHANGES SUBMITTED) — ${plan.sessionLabel}`,
          "",
          "--- BEFORE ---",
          ...formatCrfSummary(inspection.parsedCrf, inspection.globalPrefs),
          "",
          "--- PLANNED CHANGES ---",
          ...diffLines.map((l) => `  + ${l}`),
          ...(warnings.length ? ["", "Warnings:", ...warnings.map((w) => `  ! ${w}`)] : []),
          "",
          `Zero-Drop Guard: PASSED (all ${plan.beforeCourses.length} existing priority courses preserved)`,
          `confirm_token: ${token}`,
          `Expires At: ${new Date(expiresAt).toISOString()} (single-use, aborts automatically if UniTime state drifts)`,
          writesEnabled
            ? "Next: Review the diff above. To submit these exact changes, reply to confirm and run apply_course_requests with this confirm_token."
            : "Note: Server write gate is currently OFF (PURDUE_MCP_ALLOW_WRITES is not true), so apply_course_requests is disabled on this deployment.",
        ];
        return text(out.join("\n"));
      }),
  );

  server.registerTool(
    "apply_course_requests",
    {
      title: "Apply & submit a previewed UniTime CRF update (requires confirm_token)",
      description:
        "Guarded write tool. Refuses unless PURDUE_MCP_ALLOW_WRITES=true AND a valid, non-expired, single-use confirm_token from preview_course_requests matches the live UniTime state. Enforces zero-drop check before clicking Submit Requests.",
      inputSchema: {
        confirm_token: z
          .string()
          .min(8)
          .describe("Single-use confirm_token issued by preview_course_requests."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ confirm_token }): Promise<ToolResult> =>
      runWithEntraHandling("Purdue UniTime", async () => {
        if (!isUnitimeWritesEnabled()) {
          return text(
            "UniTime writes are disabled on this server (PURDUE_MCP_ALLOW_WRITES is not set to true). No changes were made.",
            true,
          );
        }

        const peeked = confirmTokenStore.peek<CrfUpdatePlan>(confirm_token);
        if (!peeked) {
          return text("Unknown or expired confirm_token. Run preview_course_requests first.", true);
        }
        if (peeked.kind !== "crf_update") {
          return text(`Token kind mismatch (${peeked.kind}); expected crf_update.`, true);
        }

        const plan = peeked.plan;
        const result = await openAuthenticatedUnitimePage(
          `${UNITIME_BASE}/requests?term=${encodeURIComponent(plan.termCode)}`,
          async (page) => {
            const crfRaw = await readCourseRequestsFromPage(page);
            if (!crfRaw.session && crfRaw.sessionPickerVisible) {
              throw new Error(
                `Course Requests (CRF) is closed for ${plan.termCode}; this term is now in Scheduling Assistant mode. Use apply_schedule_change instead.`,
              );
            }
            const parsedCrf = parseCourseRequestsData(crfRaw);
            const globalPrefs = await openAndReadPreferencesDialog(page);
            const currentHash = hashState({
              crf: parsedCrf,
              globalPrefs: {
                modality: globalPrefs.modality,
                scheduleGaps: globalPrefs.scheduleGaps,
              },
            });

            const consumed = confirmTokenStore.consume<CrfUpdatePlan>({
              token: confirm_token,
              kind: "crf_update",
              termCode: plan.termCode,
              currentBaselineHash: currentHash,
            });
            if (!consumed.ok) {
              throw new Error(consumed.reason);
            }

            if (plan.globalPreferences?.modality || plan.globalPreferences?.scheduleGaps) {
              await applyGlobalPreferencesOnPage(page, plan.globalPreferences);
            }

            for (const upd of plan.updateCourses) {
              if (upd.sectionPrefCrnSections.length || upd.instructionalMethod !== undefined || upd.selectionRequired !== undefined) {
                await filterAndInspectCourseFinder(page, upd.slotIndex, upd.course, {
                  applySelection: {
                    crnSections: upd.sectionPrefCrnSections,
                    instructionalMethod: upd.instructionalMethod,
                    selectionRequired: upd.selectionRequired,
                  },
                });
              }
              if (upd.waitlist !== undefined) {
                await setSlotWaitlistCheckbox(page, upd.slotIndex, upd.waitlist);
              }
              if (upd.alternatives?.length) {
                await setPriorityInputText(
                  page,
                  `First alternative to the priority ${upd.slotIndex}`,
                  upd.alternatives[0],
                );
              }
            }

            let curNext = parsedCrf.priorities.length + 1;
            for (const add of plan.addCourses) {
              const slotIdx = curNext++;
              await setPriorityInputText(page, `Priority ${slotIdx} course`, add.course);
              if (add.sectionPrefCrnSections.length || add.instructionalMethod !== undefined || add.selectionRequired !== undefined) {
                await filterAndInspectCourseFinder(page, slotIdx, add.course, {
                  applySelection: {
                    crnSections: add.sectionPrefCrnSections,
                    instructionalMethod: add.instructionalMethod,
                    selectionRequired: add.selectionRequired,
                  },
                });
              }
              if (add.waitlist !== undefined) {
                await setSlotWaitlistCheckbox(page, slotIdx, add.waitlist);
              }
              if (add.alternatives?.length) {
                await setPriorityInputText(
                  page,
                  `First alternative to the priority ${slotIdx}`,
                  add.alternatives[0],
                );
              }
            }

            for (const ft of plan.addFreeTimes) {
              const slotIdx = curNext++;
              await setPriorityInputText(page, `Priority ${slotIdx} course`, ft);
            }

            let subIdx = parsedCrf.substitutes.length + 1;
            for (const sub of plan.addSubstitutes) {
              await setPriorityInputText(page, `Priority ${subIdx} substitute`, sub);
              subIdx += 1;
            }

            const stagedRaw = await readCourseRequestsFromPage(page);
            const stagedParsed = parseCourseRequestsData(stagedRaw);
            const stagedCourses = stagedParsed.priorities
              .map((p) => extractCourseCode(p.primary))
              .filter((c): c is string => Boolean(c));
            const dropCheck = assertNoCourseDropped(plan.beforeCourses, stagedCourses);
            if (!dropCheck.ok) {
              throw new Error(
                `Aborted BEFORE submitting: staged CRF appeared to drop ${dropCheck.dropped.join(", ")}.`,
              );
            }

            const submitted = await page.evaluate(() => {
              const btn = [...document.querySelectorAll("button")].find(
                (b) => /^Submit Requests$/i.test(b.textContent?.trim() || "") && b.offsetParent !== null,
              );
              if (btn instanceof HTMLElement) {
                btn.click();
                return true;
              }
              return false;
            });
            if (!submitted) {
              throw new Error("Could not click 'Submit Requests' button on UniTime CRF page.");
            }

            await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
            await new Promise((r) => setTimeout(r, 800));

            const submitMessages = await page.evaluate(() => {
              const box = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
                (el) => (el as HTMLElement).offsetParent !== null,
              );
              if (box instanceof HTMLElement) {
                return (box.innerText || "").split("\n").map((l) => l.trim()).filter(Boolean);
              }
              return [];
            });

            await closeAnyVisibleDialog(page, false);
            const afterRaw = await readCourseRequestsFromPage(page);
            return { afterParsed: parseCourseRequestsData(afterRaw), submitMessages };
          },
        );

        invalidateUnitimeCache(plan.termCode);
        invalidateBannerAvailabilityCache(plan.termCode);
        const out = [
          `UniTime CRF Submitted — ${result.afterParsed.session || plan.termCode} · ${campusNowLabel()}`,
          ...(result.submitMessages.length
            ? ["", `UniTime Response: ${result.submitMessages.join(" | ")}`]
            : []),
          "",
          `Total Credits: ${result.afterParsed.totalCredits ?? "n/a"}`,
          ...result.afterParsed.priorities.map(
            (p) =>
              `  ${p.slot}: ${p.primary}${p.alternatives.length ? ` (Alt: ${p.alternatives.join(", ")})` : ""}${p.waitlist ? " [waitlist]" : ""}`,
          ),
        ];
        return text(out.join("\n"));
      }),
  );

  server.registerTool(
    "preview_schedule_change",
    {
      title: "Preview UniTime Scheduling Assistant add or atomic section swap (dry run)",
      description:
        "Strictly read-only dry run for adding a course or atomically swapping sections (professor/time) in UniTime Scheduling Assistant. Standalone drops are never supported. Checks open seats, time conflicts, and Banner restrictions, then returns a single-use confirm_token.",
      inputSchema: {
        term: z
          .string()
          .optional()
          .describe("UniTime code ('Spring2027PWL'), Banner term code ('202720'), or name ('Spring 2027')."),
        action: z
          .enum(["add_course", "swap_section"])
          .describe("Only 'add_course' or atomic 'swap_section' is permitted (never standalone drop)."),
        course: z.string().describe("Course code, e.g. 'CS 38100'."),
        preferred_crns: z
          .array(z.string())
          .optional()
          .describe("Target 5-digit CRNs to enroll/swap into, e.g. ['35051', '15139']."),
        preferred_professor: z
          .string()
          .optional()
          .describe("Optional professor name/last name to pick matching open section."),
        waitlist: z
          .boolean()
          .optional()
          .describe("Allow selecting a full section for waitlist if supported. Default false."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args): Promise<ToolResult> =>
      runWithEntraHandling("Purdue UniTime", async () => {
        const courseCode = extractCourseCode(args.course);
        if (!courseCode) {
          return text(`Invalid course code "${args.course}". Expected e.g. 'CS 38100'.`, true);
        }

        const { termCode } = await resolveUnitimeTerm(args.term, "sectioning");
        const liveSchedule = await openAuthenticatedUnitimePage(
          `${UNITIME_BASE}/sectioning?term=${encodeURIComponent(termCode)}`,
          async (page) => {
            const raw = await readUnitimeScheduleFromPage(page);
            return parseUnitimeScheduleRows(raw.rows, raw.session || termCode, raw.approvalsNote, raw.statusMessages);
          },
        );

        const enrolledCourses = [
          ...new Set(
            liveSchedule.classes
              .map((c) => extractCourseCode(`${c.subject} ${c.course}`))
              .filter((c): c is string => Boolean(c)),
          ),
        ];

        const alreadyEnrolled = enrolledCourses.includes(courseCode);
        if (args.action === "swap_section" && !alreadyEnrolled) {
          return text(
            `${courseCode} is not currently in your UniTime schedule for ${liveSchedule.session || termCode}, so swap_section cannot run. Enrolled: ${enrolledCourses.join(", ") || "none"}.`,
            true,
          );
        }
        if (args.action === "add_course" && alreadyEnrolled) {
          return text(
            `${courseCode} is already in your UniTime schedule. Use action='swap_section' instead of add_course.`,
            true,
          );
        }

        const [subj, num] = courseCode.split(" ");
        const bannerTermHint = termCode.replace(/(PWL|PIN)$/i, "").replace(/^(Spring|Fall|Summer|Winter)(\d{4})$/i, "$1 $2");
        const bannerRes = await fetchBannerCourseSections(subj, num, bannerTermHint, 60);
        const candidates = bannerRes.sections.filter(
          (s) => !/indianapolis/i.test(s.campusDescription ?? ""),
        );

        let chosenSections: BannerSection[] = [];
        if (args.preferred_crns?.length) {
          const wanted = new Set(args.preferred_crns.map((c) => c.trim()));
          chosenSections = candidates.filter((s) =>
            wanted.has((s.courseReferenceNumber ?? "").trim()),
          );
          const foundSet = new Set(chosenSections.map((s) => (s.courseReferenceNumber ?? "").trim()));
          const missingCrns = [...wanted].filter((c) => !foundSet.has(c));
          if (missingCrns.length) {
            return text(
              `CRN(s) ${missingCrns.join(", ")} not found in Banner for ${courseCode} (${bannerRes.term.name}).`,
              true,
            );
          }
        } else if (args.preferred_professor?.trim()) {
          const profLower = args.preferred_professor.trim().toLowerCase();
          chosenSections = candidates.filter((s) =>
            (s.faculty ?? []).some((f) => (f.displayName ?? "").toLowerCase().includes(profLower)),
          );
          if (!chosenSections.length) {
            return text(
              `No sections of ${courseCode} in ${bannerRes.term.name} matched professor "${args.preferred_professor}".`,
              true,
            );
          }
        } else {
          // Pick first open section per schedule type when no CRN/prof explicitly supplied.
          const seenTypes = new Set<string>();
          for (const sec of candidates) {
            const st = sec.scheduleTypeDescription ?? "Section";
            if (!seenTypes.has(st) && ((sec.seatsAvailable ?? 0) > 0 || args.waitlist)) {
              seenTypes.add(st);
              chosenSections.push(sec);
            }
          }
        }

        if (!chosenSections.length) {
          return text(`No matching sections found for ${courseCode}.`, true);
        }

        const seatProblems = chosenSections.filter(
          (s) => typeof s.seatsAvailable === "number" && s.seatsAvailable <= 0 && !args.waitlist,
        );
        if (seatProblems.length) {
          return text(
            `Target section(s) have 0 open seats (${seatProblems.map((s) => `CRN ${s.courseReferenceNumber}`).join(", ")}). Pass waitlist: true or pick an open CRN.`,
            true,
          );
        }

        // Check time conflicts against other enrolled courses.
        const otherClasses = liveSchedule.classes.filter(
          (c) =>
            args.action !== "swap_section" ||
            extractCourseCode(`${c.subject} ${c.course}`) !== courseCode,
        );
        const otherMeetings = otherClasses.flatMap(unitimeClassToMeetings);
        const targetMeetings = chosenSections.flatMap(bannerSectionsToMeetings);
        const hasConflict = sectionsConflict(otherMeetings, targetMeetings);

        const restrictionsNotes = await Promise.all(
          chosenSections.slice(0, 3).map(async (s) => {
            const crn = s.courseReferenceNumber ?? "";
            if (!crn) return "";
            const det = await fetchBannerSectionRestrictions(bannerRes.term.code, crn);
            return [
              det.restrictions && !/^No restriction/i.test(det.restrictions) ? `CRN ${crn} restrictions: ${det.restrictions}` : "",
              det.prerequisites && !/^No prerequisite/i.test(det.prerequisites) ? `CRN ${crn} prereqs: ${det.prerequisites}` : "",
            ]
              .filter(Boolean)
              .join("\n");
          }),
        );

        const targetCrns = chosenSections
          .map((s) => s.courseReferenceNumber ?? "")
          .filter(Boolean);
        const targetSummaries = chosenSections.map(summarizeLiveBannerSection);

        const plan: ScheduleChangePlan = {
          kind: "schedule_change",
          termCode,
          sessionLabel: liveSchedule.session || termCode,
          action: args.action,
          course: courseCode,
          targetCrns,
          targetSummaries,
          waitlist: Boolean(args.waitlist),
          beforeCourses: enrolledCourses,
        };

        const baselineHash = hashState(liveSchedule.classes);
        const { token, expiresAt } = confirmTokenStore.issue({
          kind: "schedule_change",
          termCode,
          baselineHash,
          plan,
          summary: `${args.action} ${courseCode} -> CRN ${targetCrns.join(", ")}`,
        });

        const writesEnabled = isUnitimeWritesEnabled();
        const out = [
          `DRY RUN PREVIEW (NO CHANGES SUBMITTED) — ${plan.sessionLabel}`,
          `Action: ${args.action === "swap_section" ? "Atomic Section Swap (no standalone drop)" : "Add Course"}`,
          `Course: ${courseCode}`,
          "",
          "Target Section(s):",
          ...targetSummaries.map((s) => `  + ${s}`),
          "",
          `Schedule Conflict Check: ${hasConflict ? "WARNING: time overlap with an existing enrolled class!" : "No conflicts detected against other enrolled courses."}`,
          ...(restrictionsNotes.filter(Boolean).length
            ? ["", "Banner Restrictions / Prerequisites:", ...restrictionsNotes.filter(Boolean).map((r) => `  ${r}`)]
            : []),
          "",
          `Currently Enrolled (${enrolledCourses.length}): ${enrolledCourses.join(", ") || "none"}`,
          `confirm_token: ${token}`,
          `Expires At: ${new Date(expiresAt).toISOString()} (single-use, anti-drift verified)`,
          writesEnabled
            ? "Next: To execute once your registration window is open, call apply_schedule_change with this confirm_token (and pin if required)."
            : "Note: Server write gate is currently OFF (PURDUE_MCP_ALLOW_WRITES is not true), so apply_schedule_change is disabled on this deployment.",
        ];
        return text(out.join("\n"));
      }),
  );

  server.registerTool(
    "apply_schedule_change",
    {
      title: "Apply & submit a previewed UniTime Scheduling Assistant add/swap (requires confirm_token)",
      description:
        "Guarded write tool. Refuses unless PURDUE_MCP_ALLOW_WRITES=true AND a valid single-use confirm_token matches live Scheduling Assistant state. Re-verifies zero courses were dropped before clicking Submit Schedule (rolls back via Current Registration otherwise).",
      inputSchema: {
        confirm_token: z
          .string()
          .min(8)
          .describe("Single-use confirm_token issued by preview_schedule_change."),
        pin: z
          .string()
          .optional()
          .describe("Numeric Registration PIN if your term/window requires it (never logged or echoed)."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ confirm_token, pin }): Promise<ToolResult> =>
      runWithEntraHandling("Purdue UniTime", async () => {
        if (!isUnitimeWritesEnabled()) {
          return text(
            "UniTime writes are disabled on this server (PURDUE_MCP_ALLOW_WRITES is not set to true). No changes were made.",
            true,
          );
        }

        const peeked = confirmTokenStore.peek<ScheduleChangePlan>(confirm_token);
        if (!peeked) {
          return text("Unknown or expired confirm_token. Run preview_schedule_change first.", true);
        }
        if (peeked.kind !== "schedule_change") {
          return text(`Token kind mismatch (${peeked.kind}); expected schedule_change.`, true);
        }

        const plan = peeked.plan;
        const result = await openAuthenticatedUnitimePage(
          `${UNITIME_BASE}/sectioning?term=${encodeURIComponent(plan.termCode)}`,
          async (page) => {
            const raw = await readUnitimeScheduleFromPage(page);
            const liveSchedule = parseUnitimeScheduleRows(
              raw.rows,
              raw.session || plan.termCode,
              raw.approvalsNote,
              raw.statusMessages,
            );
            const currentHash = hashState(liveSchedule.classes);
            const consumed = confirmTokenStore.consume<ScheduleChangePlan>({
              token: confirm_token,
              kind: "schedule_change",
              termCode: plan.termCode,
              currentBaselineHash: currentHash,
            });
            if (!consumed.ok) {
              throw new Error(consumed.reason);
            }

            if (plan.action === "add_course") {
              const clickedNew = await page.evaluate(() => {
                const btn = [...document.querySelectorAll("button")].find(
                  (b) => /^New Course$/i.test(b.textContent?.trim() || "") && !b.disabled && b.offsetParent !== null,
                );
                if (btn instanceof HTMLElement) {
                  btn.click();
                  return true;
                }
                return false;
              });
              if (!clickedNew) {
                throw new Error("UniTime 'New Course' button is unavailable or disabled for this session.");
              }
              await new Promise((r) => setTimeout(r, 900));

              const inpHandle = await page.evaluateHandle(() => {
                const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
                  (el) => (el as HTMLElement).offsetParent !== null,
                );
                return dlg?.querySelector('input[type="text"]') ?? null;
              });
              const el = inpHandle.asElement() as ElementHandle<HTMLInputElement> | null;
              if (el) {
                await clearAndTypeElement(page, el, plan.targetCrns[0] ?? plan.course);
                await new Promise((r) => setTimeout(r, 900));
                await page.keyboard.press("Enter");
                await new Promise((r) => setTimeout(r, 800));
              }
            } else {
              // swap_section: click existing course row to open section alternatives picker (atomic swap).
              const rowClicked = await page.evaluate((targetCourse) => {
                const [subj, num] = targetCourse.split(" ");
                for (const tr of document.querySelectorAll("tr")) {
                  const cells = [...tr.children].filter((c) => c.tagName === "TD");
                  const txt = cells.map((c) => (c.textContent ?? "").trim());
                  if (txt.includes(subj) && txt.includes(num)) {
                    (tr as HTMLElement).click();
                    return true;
                  }
                }
                return false;
              }, plan.course);
              if (!rowClicked) {
                throw new Error(`Could not open section swap dialog for ${plan.course}.`);
              }
              await new Promise((r) => setTimeout(r, 1200));
              await page.evaluate((crns) => {
                const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
                  (el) => (el as HTMLElement).offsetParent !== null,
                );
                if (!dlg) return;
                for (const crn of crns) {
                  const row = [...dlg.querySelectorAll("tr")].find((tr) =>
                    (tr.textContent ?? "").includes(crn),
                  );
                  if (row instanceof HTMLElement) {
                    row.click();
                    break;
                  }
                }
              }, plan.targetCrns);
              await new Promise((r) => setTimeout(r, 900));
            }

            // Re-verify zero previously enrolled courses disappeared before submitting.
            const stagedRaw = await readUnitimeScheduleFromPage(page);
            const stagedParsed = parseUnitimeScheduleRows(stagedRaw.rows, stagedRaw.session || plan.termCode);
            const stagedCourses = stagedParsed.classes.map((c) => `${c.subject} ${c.course}`);
            const dropCheck = assertNoCourseDropped(plan.beforeCourses, stagedCourses);
            if (!dropCheck.ok) {
              await page.evaluate(() => {
                const btn = [...document.querySelectorAll("button")].find((b) =>
                  /^Current Registration$/i.test(b.textContent?.trim() || ""),
                );
                if (btn instanceof HTMLElement) btn.click();
              });
              throw new Error(
                `Aborted & rolled back staged changes: previously enrolled course(s) missing (${dropCheck.dropped.join(", ")}).`,
              );
            }

            const clickedSubmit = await page.evaluate(() => {
              const btn = [...document.querySelectorAll("button")].find(
                (b) => /^Submit Schedule$/i.test(b.textContent?.trim() || "") && !b.disabled && b.offsetParent !== null,
              );
              if (btn instanceof HTMLElement) {
                btn.click();
                return true;
              }
              return false;
            });
            if (!clickedSubmit) {
              throw new Error("UniTime 'Submit Schedule' button is disabled or unavailable (check time ticket).");
            }
            await new Promise((r) => setTimeout(r, 1200));

            // Handle optional Registration PIN prompt without ever logging PIN.
            const pinNeeded = await page.evaluate(() => {
              const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
                (el) => (el as HTMLElement).offsetParent !== null,
              );
              return dlg ? /PIN/i.test(dlg.textContent ?? "") : false;
            });
            if (pinNeeded) {
              if (!pin?.trim()) {
                await closeAnyVisibleDialog(page, false);
                await page.evaluate(() => {
                  const btn = [...document.querySelectorAll("button")].find((b) =>
                    /^Current Registration$/i.test(b.textContent?.trim() || ""),
                  );
                  if (btn instanceof HTMLElement) btn.click();
                });
                throw new Error(
                  "UniTime requested a Registration PIN. Re-run preview_schedule_change and pass pin when calling apply_schedule_change.",
                );
              }
              const pinHandle = await page.evaluateHandle(() => {
                const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
                  (el) => (el as HTMLElement).offsetParent !== null,
                );
                return dlg?.querySelector('input[type="password"], input[type="text"]') ?? null;
              });
              const pinEl = pinHandle.asElement() as ElementHandle<HTMLInputElement> | null;
              if (pinEl) {
                await clearAndTypeElement(page, pinEl, pin.trim(), 10);
                await page.evaluate(() => {
                  const dlg = [...document.querySelectorAll(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel")].find(
                    (el) => (el as HTMLElement).offsetParent !== null,
                  );
                  const okBtn = dlg && [...dlg.querySelectorAll("button")].find((b) => /^(?:OK|Submit|Confirm)$/i.test(b.textContent?.trim() || ""));
                  if (okBtn instanceof HTMLElement) okBtn.click();
                });
                await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
              }
            }

            await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
            const afterRaw = await readUnitimeScheduleFromPage(page);
            return parseUnitimeScheduleRows(
              afterRaw.rows,
              afterRaw.session || plan.termCode,
              afterRaw.approvalsNote,
              afterRaw.statusMessages,
            );
          },
        );

        invalidateUnitimeCache(plan.termCode);
        invalidateBannerAvailabilityCache(plan.termCode);
        const out = [
          `UniTime Schedule Submitted — ${result.session || plan.termCode} · ${campusNowLabel()}`,
          `Confirmed Classes (${result.classes.length}):`,
          ...result.classes.map(
            (c) => `  ${c.subject} ${c.course} ${c.type} (${c.crnSection}) · ${c.days} ${c.start}${c.end ? `–${c.end}` : ""}`,
          ),
          ...(result.statusMessages.length ? ["", ...result.statusMessages] : []),
        ];
        return text(out.join("\n"));
      }),
  );
}
