import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Page } from "puppeteer-core";
import { cleanEnvValue, openBrowserSession } from "../lib/browser.js";
import {
  DEFAULT_ENTRA_SERVICES,
  ensureServiceSession,
  sanitizeUrlForLog,
} from "../lib/entra-auth.js";
import { getStorePaths } from "../lib/entra-store.js";
import { text, type ToolResult } from "../lib/result.js";
import { campusNowLabel } from "../lib/time.js";
import { runWithEntraHandling } from "./banner.js";

export const UNITIME_CONFIG = DEFAULT_ENTRA_SERVICES.unitime;

const UNITIME_BASE = "https://timetable.mypurdue.purdue.edu/Timetabling";
const CACHE_TTL_MS = 2 * 60 * 1000;

export interface UnitimeSession {
  year: string;
  term: string;
  campus: string;
  mode: string;
  code: string;
}

export interface UnitimeRequestItem {
  slot: string;
  primary: string;
  alternatives: string[];
  waitlist: boolean;
}

export interface ParsedCourseRequests {
  session: string;
  priorities: UnitimeRequestItem[];
  substitutes: string[];
  totalCredits?: string;
}

export interface ParsedAdvisorRecommendationRow {
  priority: string;
  course: string;
  title: string;
  credits: string;
  notes: string;
  alternatives: string[];
}

export interface ParsedAdvisorRecommendations {
  session?: string;
  items: ParsedAdvisorRecommendationRow[];
  totalCredits?: string;
  notes: string[];
  pin?: string;
  pinRedacted: boolean;
}

export interface UnitimeScheduleClass {
  subject: string;
  course: string;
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
  note: string;
  credit: string;
  gradeMode: string;
}

export interface ParsedUnitimeSchedule {
  session: string;
  classes: UnitimeScheduleClass[];
  approvalsNote: string[];
  statusMessages: string[];
}

const PLACEHOLDER_VALUE_RE =
  /^(?:Alternative to\b|Course with\b|Substitute request\b|Enter a course\b)/i;

function isRealCourseValue(raw: string | null | undefined): string {
  const s = (raw ?? "").trim();
  if (!s || PLACEHOLDER_VALUE_RE.test(s)) return "";
  return s;
}

function campusToCode(campus: string): string {
  const lower = campus.trim().toLowerCase();
  if (lower.includes("indianapolis")) return "PIN";
  if (lower.includes("west lafayette") || lower === "wl") return "PWL";
  const cleaned = campus.replace(/[^a-z0-9]/gi, "").toUpperCase();
  return cleaned.slice(0, 6) || "PWL";
}

/** Convert raw session modal rows into normalized UniTime session records. */
export function parseUnitimeSessions(
  rows: ReadonlyArray<{ year: string; term: string; campus: string; mode: string }>,
): UnitimeSession[] {
  const out: UnitimeSession[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const year = row.year.trim();
    const term = row.term.trim();
    const campus = row.campus.trim();
    const mode = row.mode.trim();
    if (!/^\d{4}$/.test(year) || !term) continue;
    const code = `${term.replace(/\s+/g, "")}${year}${campusToCode(campus)}`;
    const dedupeKey = `${code}|${mode}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ year, term, campus, mode, code });
  }
  return out;
}

/**
 * Normalize Banner codes (`202720`), human terms (`"Spring 2027"`), or UniTime
 * codes (`"Spring2027PWL"`). Defaults to the best West Lafayette session when omitted.
 */
export function normalizeUnitimeTerm(
  input?: string,
  sessions: readonly UnitimeSession[] = [],
  preferMode: "requests" | "sectioning" = "requests",
): string | null {
  const raw = input?.trim();
  if (raw) {
    if (/^(Spring|Fall|Summer|Winter)\d{4}[A-Z0-9]+$/i.test(raw)) {
      const m = raw.match(/^(Spring|Fall|Summer|Winter)(\d{4})([A-Z0-9]+)$/i)!;
      const cap = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
      return `${cap}${m[2]}${m[3].toUpperCase()}`;
    }

    const bannerMatch = raw.match(/^(\d{4})(10|13|20|30)$/);
    if (bannerMatch) {
      const bannerYear = Number(bannerMatch[1]);
      const suffix = bannerMatch[2];
      const map: Record<string, { term: string; year: number }> = {
        "10": { term: "Fall", year: bannerYear - 1 },
        "13": { term: "Winter", year: bannerYear - 1 },
        "20": { term: "Spring", year: bannerYear },
        "30": { term: "Summer", year: bannerYear },
      };
      const mapped = map[suffix];
      return `${mapped.term}${mapped.year}PWL`;
    }

    const human = raw.match(/\b(Spring|Fall|Summer|Winter)\s+(\d{4})\b/i);
    if (human) {
      const term = human[1][0].toUpperCase() + human[1].slice(1).toLowerCase();
      const year = human[2];
      const campusCode = /\bindianapolis|\bpin\b/i.test(raw) ? "PIN" : "PWL";
      return `${term}${year}${campusCode}`;
    }

    const lower = raw.toLowerCase();
    const matched = sessions.find(
      (s) =>
        s.code.toLowerCase() === lower ||
        `${s.term} ${s.year}`.toLowerCase() === lower ||
        `${s.term} ${s.year} ${s.campus}`.toLowerCase() === lower,
    );
    return matched ? matched.code : null;
  }

  if (sessions.length === 0) return null;
  const pwl = sessions.filter((s) => s.code.endsWith("PWL"));
  const pool = pwl.length ? pwl : sessions;
  const modeNeedle = preferMode === "requests" ? /course requests/i : /scheduling assistant/i;
  return (pool.find((s) => modeNeedle.test(s.mode)) ?? pool[0]).code;
}

export interface RawCourseRequestInputEntry {
  slotLabel: string;
  value: string;
  waitlist?: boolean;
}

export interface RawCourseRequestsDom {
  session: string;
  entries: RawCourseRequestInputEntry[];
  totalCredits?: string;
}

/** Parse priority rows, alternatives, substitutes, and credit totals from UniTime CRF DOM data. */
export function parseCourseRequestsData(raw: RawCourseRequestsDom): ParsedCourseRequests {
  const priorityMap = new Map<string, UnitimeRequestItem>();
  const substitutes: string[] = [];

  for (const entry of raw.entries) {
    const val = isRealCourseValue(entry.value);
    const label = entry.slotLabel.trim();

    if (/substitute/i.test(label)) {
      if (val) substitutes.push(val);
      continue;
    }

    const pMatch = label.match(/^(\d+)\.\s*Priority/i);
    if (pMatch) {
      const slot = `${pMatch[1]}. Priority`;
      const existing = priorityMap.get(slot);
      if (!existing) {
        priorityMap.set(slot, {
          slot,
          primary: val,
          alternatives: [],
          waitlist: Boolean(entry.waitlist),
        });
      } else {
        if (val && !existing.primary) existing.primary = val;
        if (entry.waitlist) existing.waitlist = true;
      }
      continue;
    }

    const aMatch = label.match(/^(\d+)\.\s*Alt(?:ernative)?/i);
    if (aMatch) {
      // Append alternative to the most recently opened priority group.
      const keys = [...priorityMap.keys()];
      const lastKey = keys[keys.length - 1];
      if (lastKey && val) {
        priorityMap.get(lastKey)!.alternatives.push(val);
      }
    }
  }

  const priorities = [...priorityMap.values()].filter(
    (p) => Boolean(p.primary) || p.alternatives.length > 0,
  );

  return {
    session: raw.session.trim(),
    priorities,
    substitutes,
    ...(raw.totalCredits ? { totalCredits: raw.totalCredits.trim() } : {}),
  };
}

/** Parse UniTime's Advisor Course Recommendations modal lines and redact PIN by default. */
export function parseAdvisorRecommendationsLines(
  rawLines: readonly string[],
  includePin = false,
  session?: string,
): ParsedAdvisorRecommendations {
  const items: ParsedAdvisorRecommendationRow[] = [];
  const notes: string[] = [];
  let totalCredits: string | undefined;
  let pin: string | undefined;
  let pinRedacted = false;
  let current: ParsedAdvisorRecommendationRow | null = null;
  let inFooterNotes = false;

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (
      !line ||
      /^Advisor Course Recommendations$/i.test(line) ||
      /^Priority\s+Course\s+Title\s+Credit\s+Notes$/i.test(line) ||
      /^(?:Apply)?Close$/i.test(line) ||
      /^Apply$/i.test(line)
    ) {
      continue;
    }

    const pinMatch = line.match(/^PIN:\s*(.+)$/i);
    if (pinMatch) {
      if (includePin) {
        pin = pinMatch[1].trim();
      } else {
        pinRedacted = true;
      }
      continue;
    }

    const totalMatch = line.match(/^Total Priority Credit Hours\s+(.+)$/i);
    if (totalMatch) {
      totalCredits = totalMatch[1].trim();
      current = null;
      inFooterNotes = true;
      continue;
    }

    if (/^Things to know next:$/i.test(line)) {
      current = null;
      inFooterNotes = true;
      continue;
    }

    const prioCols = line.split("\t").map((c) => c.trim());
    if (prioCols.length >= 2 && /^\d+\.\s*Priority$/i.test(prioCols[0])) {
      current = {
        priority: prioCols[0],
        course: prioCols[1] ?? "",
        title: prioCols[2] ?? "",
        credits: prioCols[3] ?? "",
        notes: prioCols.slice(4).join(" "),
        alternatives: [],
      };
      items.push(current);
      inFooterNotes = false;
      continue;
    }

    if (!inFooterNotes && current) {
      if (prioCols.length >= 2 && /^[A-Z]{2,6}\s+\d{3,5}[A-Z]?$/i.test(prioCols[0])) {
        current.alternatives.push(prioCols.filter(Boolean).join(" — "));
      } else if (!current.notes) {
        current.notes = line.replace(/\t+/g, " ");
      } else {
        current.notes = `${current.notes}; ${line.replace(/\t+/g, " ")}`;
      }
      continue;
    }

    notes.push(line.replace(/\t+/g, " "));
  }

  return {
    ...(session ? { session } : {}),
    items,
    ...(totalCredits ? { totalCredits } : {}),
    notes,
    ...(pin ? { pin } : {}),
    pinRedacted,
  };
}

/** Parse class rows from UniTime's Scheduling Assistant DOM table. */
export function parseUnitimeScheduleRows(
  rows: ReadonlyArray<string[]>,
  session: string,
  approvalsNote: readonly string[] = [],
  statusMessages: readonly string[] = [],
): ParsedUnitimeSchedule {
  const classes: UnitimeScheduleClass[] = [];
  for (const cells of rows) {
    const clean = cells.map((c) => c.replace(/\s+/g, " ").trim());
    if (clean.length < 6) continue;
    // Detect whether column 0 is Subject or Lock icon empty cell.
    const subjIdx = /^[A-Z]{2,6}$/.test(clean[0]) ? 0 : /^[A-Z]{2,6}$/.test(clean[1]) ? 1 : -1;
    if (subjIdx === -1) continue;
    const course = clean[subjIdx + 1] ?? "";
    if (!/^\d{3,5}/.test(course)) continue;

    const daysVal = clean[subjIdx + 5] ?? "";
    const isArranged = /arrange/i.test(daysVal);
    // UniTime merges Days/Start/End into one cell when "Arrange Hours" is set.
    const offset = isArranged ? -2 : 0;

    classes.push({
      subject: clean[subjIdx] ?? "",
      course,
      type: clean[subjIdx + 2] ?? "",
      crnSection: clean[subjIdx + 3] ?? "",
      avail: clean[subjIdx + 4] ?? "",
      days: daysVal,
      start: isArranged ? "" : (clean[subjIdx + 6] ?? ""),
      end: isArranged ? "" : (clean[subjIdx + 7] ?? ""),
      dates: clean[subjIdx + 8 + offset] ?? "",
      room: clean[subjIdx + 9 + offset] ?? "",
      instructor: clean[subjIdx + 10 + offset] ?? "",
      requires: clean[subjIdx + 11 + offset] ?? "",
      note: clean[subjIdx + 12 + offset] ?? "",
      credit: clean[subjIdx + 13 + offset] ?? "",
      gradeMode: clean[subjIdx + 14 + offset] ?? "",
    });
  }
  return {
    session: session.trim(),
    classes,
    approvalsNote: [...approvalsNote],
    statusMessages: [...statusMessages],
  };
}

let unitimeLock: Promise<void> = Promise.resolve();
async function withUnitimeLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = unitimeLock;
  let release!: () => void;
  unitimeLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

const unitimeCache = new Map<string, { value: string; expiresAt: number }>();

async function withUnitimeCache(key: string, fn: () => Promise<string>): Promise<string> {
  const hit = unitimeCache.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.value;
  }
  const value = await fn();
  unitimeCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}

function isEntraLoginUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "login.microsoftonline.com" || host === "login.microsoft.com" || host === "sso.purdue.edu";
  } catch {
    return false;
  }
}

async function openAuthenticatedUnitimePage<T>(
  targetUrl: string,
  fn: (page: Page) => Promise<T>,
): Promise<T> {
  return withUnitimeLock(async () => {
    let authSession = await ensureServiceSession(UNITIME_CONFIG);

    const runOnce = async (cached: typeof authSession): Promise<T> => {
      const { profileDir } = getStorePaths();
      const session = await openBrowserSession({
        headless: true,
        userDataDir: profileDir,
        timeoutMs: 35_000,
      });
      let page: Page | undefined;
      try {
        page = await session.browser.newPage();
        if (cleanEnvValue(process.env.PURDUE_ENTRA_PASSWORD)) {
          await page.evaluateOnNewDocument(() => {
            try {
              delete (window as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential;
            } catch {}
            try {
              Object.defineProperty(window, "PublicKeyCredential", { value: undefined, configurable: true });
            } catch {}
          });
        }
        if (cached.cookies.length > 0) {
          await page
            .setCookie(
              ...cached.cookies.map((c) => ({
                name: c.name,
                value: c.value,
                domain: c.domain,
                path: c.path || "/",
                secure: true,
                ...(typeof c.expires === "number" && c.expires > 0 ? { expires: c.expires } : {}),
              })),
            )
            .catch(() => {});
        }
        await page.setViewport({ width: 1280, height: 900 });
        await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 35_000 });

        const deadline = Date.now() + 18_000;
        let authStallStart = 0;
        while (Date.now() < deadline) {
          if (isEntraLoginUrl(page.url())) {
            if (!authStallStart) authStallStart = Date.now();
            // Allow automatic CAS/Entra SAML bounces up to 7s before forcing refresh.
            if (Date.now() - authStallStart > 7_000) {
              throw new Error(`NEEDS_REFRESH:${sanitizeUrlForLog(page.url())}`);
            }
            await new Promise((r) => setTimeout(r, 400));
            continue;
          }
          authStallStart = 0;
          const ready = await page
            .evaluate(() => {
              const txt = document.body?.innerText || "";
              return (
                /Select Academic Session/i.test(txt) ||
                /^Session:\s+/m.test(txt) ||
                /Course Requests|List of Classes|Student Scheduling Assistant/i.test(txt)
              );
            })
            .catch(() => false);
          if (ready) break;
          await new Promise((r) => setTimeout(r, 400));
        }

        // Wait briefly for GWT RPC data (requests or rows) to settle.
        await page.waitForNetworkIdle({ idleTime: 500, timeout: 4_000 }).catch(() => {});
        if (isEntraLoginUrl(page.url())) {
          throw new Error(`NEEDS_REFRESH:${sanitizeUrlForLog(page.url())}`);
        }
        return await fn(page);
      } finally {
        const timer = () => new Promise<void>((r) => setTimeout(r, 4_000));
        await Promise.race([page?.close().catch(() => {}), timer()]);
        await Promise.race([session.close().catch(() => {}), timer()]);
      }
    };

    try {
      return await runOnce(authSession);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("NEEDS_REFRESH:")) {
        authSession = await ensureServiceSession(UNITIME_CONFIG, { forceRefresh: true });
        return await runOnce(authSession);
      }
      throw err;
    }
  });
}

async function readUnitimeSessionsFromPage(page: Page): Promise<UnitimeSession[]> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const hasRows = await page
      .evaluate(() => /Select Academic Session/i.test(document.body?.innerText || ""))
      .catch(() => false);
    if (hasRows) break;
    // Click "Click here to change the session." if already inside a session.
    const clickedSwitch = await page
      .evaluate(() => {
        const el = [...document.querySelectorAll("a,div,span")].find((n) =>
          /Click here to change the session/i.test(n.textContent || ""),
        );
        if (el instanceof HTMLElement) {
          el.click();
          return true;
        }
        return false;
      })
      .catch(() => false);
    await new Promise((r) => setTimeout(r, clickedSwitch ? 700 : 400));
  }

  const rawRows = await page.evaluate(() => {
    const out: Array<{ year: string; term: string; campus: string; mode: string }> = [];
    for (const tr of document.querySelectorAll("tr")) {
      if (tr.querySelector("tr")) continue;
      const cells = [...tr.children]
        .filter((c) => c.tagName === "TD")
        .map((c) => c.textContent?.trim() ?? "");
      if (cells.length >= 4 && /^\d{4}$/.test(cells[0])) {
        out.push({ year: cells[0], term: cells[1], campus: cells[2], mode: cells[3] });
      }
    }
    return out;
  });
  return parseUnitimeSessions(rawRows);
}

async function resolveUnitimeTerm(
  input: string | undefined,
  preferMode: "requests" | "sectioning",
): Promise<{ termCode: string; sessions: UnitimeSession[] }> {
  const direct = input ? normalizeUnitimeTerm(input) : null;
  if (direct) return { termCode: direct, sessions: [] };

  const sessions = await openAuthenticatedUnitimePage(`${UNITIME_BASE}/requests`, readUnitimeSessionsFromPage);
  const picked = normalizeUnitimeTerm(input, sessions, preferMode);
  if (!picked) {
    throw new Error(`Unknown UniTime session "${input ?? ""}". Call unitime_sessions to list valid sessions.`);
  }
  return { termCode: picked, sessions };
}

function formatCourseRequests(parsed: ParsedCourseRequests): string {
  const out = [`UniTime Course Requests — ${parsed.session || "Unknown session"} · ${campusNowLabel()}`];
  if (parsed.totalCredits) {
    out.push(`Total Credit: ${parsed.totalCredits}`);
  }
  out.push("");

  if (parsed.priorities.length === 0) {
    out.push("No primary course requests entered for this session.");
  } else {
    for (const item of parsed.priorities) {
      const alts = item.alternatives.length ? ` (Alt: ${item.alternatives.join(", ")})` : "";
      const wl = item.waitlist ? " [waitlist]" : "";
      out.push(`${item.slot}: ${item.primary || "(empty)"}${alts}${wl}`);
    }
  }

  if (parsed.substitutes.length) {
    out.push("");
    out.push("Substitute Course Requests:");
    parsed.substitutes.forEach((sub, idx) => {
      out.push(`  ${idx + 1}. Substitute: ${sub}`);
    });
  }

  return out.join("\n");
}

function formatAdvisorRecommendations(parsed: ParsedAdvisorRecommendations): string {
  const out = [
    `UniTime Advisor Course Recommendations${parsed.session ? ` — ${parsed.session}` : ""} · ${campusNowLabel()}`,
  ];
  if (parsed.totalCredits) out.push(`Total Priority Credit Hours: ${parsed.totalCredits}`);
  if (parsed.pin) {
    out.push(`PIN: ${parsed.pin}`);
  } else if (parsed.pinRedacted) {
    out.push("PIN: [redacted] (pass include_pin: true to reveal)");
  }
  out.push("");

  if (parsed.items.length === 0) {
    out.push("No advisor course recommendations found for this session.");
  } else {
    for (const item of parsed.items) {
      const cr = item.credits ? ` (${item.credits} cr)` : "";
      const title = item.title ? ` — ${item.title}` : "";
      out.push(`${item.priority}: ${item.course}${title}${cr}`);
      if (item.alternatives.length) out.push(`  Alt: ${item.alternatives.join(", ")}`);
      if (item.notes) out.push(`  Note: ${item.notes}`);
    }
  }

  if (parsed.notes.length) {
    out.push("");
    out.push("Advisor Notes & Key Dates:");
    for (const n of parsed.notes) out.push(`  ${n}`);
  }

  return out.join("\n");
}

function formatUnitimeSchedule(parsed: ParsedUnitimeSchedule): string {
  const out = [`UniTime Class Schedule — ${parsed.session || "Unknown session"} · ${campusNowLabel()}`];
  out.push("");

  if (parsed.classes.length === 0) {
    out.push("No scheduled classes found in UniTime for this session.");
  } else {
    for (const cls of parsed.classes) {
      const cr = cls.credit ? ` · ${cls.credit} cr` : "";
      const gm = cls.gradeMode ? ` · ${cls.gradeMode}` : "";
      const timing =
        cls.days && cls.start
          ? `${cls.days} ${cls.start}${cls.end ? `–${cls.end}` : ""}`
          : cls.days || "Arrange Hours";
      const where = cls.room ? ` · ${cls.room}` : "";
      const dates = cls.dates ? ` (${cls.dates})` : "";
      out.push(`${cls.subject} ${cls.course} ${cls.type} (${cls.crnSection})${cr}${gm}`);
      out.push(`  ${timing}${where}${dates}`);
      if (cls.instructor) out.push(`  Instructor: ${cls.instructor}`);
      if (cls.requires || cls.note) {
        out.push(`  ${[cls.requires, cls.note].filter(Boolean).join(" · ")}`);
      }
    }
  }

  if (parsed.approvalsNote.length) {
    out.push("");
    out.push(`Approval Requests: ${parsed.approvalsNote.join(" ")}`);
  }
  if (parsed.statusMessages.length) {
    out.push("");
    out.push(...parsed.statusMessages);
  }

  return out.join("\n");
}

export function registerUnitime(server: McpServer): void {
  server.registerTool(
    "unitime_sessions",
    {
      title: "List available Purdue UniTime academic sessions",
      description:
        "Strictly read-only list of academic terms, campuses (West Lafayette / Indianapolis), and modes (Course Requests vs. Scheduling Assistant) available for your account in Purdue UniTime.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (): Promise<ToolResult> =>
      runWithEntraHandling("Purdue UniTime", async () => {
        const out = await withUnitimeCache("sessions", async () => {
          const sessions = await openAuthenticatedUnitimePage(
            `${UNITIME_BASE}/requests`,
            readUnitimeSessionsFromPage,
          );
          if (sessions.length === 0) return "No UniTime academic sessions returned.";
          return sessions
            .map((s) => `${s.code} — ${s.term} ${s.year} · ${s.campus} (${s.mode})`)
            .join("\n");
        });
        return text(out);
      }),
  );

  server.registerTool(
    "my_course_requests",
    {
      title: "My Purdue UniTime Course Request Form (CRF)",
      description:
        "Strictly read-only lookup of your submitted/saved UniTime Course Requests (priorities, alternatives, substitutes, waitlist toggles, and total credits) for an upcoming term such as Spring 2027. Never modifies or submits requests.",
      inputSchema: {
        term: z
          .string()
          .optional()
          .describe(
            "UniTime code ('Spring2027PWL'), Banner term code ('202720'), or name ('Spring 2027'). Defaults to your latest West Lafayette Course Requests session.",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ term }): Promise<ToolResult> =>
      runWithEntraHandling("Purdue UniTime", async () => {
        const { termCode } = await resolveUnitimeTerm(term, "requests");
        const out = await withUnitimeCache(`requests:${termCode}`, async () => {
          const dom = await openAuthenticatedUnitimePage(
            `${UNITIME_BASE}/requests?term=${encodeURIComponent(termCode)}`,
            async (page) => {
              // Wait up to 8s for Priority rows to populate if GWT finishes rendering lazily.
              const waitEnd = Date.now() + 8_000;
              while (Date.now() < waitEnd) {
                const count = await page
                  .evaluate(() => document.querySelectorAll("input[type=text]").length)
                  .catch(() => 0);
                if (count >= 4) break;
                await new Promise((r) => setTimeout(r, 350));
              }
              await new Promise((r) => setTimeout(r, 400));

              return page.evaluate((): RawCourseRequestsDom => {
                const bodyLines = (document.body?.innerText || "")
                  .split("\n")
                  .map((l) => l.trim())
                  .filter(Boolean);
                const sessionLine =
                  bodyLines.find((l) => /^Session:/i.test(l))?.replace(/^Session:\s*/i, "") ?? "";
                const creditLine = bodyLines
                  .find((l) => /^Total Credit:/i.test(l))
                  ?.replace(/^Total Credit:\s*/i, "");

                const entries: RawCourseRequestInputEntry[] = [];
                const inputs = [...document.querySelectorAll('input[type="text"]')].filter((el) => {
                  const rect = el.getBoundingClientRect();
                  return rect.width > 10 && rect.height > 5;
                }) as HTMLInputElement[];

                let inSubstitutes = false;
                let subIdx = 0;
                for (const inp of inputs) {
                  let label = "";
                  // Walk up up to 4 ancestor rows/panels to find the slot label ("1. Priority", "1. Alternative", "1. Substitute").
                  let cur: HTMLElement | null = inp.parentElement;
                  for (let depth = 0; depth < 6 && cur; depth++) {
                    const prev = cur.previousElementSibling;
                    if (prev) {
                      const prevText = (prev.textContent ?? "").replace(/\s+/g, " ").trim();
                      const m = prevText.match(/\b(\d+\.\s*(?:Priority|Alternative|Alt|Substitute))\b/i);
                      if (m) {
                        label = m[1];
                        break;
                      }
                    }
                    const ownText = (cur.textContent ?? "").replace(/\s+/g, " ").trim();
                    if (/Substitute Course Requests/i.test(ownText)) {
                      inSubstitutes = true;
                    }
                    const tr = cur.closest("tr");
                    if (tr && !tr.querySelector("table table")) {
                      const trText = (tr.cells?.[0]?.textContent ?? "").replace(/\s+/g, " ").trim();
                      const m2 = trText.match(/\b(\d+\.\s*(?:Priority|Alternative|Alt|Substitute))\b/i);
                      if (m2) {
                        label = m2[1];
                        break;
                      }
                    }
                    cur = cur.parentElement;
                  }

                  if (!label && inSubstitutes) {
                    subIdx += 1;
                    label = `${subIdx}. Substitute`;
                  }
                  if (/Substitute/i.test(label)) inSubstitutes = true;

                  const rowTr = inp.closest("tr");
                  const checkbox = rowTr?.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
                  entries.push({
                    slotLabel: label || `${entries.length + 1}. Slot`,
                    value: inp.value ?? "",
                    waitlist: Boolean(checkbox?.checked),
                  });
                }

                return { session: sessionLine, entries, totalCredits: creditLine };
              });
            },
          );
          return formatCourseRequests(parseCourseRequestsData(dom));
        });
        return text(out);
      }),
  );

  server.registerTool(
    "my_advisor_recommendations",
    {
      title: "My Purdue Advisor Course Recommendations",
      description:
        "Strictly read-only lookup of your Advisor Course Recommendations, notes, total recommended credit hours, and key registration dates from UniTime. Redacts registration PIN unless include_pin is true.",
      inputSchema: {
        term: z
          .string()
          .optional()
          .describe(
            "UniTime code ('Spring2027PWL'), Banner term code ('202720'), or name ('Spring 2027'). Defaults to your latest West Lafayette Course Requests session.",
          ),
        include_pin: z
          .boolean()
          .optional()
          .describe("Include your numeric registration PIN if present. Default false (redacted)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ term, include_pin }): Promise<ToolResult> =>
      runWithEntraHandling("Purdue UniTime", async () => {
        const showPin = Boolean(include_pin);
        const { termCode } = await resolveUnitimeTerm(term, "requests");
        const out = await withUnitimeCache(`advisor:${termCode}:${showPin ? "1" : "0"}`, async () => {
          const { session, lines } = await openAuthenticatedUnitimePage(
            `${UNITIME_BASE}/requests?term=${encodeURIComponent(termCode)}`,
            async (page) => {
              const sessionLabel = await page.evaluate(
                () =>
                  (document.body?.innerText || "")
                    .split("\n")
                    .find((l) => /^Session:\s*/i.test(l.trim()))
                    ?.replace(/^Session:\s*/i, "")
                    .trim() ?? "",
              );

              const clicked = await page.evaluate(() => {
                const btn = [...document.querySelectorAll("a,button,div[role=button],.gwt-TabBarItem,td")].find(
                  (e) => /^Advisor Recommendations$/i.test(e.textContent?.trim() || ""),
                );
                if (btn instanceof HTMLElement) {
                  btn.click();
                  return true;
                }
                return false;
              });
              if (!clicked) {
                return { session: sessionLabel, lines: [] as string[] };
              }

              const deadline = Date.now() + 8_000;
              let dialogLines: string[] = [];
              while (Date.now() < deadline) {
                dialogLines = await page.evaluate(() => {
                  const dlg = document.querySelector(".unitime-DialogBox, .gwt-DialogBox, .unitime-PopupPanel");
                  if (!(dlg instanceof HTMLElement)) return [];
                  return (dlg.innerText || "").split("\n").map((l) => l.trim()).filter(Boolean);
                });
                if (dialogLines.some((l) => /Advisor Course Recommendations|Priority/i.test(l))) break;
                await new Promise((r) => setTimeout(r, 350));
              }

              return { session: sessionLabel, lines: dialogLines };
            },
          );
          return formatAdvisorRecommendations(
            parseAdvisorRecommendationsLines(lines, showPin, session || termCode),
          );
        });
        return text(out);
      }),
  );

  server.registerTool(
    "my_unitime_schedule",
    {
      title: "My Purdue UniTime Scheduling Assistant schedule",
      description:
        "Strictly read-only lookup of your class schedule, CRNs, grade modes, meeting times, instructors, and approval requests in UniTime Scheduling Assistant.",
      inputSchema: {
        term: z
          .string()
          .optional()
          .describe(
            "UniTime code ('Fall2026PWL', 'Spring2027PWL'), Banner term code ('202710'), or name ('Fall 2026'). Defaults to your latest West Lafayette Scheduling Assistant session.",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ term }): Promise<ToolResult> =>
      runWithEntraHandling("Purdue UniTime", async () => {
        const { termCode } = await resolveUnitimeTerm(term, "sectioning");
        const out = await withUnitimeCache(`schedule:${termCode}`, async () => {
          const raw = await openAuthenticatedUnitimePage(
            `${UNITIME_BASE}/sectioning?term=${encodeURIComponent(termCode)}`,
            async (page) => {
              const deadline = Date.now() + 8_000;
              while (Date.now() < deadline) {
                const hasTable = await page
                  .evaluate(() => /List of Classes|Time Grid|Course Requests/i.test(document.body?.innerText || ""))
                  .catch(() => false);
                if (hasTable) break;
                await new Promise((r) => setTimeout(r, 350));
              }
              await new Promise((r) => setTimeout(r, 500));

              return page.evaluate(() => {
                const bodyLines = (document.body?.innerText || "")
                  .split("\n")
                  .map((l) => l.trim())
                  .filter(Boolean);
                const session =
                  bodyLines.find((l) => /^Session:/i.test(l))?.replace(/^Session:\s*/i, "") ?? "";

                const rows: string[][] = [];
                for (const tr of document.querySelectorAll("tr")) {
                  const cells = [...tr.children]
                    .filter((c) => c.tagName === "TD")
                    .map((c) => (c.textContent ?? "").replace(/\s+/g, " ").trim());
                  if (cells.length < 7) continue;
                  const sIdx = /^[A-Z]{2,6}$/.test(cells[0]) ? 0 : /^[A-Z]{2,6}$/.test(cells[1]) ? 1 : -1;
                  if (sIdx !== -1 && /^\d{3,5}/.test(cells[sIdx + 1] ?? "")) {
                    rows.push(cells);
                  }
                }

                const approvalsIdx = bodyLines.findIndex((l) => /^Approval Requests$/i.test(l));
                const approvalsNote =
                  approvalsIdx >= 0
                    ? bodyLines.slice(approvalsIdx + 1, approvalsIdx + 4).filter((l) => !/^Show /i.test(l))
                    : [];
                const statusMessages = bodyLines.filter((l) =>
                  /not available|no classes|schedules will be released|no academic session/i.test(l),
                );
                return { session, rows, approvalsNote, statusMessages };
              });
            },
          );
          return formatUnitimeSchedule(
            parseUnitimeScheduleRows(raw.rows, raw.session || termCode, raw.approvalsNote, raw.statusMessages),
          );
        });
        return text(out);
      }),
  );
}
