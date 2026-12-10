import { existsSync } from "node:fs";
import {
  browserFetchWithMeta,
  cleanEnvValue,
  openBrowserSession,
  type Cookie,
  type ElementHandle,
  type Page,
} from "./browser.js";
import {
  clearMfaCooldown,
  clearServiceSessions,
  extractEntraPersistentExpires,
  getEntraIdpCookies,
  getMfaCooldown,
  getServiceSession,
  getStorePaths,
  readEntraStore,
  saveServiceSession,
  setMfaCooldown,
  withAuthLock,
  type EntraStoreOptions,
  type StoredCookie,
} from "./entra-store.js";
import { currentTotpStep, generateTotp, normalizeTotpEnrollment, secondsUntilFreshCode } from "./totp.js";
import { recordCacheOutcome } from "./telemetry.js";

export type EntraServiceId = "banner" | "syllabus" | "unitime" | "selfservice";

export interface EntraServiceConfig {
  service: EntraServiceId;
  loginUrl: string;
  readyUrlMatch: RegExp;
  cookieDomains: string[];
  cookiePathPrefix?: string;
}

export interface EntraSession {
  service: EntraServiceId;
  cookieHeader: string;
  cookies: Array<{ name: string; value: string; domain: string; path: string; expires?: number }>;
  origin: string;
  capturedAt: string;
}

export type EntraAuthErrorCode =
  | "NOT_CONFIGURED"
  | "MFA_NUMBER_MATCH"
  | "COOLDOWN"
  | "AUTH_FAILED";

export class EntraAuthRequiredError extends Error {
  readonly code: EntraAuthErrorCode;
  readonly mfaNumber?: string;

  constructor(code: EntraAuthErrorCode, message: string, mfaNumber?: string) {
    super(message);
    this.name = "EntraAuthRequiredError";
    this.code = code;
    if (mfaNumber !== undefined) {
      this.mfaNumber = mfaNumber;
    }
  }
}

export const DEFAULT_ENTRA_SERVICES: Record<EntraServiceId, EntraServiceConfig> = {
  banner: {
    service: "banner",
    loginUrl: "https://apps.mypurdue.purdue.edu/StudentRegistrationSsb/ssb/registrationHistory/registrationHistory",
    readyUrlMatch: /apps\.mypurdue\.purdue\.edu\/StudentRegistrationSsb/i,
    cookieDomains: ["apps.mypurdue.purdue.edu", "mypurdue.purdue.edu"],
    cookiePathPrefix: "/StudentRegistrationSsb",
  },
  syllabus: {
    service: "syllabus",
    loginUrl: "https://purdue.simplesyllabus.com/en-US/syllabus-library",
    readyUrlMatch: /purdue\.simplesyllabus\.com/i,
    cookieDomains: ["purdue.simplesyllabus.com", "simplesyllabus.com"],
  },
  unitime: {
    service: "unitime",
    loginUrl: "https://timetable.mypurdue.purdue.edu/Timetabling/requests",
    readyUrlMatch: /timetable\.mypurdue\.purdue\.edu\/Timetabling/i,
    cookieDomains: ["timetable.mypurdue.purdue.edu", "mypurdue.purdue.edu"],
    cookiePathPrefix: "/Timetabling",
  },
  selfservice: {
    service: "selfservice",
    loginUrl: "https://apps.mypurdue.purdue.edu/StudentSelfService/ssb/studentProfile",
    readyUrlMatch: /apps\.mypurdue\.purdue\.edu\/StudentSelfService/i,
    cookieDomains: ["apps.mypurdue.purdue.edu", "mypurdue.purdue.edu"],
    cookiePathPrefix: "/StudentSelfService",
  },
};

const PLACEHOLDER_PASSWORD_RE =
  /^(?:your[-_]?password|placeholder|changeme|replace[-_]?me|none|null|undefined)$/i;

const AUTH_REDIRECT_RE =
  /login\.microsoftonline\.com|login\.microsoft\.com|experience\.elluciancloud\.com|\/auth(?:\/|$|\?)|\/login(?:\/|$|\?)/i;

const SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const FIELD_TIMEOUT_MS = 30_000;
const FIELD_POLL_MS = 250;
const NUMBER_MATCH_POLL_MS = 2_000;
const METHOD_SWITCH_SETTLE_MS = 500;
const CODE_FORM_WAIT_MS = 4_000;
const MAX_CODE_METHOD_CLICKS = 3;
const MAX_OTHER_METHOD_CLICKS = 2;
const MIN_CODE_LIFETIME_S = 5;
const MAX_MFA_CODE_ATTEMPTS = 3;
const AUTOMATIC_FALLBACK_MS = 30_000;
const HEADLESS_AUTH_WINDOW_MS = 45_000;
const MFA_APPROVAL_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 25_000;
const MAX_REDIRECTS = 5;

const EMAIL_SELECTORS = [
  'input[type="email"]',
  'input[name="loginfmt"]',
  'input[name="j_username"]',
  "input#signinid",
] as const;
const PASSWORD_SELECTORS = ['input[type="password"]', 'input[name="passwd"]'] as const;
const SUBMIT_SELECTORS = ["#idSIButton9", 'input[type="submit"]', 'button[type="submit"]'] as const;
const NUMBER_MATCH_SELECTOR = "#idRichContext_DisplaySign";
const PASSWORDLESS_NUMBER_SELECTOR = "#idRemoteNGC_DisplaySign";
const PASSWORDLESS_SWITCH_SELECTOR = "#idA_PWD_SwitchToPassword";
const PASSWORDLESS_APPROVAL_SELECTORS = [
  PASSWORDLESS_NUMBER_SELECTOR,
  "#idDiv_RemoteNGC_PollingDescription",
  PASSWORDLESS_SWITCH_SELECTOR,
] as const;
const MFA_CODE_SELECTORS = ["#idTxtBx_SAOTCC_OTC", 'input[name="otc"]'] as const;
const MFA_CODE_SUBMIT_SELECTORS = [
  "#idSubmit_SAOTCC_Continue",
  "#idSIButton9",
  'input[type="submit"]',
  'button[type="submit"]',
] as const;
const MFA_CODE_ERROR_SELECTORS = [
  "#idSpan_SAOTCC_Error_OTC",
  "#idDiv_SAOTCC_ErrorMsg_OTC",
  "#idDiv_SAOTCC_Error_OTC",
  '.alert-error[role="alert"]',
  '.error[role="alert"]',
] as const;
const ENTRA_COOKIE_DOMAINS = ["login.microsoftonline.com", "login.microsoft.com"] as const;
let lastSubmittedTotpStep: number | null = null;
const REMEMBER_MFA_SELECTORS = ["#idChkBx_SAOTCAS_TD", "#idChkBx_SAOTCC_TD"] as const;
const REMEMBER_MFA_LABEL = /don.t ask again/i;
const USE_PASSWORD_LABEL = /^use (?:my|your) password(?: instead)?$/i;
const ACCOUNT_LABEL_SELECTORS = ["#displayName", "#signInName", "#userDisplayName"] as const;
const CODE_METHOD_STEPS: ReadonlyArray<readonly [string, RegExp]> = [
  ["code", /use a verification code/i],
  [
    "other",
    /^(?:i can.t use my .+ right now|sign in another way|use a different verification option|other ways to sign in)$/i,
  ],
];

export interface EntraEnvConfig {
  username?: string;
  password?: string;
  totpUri?: string;
  rememberMfa: boolean;
  headless: boolean;
}

/** Normalize Purdue username to `@purdue.edu` UPN when bare career account is supplied. */
export function signInName(username: string): string {
  const trimmed = username.trim();
  return trimmed && !trimmed.includes("@") ? `${trimmed}@purdue.edu` : trimmed;
}

/** Pull the domain Microsoft named out of `"Do you trust <domain>?"` text. */
export function extractTrustDomain(text: string): string | null {
  const match = text.match(
    /do you trust\s+([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)/i,
  );
  return match ? match[1]!.toLowerCase() : null;
}

export function getEntraEnvConfig(
  env: NodeJS.ProcessEnv = process.env,
  explicitHeadless?: boolean,
): EntraEnvConfig {
  const username = cleanEnvValue(env.PURDUE_ENTRA_USERNAME);
  const rawPassword = env.PURDUE_ENTRA_PASSWORD;
  const trimmedPassword = rawPassword?.trim();
  const password =
    trimmedPassword && !PLACEHOLDER_PASSWORD_RE.test(trimmedPassword) ? rawPassword : undefined;

  const rawTotp = cleanEnvValue(env.PURDUE_ENTRA_TOTP_SECRET);
  const totpUri = rawTotp ? normalizeTotpEnrollment(rawTotp, username) : undefined;

  const rememberMfa = env.PURDUE_ENTRA_REMEMBER_MFA?.trim().toLowerCase() !== "false";

  let headless: boolean;
  if (explicitHeadless !== undefined) {
    headless = explicitHeadless;
  } else {
    const rawHeadless = env.PURDUE_ENTRA_HEADLESS?.trim().toLowerCase();
    if (rawHeadless === "true" || rawHeadless === "1") {
      headless = true;
    } else if (rawHeadless === "false" || rawHeadless === "0") {
      headless = false;
    } else {
      headless = Boolean(username && password && totpUri);
    }
  }

  return { username, password, totpUri, rememberMfa, headless };
}

export function domainMatches(cookieDomain: string, targetDomains: readonly string[]): boolean {
  const cd = cookieDomain.replace(/^\./, "").toLowerCase();
  if (!cd) return false;
  return targetDomains.some((td) => {
    const target = td.replace(/^\./, "").toLowerCase();
    return target === cd || target.endsWith(`.${cd}`);
  });
}

export function buildCookieHeader(cookies: ReadonlyArray<{ name: string; value: string }>): string {
  const byName = new Map<string, string>();
  for (const c of cookies) {
    if (c.name) byName.set(c.name, c.value);
  }
  return [...byName.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

export function sanitizeUrlForLog(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return raw.split(/[?#]/, 1)[0] || "unknown";
  }
}

export function isEllucianPortalUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.hostname.toLowerCase() !== "experience.elluciancloud.com") return false;
    const p = u.pathname.toLowerCase();
    if (!p.startsWith("/mypurdue")) return false;
    return p !== "/mypurdue/auth" && !p.startsWith("/mypurdue/auth/") && p !== "/mypurdue/idp-logout";
  } catch {
    return false;
  }
}

export function isAuthChallengeResponse(status: number, location: string | null): boolean {
  if (status === 401) return true;
  if (status >= 300 && status < 400 && location) {
    return AUTH_REDIRECT_RE.test(location);
  }
  return false;
}

function isSessionFresh(session: EntraSession, now = Date.now()): boolean {
  if (!session.cookieHeader || session.cookies.length === 0) return false;
  const capturedMs = Date.parse(session.capturedAt);
  if (!Number.isFinite(capturedMs) || now - capturedMs > SESSION_MAX_AGE_MS) {
    return false;
  }
  const nowSec = now / 1000;
  const hasAnyValidDatedCookie = session.cookies.some(
    (c) => typeof c.expires === "number" && c.expires > 0 && c.expires > nowSec + 30,
  );
  const allDatedExpired =
    session.cookies.some((c) => typeof c.expires === "number" && c.expires > 0) &&
    !hasAnyValidDatedCookie &&
    session.cookies.every((c) => typeof c.expires !== "number" || c.expires <= 0 || c.expires <= nowSec);
  return !allDatedExpired;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pageHostname(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isEntraHost(url: string): boolean {
  const host = pageHostname(url);
  return host === "login.microsoftonline.com" || host === "login.microsoft.com";
}

/**
 * Find the first strictly on-screen visible element matching `selectors`.
 * Rejects Microsoft Entra's `.moveOffScreen` decoy inputs (`left: -9999px`,
 * `width: 1px`, or `aria-hidden="true"`).
 */
async function findVisibleHandle(
  page: Page,
  selectors: readonly string[],
): Promise<ElementHandle<HTMLElement> | null> {
  try {
    const jsHandle = await page.evaluateHandle((sels: string[]) => {
      const isVisible = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          parseFloat(style.opacity || "1") <= 0
        ) {
          return false;
        }
        if (el.closest('[aria-hidden="true"]')) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 2 || rect.height <= 2) return false;
        if (rect.right <= 0 || rect.bottom <= 0) return false;
        if (rect.left >= window.innerWidth || rect.top >= window.innerHeight) return false;
        return true;
      };
      for (const sel of sels) {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisible(el)) return el;
        }
      }
      return null;
    }, [...selectors]);
    const el = jsHandle.asElement() as ElementHandle<HTMLElement> | null;
    if (!el) {
      await jsHandle.dispose().catch(() => {});
      return null;
    }
    return el;
  } catch {
    return null;
  }
}

async function anyVisible(page: Page, selectors: readonly string[]): Promise<boolean> {
  try {
    return await page.evaluate((sels: string[]) => {
      const isVisible = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          parseFloat(style.opacity || "1") <= 0
        ) {
          return false;
        }
        if (el.closest('[aria-hidden="true"]')) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 2 || rect.height <= 2) return false;
        if (rect.right <= 0 || rect.bottom <= 0) return false;
        if (rect.left >= window.innerWidth || rect.top >= window.innerHeight) return false;
        return true;
      };
      for (const sel of sels) {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisible(el)) return true;
        }
      }
      return false;
    }, [...selectors]);
  } catch {
    return false;
  }
}

async function readVisibleText(page: Page, selectors: readonly string[]): Promise<string | null> {
  try {
    return await page.evaluate((sels: string[]) => {
      const isVisible = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          parseFloat(style.opacity || "1") <= 0
        ) {
          return false;
        }
        if (el.closest('[aria-hidden="true"]')) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 2 || rect.height <= 2) return false;
        if (rect.right <= 0 || rect.bottom <= 0) return false;
        if (rect.left >= window.innerWidth || rect.top >= window.innerHeight) return false;
        return true;
      };
      for (const sel of sels) {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisible(el)) {
            const t = el.textContent?.trim() ?? "";
            if (t) return t;
          }
        }
      }
      return null;
    }, [...selectors]);
  } catch {
    return null;
  }
}

async function readVisibleTextMatching(page: Page, pattern: RegExp): Promise<string | null> {
  try {
    return await page.evaluate(
      ({ source, flags }: { source: string; flags: string }) => {
        const re = new RegExp(source, flags);
        const isVisible = (el: Element | null): el is HTMLElement => {
          if (!el || !(el instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(el);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            parseFloat(style.opacity || "1") <= 0
          ) {
            return false;
          }
          if (el.closest('[aria-hidden="true"]')) return false;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 2 || rect.height <= 2) return false;
          if (rect.right <= 0 || rect.bottom <= 0) return false;
          if (rect.left >= window.innerWidth || rect.top >= window.innerHeight) return false;
          return true;
        };
        for (const el of document.querySelectorAll('h1, h2, h3, div, p, span, label')) {
          if (!isVisible(el)) continue;
          if (el.children.length > 3) continue;
          const t = el.textContent?.trim() ?? "";
          if (re.test(t)) return t;
        }
        return null;
      },
      { source: pattern.source, flags: pattern.flags },
    );
  } catch {
    return null;
  }
}

async function findVisibleControlByText(
  page: Page,
  pattern: RegExp,
): Promise<ElementHandle<HTMLElement> | null> {
  try {
    const jsHandle = await page.evaluateHandle(
      ({ source, flags }: { source: string; flags: string }) => {
        const re = new RegExp(source, flags);
        const isVisible = (el: Element | null): el is HTMLElement => {
          if (!el || !(el instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(el);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            parseFloat(style.opacity || "1") <= 0
          ) {
            return false;
          }
          if (el.closest('[aria-hidden="true"]')) return false;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 2 || rect.height <= 2) return false;
          if (rect.right <= 0 || rect.bottom <= 0) return false;
          if (rect.left >= window.innerWidth || rect.top >= window.innerHeight) return false;
          return true;
        };
        const candidates = document.querySelectorAll(
          '[role="button"], [role="link"], button, a, div.table, div[data-value]',
        );
        for (const el of candidates) {
          if (!isVisible(el)) continue;
          const txt = el.textContent?.trim().replace(/\s+/g, " ") ?? "";
          if (re.test(txt)) return el;
        }
        return null;
      },
      { source: pattern.source, flags: pattern.flags },
    );
    const el = jsHandle.asElement() as ElementHandle<HTMLElement> | null;
    if (!el) {
      await jsHandle.dispose().catch(() => {});
      return null;
    }
    return el;
  } catch {
    return null;
  }
}

async function fillHandle(page: Page, handle: ElementHandle<HTMLElement>, value: string): Promise<void> {
  await handle.focus().catch(() => {});
  await handle.click().catch(() => {});
  await handle.evaluate((el) => {
    if ("select" in el && typeof (el as HTMLInputElement).select === "function") {
      (el as HTMLInputElement).select();
    }
  }).catch(() => {});
  await page.keyboard.press("Backspace").catch(() => {});
  await page.keyboard.type(value, { delay: 10 });
}

async function fillWhenReady(
  page: Page,
  selectors: readonly string[],
  value: string,
  timeoutMs = FIELD_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const handle = await findVisibleHandle(page, selectors);
    if (handle) {
      try {
        await fillHandle(page, handle, value);
        return true;
      } catch {
        // Retry if Entra navigated/re-rendered mid-fill.
      } finally {
        await handle.dispose().catch(() => {});
      }
    }
    await sleep(FIELD_POLL_MS);
  }
  return false;
}

async function clickWhenReady(
  page: Page,
  selectors: readonly string[],
  timeoutMs = FIELD_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const handle = await findVisibleHandle(page, selectors);
    if (handle) {
      try {
        // Entra often detaches the button right as navigation starts.
        await handle.click().catch(() => {});
        return true;
      } finally {
        await handle.dispose().catch(() => {});
      }
    }
    await sleep(FIELD_POLL_MS);
  }
  return false;
}

/** True only when a strictly visible password field survives two checks 250ms apart. */
async function hasCoVisiblePassword(page: Page): Promise<boolean> {
  if (!(await anyVisible(page, PASSWORD_SELECTORS))) return false;
  await sleep(FIELD_POLL_MS);
  return anyVisible(page, PASSWORD_SELECTORS);
}

async function isPasswordOnlyPage(page: Page): Promise<boolean> {
  return (await hasCoVisiblePassword(page)) && !(await anyVisible(page, EMAIL_SELECTORS));
}

async function hasPostCredentialChallenge(page: Page): Promise<boolean> {
  return anyVisible(page, [
    NUMBER_MATCH_SELECTOR,
    "#idDiv_SAOTCAS_Title",
    "#idDiv_SAOTCC_Title",
    "#KmsiCheckboxField",
    ...MFA_CODE_SELECTORS,
    ...PASSWORDLESS_APPROVAL_SELECTORS,
  ]);
}

async function getPageSummary(page: Page): Promise<{ url: string; heading: string; title: string }> {
  try {
    return await page.evaluate(() => {
      const isVisible = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          parseFloat(style.opacity || "1") <= 0
        ) {
          return false;
        }
        if (el.closest('[aria-hidden="true"]')) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 2 && rect.height > 2;
      };
      let heading = "";
      for (const el of document.querySelectorAll('h1, h2, [role="heading"], .row.title')) {
        if (isVisible(el)) {
          heading = (el.textContent?.trim() ?? "").replace(/\s+/g, " ").slice(0, 100);
          if (heading) break;
        }
      }
      return {
        url: window.location.href,
        heading,
        title: document.title.trim(),
      };
    });
  } catch {
    return { url: page.url(), heading: "", title: "" };
  }
}

async function collectAllBrowserCookies(page: Page, _config: EntraServiceConfig): Promise<Cookie[]> {
  return page.context().cookies();
}

export function pathMatches(cookiePath: string, pathPrefix?: string): boolean {
  if (!pathPrefix) return true;
  const normCookie = (cookiePath || "/").replace(/\/+$/, "") || "/";
  const normPrefix = pathPrefix.replace(/\/+$/, "") || "/";
  return normCookie === "/" || normCookie === normPrefix || normCookie.startsWith(`${normPrefix}/`);
}

export function toStoredCookies(
  allCookies: ReadonlyArray<{ name: string; value: string; domain: string; path: string; expires?: number }>,
  cookieDomains: readonly string[],
  cookiePathPrefix?: string,
): StoredCookie[] {
  const seen = new Set<string>();
  const out: StoredCookie[] = [];
  for (const c of allCookies) {
    if (!domainMatches(c.domain, cookieDomains)) continue;
    if (!pathMatches(c.path, cookiePathPrefix)) continue;
    const key = `${c.name}\0${c.domain}\0${c.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      ...(typeof c.expires === "number" && c.expires > 0 ? { expires: c.expires } : {}),
    });
  }
  return out;
}

function extractEntraIdpCookies(allCookies: ReadonlyArray<Cookie>): StoredCookie[] {
  const seen = new Set<string>();
  const out: StoredCookie[] = [];
  for (const c of allCookies) {
    if (!domainMatches(c.domain, ENTRA_COOKIE_DOMAINS)) continue;
    const key = `${c.name}\0${c.domain}\0${c.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      ...(typeof c.expires === "number" && c.expires > 0 ? { expires: c.expires } : {}),
      ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
      ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
      ...(c.sameSite === "Strict" || c.sameSite === "Lax" || c.sameSite === "None"
        ? { sameSite: c.sameSite }
        : {}),
    });
  }
  return out;
}

async function tryFinishServiceSession(
  page: Page,
  config: EntraServiceConfig,
  say: (msg: string) => void,
  storeOpts?: EntraStoreOptions,
): Promise<EntraSession | null> {
  const currentUrl = page.url();
  if (!config.readyUrlMatch.test(currentUrl) || isEntraHost(currentUrl)) {
    return null;
  }
  await page.waitForLoadState("networkidle", { timeout: 4_000 }).catch(() => {});
  const settledUrl = page.url();
  if (!config.readyUrlMatch.test(settledUrl) || isEntraHost(settledUrl)) {
    return null;
  }
  const allCookies = await collectAllBrowserCookies(page, config);
  const serviceCookies = toStoredCookies(allCookies, config.cookieDomains, config.cookiePathPrefix);
  const cookieHeader = buildCookieHeader(serviceCookies);
  if (serviceCookies.length === 0 || !cookieHeader) return null;

  const persistentExpires = extractEntraPersistentExpires(allCookies);
  const entraCookies = extractEntraIdpCookies(allCookies);
  const result: EntraSession = {
    service: config.service,
    cookieHeader,
    cookies: serviceCookies,
    origin: new URL(settledUrl).origin,
    capturedAt: new Date().toISOString(),
  };
  saveServiceSession(
    result,
    persistentExpires,
    storeOpts,
    entraCookies.length ? entraCookies : undefined,
  );
  say(`entra: ${config.service} authenticated (${serviceCookies.length} cookies)`);
  return result;
}

async function handleAccountPickerIfPresent(page: Page, expectedEmail?: string): Promise<boolean> {
  if (!expectedEmail) return false;
  if (await anyVisible(page, EMAIL_SELECTORS) || (await anyVisible(page, PASSWORD_SELECTORS))) {
    return false;
  }
  try {
    const clicked = await page.evaluate((targetEmail: string) => {
      const isVisible = (el: Element | null): el is HTMLElement => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 2 && rect.height > 2;
      };
      const tiles = [...document.querySelectorAll("div[data-test-id]")].filter(isVisible);
      if (tiles.length === 0) return false;
      const match = tiles.find(
        (t) => (t.getAttribute("data-test-id") ?? "").toLowerCase() === targetEmail.toLowerCase(),
      );
      if (match) {
        match.click();
        return true;
      }
      const other = document.querySelector("#otherTile");
      if (isVisible(other)) {
        other.click();
        return true;
      }
      return false;
    }, expectedEmail);
    if (clicked) {
      await sleep(500);
    }
    return clicked;
  } catch {
    return false;
  }
}

async function assertExpectedMicrosoftAccount(page: Page, expectedEmail?: string): Promise<void> {
  if (!isEntraHost(page.url()) || !expectedEmail) {
    throw new EntraAuthRequiredError(
      "AUTH_FAILED",
      "Automatic code entry requires Microsoft's own sign-in page and a configured account.",
    );
  }
  const normalizedExpected = expectedEmail.toLowerCase();
  const shownText = await readVisibleText(page, ACCOUNT_LABEL_SELECTORS);
  const shown = shownText?.match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i)?.[0]?.toLowerCase();
  if (shown && shown !== normalizedExpected) {
    throw new EntraAuthRequiredError(
      "AUTH_FAILED",
      "Microsoft is showing another account. Automatic code entry stopped.",
    );
  }
}

async function rememberMfaDevice(
  page: Page,
  rememberMfa: boolean,
  recorded: { done: boolean },
): Promise<void> {
  if (recorded.done || !rememberMfa) return;
  if (!isEntraHost(page.url())) return;

  try {
    const ticked = await page.evaluate(
      ({ sels, labelSource, labelFlags }: { sels: string[]; labelSource: string; labelFlags: string }) => {
        const isVisible = (el: Element | null): el is HTMLElement => {
          if (!el || !(el instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden") return false;
          if (el.closest('[aria-hidden="true"]')) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 2 && rect.height > 2;
        };
        for (const sel of sels) {
          for (const el of document.querySelectorAll(sel)) {
            if (isVisible(el) && el instanceof HTMLInputElement) {
              if (!el.checked) el.click();
              return true;
            }
          }
        }
        const re = new RegExp(labelSource, labelFlags);
        for (const label of document.querySelectorAll("label")) {
          if (!isVisible(label)) continue;
          if (!re.test(label.textContent ?? "")) continue;
          const forId = label.getAttribute("for");
          const input = forId
            ? (document.getElementById(forId) as HTMLInputElement | null)
            : (label.querySelector('input[type="checkbox"]') as HTMLInputElement | null);
          if (input) {
            if (!input.checked) input.click();
            return true;
          }
        }
        return false;
      },
      {
        sels: [...REMEMBER_MFA_SELECTORS],
        labelSource: REMEMBER_MFA_LABEL.source,
        labelFlags: REMEMBER_MFA_LABEL.flags,
      },
    );
    if (ticked) recorded.done = true;
  } catch {
    // Non-fatal nicety.
  }
}

async function readNumberMatch(page: Page): Promise<string | null> {
  for (const selector of [NUMBER_MATCH_SELECTOR, PASSWORDLESS_NUMBER_SELECTOR]) {
    const raw = await readVisibleText(page, [selector]);
    const trimmed = raw?.trim();
    if (trimmed && /^\d{1,3}$/.test(trimmed)) return trimmed;
  }
  return null;
}

async function clickProvenKmsi(
  page: Page,
  rememberMfa: boolean,
  say: (msg: string) => void,
): Promise<boolean> {
  if (!isEntraHost(page.url())) return false;
  const proven =
    (await anyVisible(page, ["#KmsiCheckboxField"])) ||
    Boolean(await readVisibleTextMatching(page, /^stay signed in\?$/i));
  if (!proven) return false;

  say("entra: completing Stay signed in prompt");
  if (rememberMfa) {
    await page
      .evaluate(() => {
        const box = document.querySelector("#KmsiCheckboxField") as HTMLInputElement | null;
        if (box && !box.checked) box.click();
      })
      .catch(() => {});
  } else {
    const noBtn = await findVisibleHandle(page, ["#idBtn_Back"]);
    if (noBtn) {
      try {
        await noBtn.click().catch(() => {});
        return true;
      } finally {
        await noBtn.dispose().catch(() => {});
      }
    }
  }

  const yesBtn =
    (await findVisibleHandle(page, SUBMIT_SELECTORS)) ??
    (await findVisibleControlByText(page, /^yes$/i));
  if (!yesBtn) return false;
  try {
    await yesBtn.click().catch(() => {});
    return true;
  } finally {
    await yesBtn.dispose().catch(() => {});
  }
}

async function clickTrustPrompt(
  page: Page,
  expectedEmail: string | undefined,
  say: (msg: string) => void,
): Promise<boolean> {
  if (!isEntraHost(page.url())) return false;
  const promptText = await readVisibleTextMatching(page, /do you trust/i);
  if (!promptText) return false;

  const promptDomain = extractTrustDomain(promptText);
  const at = expectedEmail?.lastIndexOf("@") ?? -1;
  const expectedDomain = at !== -1 && expectedEmail ? expectedEmail.slice(at + 1).toLowerCase() : "purdue.edu";
  if (!promptDomain || promptDomain !== expectedDomain) {
    say(`entra: domain-trust prompt "${promptDomain ?? "unknown"}" did not match ${expectedDomain}; skipping`);
    return false;
  }

  const cont =
    (await findVisibleControlByText(page, /^continue$/i)) ??
    (await findVisibleHandle(page, SUBMIT_SELECTORS));
  if (!cont) return false;
  try {
    await cont.click().catch(() => {});
    say(`entra: confirmed domain trust for ${promptDomain}`);
    return true;
  } finally {
    await cont.dispose().catch(() => {});
  }
}

/**
 * Phase 1 (modeled on `PurdueSSOFlow.enterCredentials` in brightspace-mcp-server):
 * fills email (if not already on a password-only page) and either fills a co-visible
 * password or transitions cleanly once password / passwordless / MFA / KMSI appears.
 */
async function enterCredentials(
  page: Page,
  config: EntraServiceConfig,
  envCfg: EntraEnvConfig,
  say: (msg: string) => void,
): Promise<boolean> {
  if (!envCfg.username || !envCfg.password) return false;

  const expectedEmail = signInName(envCfg.username);
  if (!(await isPasswordOnlyPage(page))) {
    say("entra: submitting username");
    const filledEmail = await fillWhenReady(page, EMAIL_SELECTORS, expectedEmail);
    if (!filledEmail) {
      return false;
    }

    if (await hasCoVisiblePassword(page)) {
      say("entra: submitting password");
      if (await fillWhenReady(page, PASSWORD_SELECTORS, envCfg.password, 5_000)) {
        await clickWhenReady(page, SUBMIT_SELECTORS, 5_000);
        await sleep(1_000);
        return true;
      }
      return false;
    }

    await clickWhenReady(page, SUBMIT_SELECTORS, 10_000);

    // Wait up to FIELD_TIMEOUT_MS for password, "Choose a way to sign in" ("Use my password"), MFA/KMSI, or portal redirect.
    const waitDeadline = Date.now() + FIELD_TIMEOUT_MS;
    let clickedUsePassword = false;
    while (Date.now() < waitDeadline) {
      if (config.readyUrlMatch.test(page.url()) && !isEntraHost(page.url())) {
        return false;
      }
      if ((config.service === "banner" || config.service === "selfservice") && isEllucianPortalUrl(page.url())) {
        return false;
      }
      const userErr = await readVisibleText(page, ["#usernameError"]);
      if (userErr) {
        throw new EntraAuthRequiredError("AUTH_FAILED", `Entra sign-in failed: ${userErr}`);
      }
      if (!clickedUsePassword) {
        const usePwdBtn =
          (await findVisibleHandle(page, [PASSWORDLESS_SWITCH_SELECTOR])) ??
          (await findVisibleControlByText(page, USE_PASSWORD_LABEL));
        if (usePwdBtn) {
          clickedUsePassword = true;
          say('entra: selecting "Use my password"');
          try {
            await usePwdBtn.click().catch(() => {});
          } finally {
            await usePwdBtn.dispose().catch(() => {});
          }
          await sleep(METHOD_SWITCH_SETTLE_MS);
          continue;
        }
      }
      if (await anyVisible(page, PASSWORD_SELECTORS)) {
        break;
      }
      if (!clickedUsePassword && (await anyVisible(page, [PASSWORDLESS_NUMBER_SELECTOR, "#idDiv_RemoteNGC_PollingDescription"]))) {
        return false;
      }
      if (await hasPostCredentialChallenge(page)) {
        return false;
      }
      await sleep(FIELD_POLL_MS);
    }
  }

  if (await anyVisible(page, PASSWORD_SELECTORS)) {
    say("entra: submitting password");
    if (await fillWhenReady(page, PASSWORD_SELECTORS, envCfg.password, 10_000)) {
      await clickWhenReady(page, SUBMIT_SELECTORS, 10_000);
      await sleep(1_000);
      return true;
    }
  }
  return false;
}

/** True when submitting a TOTP code now should wait for the next time step (retry, expiring, or already used). */
export function needsFreshTotpStep(
  currentStep: number,
  lastSubmittedStep: number | null,
  remainingSec: number,
  isRetry: boolean,
  minLifetimeSec = MIN_CODE_LIFETIME_S,
): boolean {
  return (
    isRetry ||
    remainingSec < minLifetimeSec ||
    (lastSubmittedStep !== null && currentStep === lastSubmittedStep)
  );
}

export type MfaMethodStep = "code" | "other";

export interface MfaMethodSelectionState {
  codeClicks: number;
  otherClicks: number;
}

/**
 * Choose the next MFA method-switch control to click when the TOTP input is not visible.
 * Once `"code"` has been clicked, never fall through to `"other"` (which aborts or leaves
 * the verification-code flow); only retry `"code"` up to `maxCodeClicks` if still offered.
 */
export function chooseMfaMethodStep(
  visible: { hasCodeOption: boolean; hasOtherOption: boolean },
  state: Readonly<MfaMethodSelectionState>,
  limits: { maxCodeClicks?: number; maxOtherClicks?: number } = {},
): MfaMethodStep | null {
  const maxCodeClicks = limits.maxCodeClicks ?? MAX_CODE_METHOD_CLICKS;
  const maxOtherClicks = limits.maxOtherClicks ?? MAX_OTHER_METHOD_CLICKS;
  if (visible.hasCodeOption) {
    return state.codeClicks < maxCodeClicks ? "code" : null;
  }
  if (state.codeClicks > 0) {
    return null;
  }
  if (visible.hasOtherOption && state.otherClicks < maxOtherClicks) {
    return "other";
  }
  return null;
}

async function findCodeMethodControl(page: Page): Promise<ElementHandle<HTMLElement> | null> {
  return (
    (await findVisibleHandle(page, ['[data-value="PhoneAppOTP"]'])) ??
    (await findVisibleControlByText(page, CODE_METHOD_STEPS[0]![1]))
  );
}

async function findOtherMethodControl(page: Page): Promise<ElementHandle<HTMLElement> | null> {
  return (
    (await findVisibleHandle(page, ["#signInAnotherWay"])) ??
    (await findVisibleControlByText(page, CODE_METHOD_STEPS[1]![1]))
  );
}

async function selectCodeMethod(
  page: Page,
  state: MfaMethodSelectionState,
  expectedEmail: string | undefined,
  say: (msg: string) => void,
): Promise<"codeForm" | "clicked" | "noSwitch"> {
  if (await anyVisible(page, MFA_CODE_SELECTORS)) return "codeForm";
  await assertExpectedMicrosoftAccount(page, expectedEmail);

  let codeControl: ElementHandle<HTMLElement> | null = null;
  let otherControl: ElementHandle<HTMLElement> | null = null;
  try {
    codeControl = await findCodeMethodControl(page);
    otherControl = !codeControl && state.codeClicks === 0 ? await findOtherMethodControl(page) : null;
    const step = chooseMfaMethodStep(
      { hasCodeOption: Boolean(codeControl), hasOtherOption: Boolean(otherControl) },
      state,
    );
    if (!step) return "noSwitch";

    if (step === "code") {
      state.codeClicks += 1;
      say(
        state.codeClicks > 1
          ? `entra: selecting MFA option (code, attempt ${state.codeClicks})`
          : "entra: selecting MFA option (code)",
      );
      await codeControl!.click().catch(() => {});
      const waitDeadline = Date.now() + CODE_FORM_WAIT_MS;
      while (Date.now() < waitDeadline) {
        if (await anyVisible(page, MFA_CODE_SELECTORS)) return "codeForm";
        await sleep(FIELD_POLL_MS);
      }
      return "clicked";
    }

    state.otherClicks += 1;
    say("entra: selecting MFA option (other)");
    await otherControl!.click().catch(() => {});
    const waitDeadline = Date.now() + CODE_FORM_WAIT_MS;
    while (Date.now() < waitDeadline) {
      if (await anyVisible(page, MFA_CODE_SELECTORS)) return "codeForm";
      const readyCode = await findCodeMethodControl(page);
      if (readyCode) {
        await readyCode.dispose().catch(() => {});
        return "clicked";
      }
      await sleep(FIELD_POLL_MS);
    }
    return "clicked";
  } finally {
    await codeControl?.dispose().catch(() => {});
    await otherControl?.dispose().catch(() => {});
  }
}

async function performInteractiveOrHeadlessLogin(
  config: EntraServiceConfig,
  envCfg: EntraEnvConfig,
  opts: {
    onStatus?: (msg: string) => void;
    storeOpts?: EntraStoreOptions;
  },
): Promise<EntraSession> {
  const say = opts.onStatus ?? ((msg: string) => console.error(msg));
  const { profileDir } = getStorePaths(opts.storeOpts);
  const expectedEmail = envCfg.username ? signInName(envCfg.username) : undefined;
  const session = await openBrowserSession({
    headless: envCfg.headless,
    userDataDir: profileDir,
    timeoutMs: 45_000,
    onStatus: say,
  });

  let page: Page | undefined;
  try {
    if (session.engine === "cdp") {
      const cachedIdpCookies = getEntraIdpCookies(opts.storeOpts);
      if (cachedIdpCookies.length > 0) {
        await session.context
          .addCookies(
            cachedIdpCookies.map((c) => ({
              name: c.name,
              value: c.value,
              domain: c.domain,
              path: c.path || "/",
              ...(typeof c.expires === "number" && c.expires > 0 ? { expires: c.expires } : {}),
              ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
              ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
              ...(c.sameSite ? { sameSite: c.sameSite } : {}),
            })),
          )
          .catch(() => {});
      }
    }
    page = await session.newPage();
    if (envCfg.headless && envCfg.password) {
      await page.addInitScript(() => {
        try {
          delete (window as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential;
        } catch {}
        try {
          Object.defineProperty(window, "PublicKeyCredential", { value: undefined, configurable: true });
        } catch {}
      });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    say(`entra: opening ${config.service} login`);
    await page.goto(config.loginUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });

    // Let initial SAML redirect chain settle briefly (matching brightspace-mcp-server silent SSO check).
    await sleep(1_000);

    const immediate = await tryFinishServiceSession(page, config, say, opts.storeOpts);
    if (immediate) return immediate;

    let bannerRevisited = false;
    if ((config.service === "banner" || config.service === "selfservice") && isEllucianPortalUrl(page.url())) {
      bannerRevisited = true;
      say(`entra: landed on myPurdue portal; opening ${config.service}`);
      await page.goto(config.loginUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
      const afterBounce = await tryFinishServiceSession(page, config, say, opts.storeOpts);
      if (afterBounce) return afterBounce;
    }

    await handleAccountPickerIfPresent(page, expectedEmail);

    let phase2PasswordSubmitted = false;
    const postCred = await hasPostCredentialChallenge(page);
    const hasKmsiText = Boolean(await readVisibleTextMatching(page, /^stay signed in\?$/i));
    if (
      envCfg.username &&
      envCfg.password &&
      !postCred &&
      !hasKmsiText &&
      !(config.readyUrlMatch.test(page.url()) && !isEntraHost(page.url()))
    ) {
      try {
        phase2PasswordSubmitted = await enterCredentials(page, config, envCfg, say);
      } catch (err) {
        if (err instanceof EntraAuthRequiredError) {
          setMfaCooldown(err.message, opts.storeOpts);
        }
        throw err;
      }
    }

    // Phase 2: bounded handleMFA polling loop (2s rhythm, matching purdue-sso.ts).
    const mfaStartedAt = Date.now();
    let deadline = mfaStartedAt + (envCfg.headless ? HEADLESS_AUTH_WINDOW_MS : MFA_APPROVAL_WINDOW_MS);
    const mfaMethodState: MfaMethodSelectionState = { codeClicks: 0, otherClicks: 0 };
    const rememberedFlag = { done: false };
    let passwordSwitches = 0;
    let mfaCodeAttempts = 0;
    let awaitingMfaCodeSettle = false;
    let methodSwitchExhausted = false;
    let lastNumberPrompt = "";
    let announcedManualPrompt = false;
    let lastPageKey = "";
    let lastUrl = config.loginUrl;
    let lastTitle = "";
    let lastHeading = "";

    while (Date.now() < deadline) {
      const currentUrl = page.url();
      lastUrl = currentUrl;

      if ((config.service === "banner" || config.service === "selfservice") && !bannerRevisited && isEllucianPortalUrl(currentUrl)) {
        bannerRevisited = true;
        say(`entra: landed on myPurdue portal; opening ${config.service}`);
        await page.goto(config.loginUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
        await sleep(500);
        continue;
      }

      const doneSession = await tryFinishServiceSession(page, config, say, opts.storeOpts);
      if (doneSession) return doneSession;

      const summary = await getPageSummary(page);
      lastUrl = summary.url;
      lastTitle = summary.title;
      lastHeading = summary.heading;
      const safeUrl = sanitizeUrlForLog(summary.url);
      const pageKey = `${safeUrl}|${summary.title}|${summary.heading}`;
      if (pageKey !== lastPageKey) {
        lastPageKey = pageKey;
        say(`entra: page ${safeUrl} (${summary.heading || summary.title || "loading"})`);
      }

      const userErr = await readVisibleText(page, ["#usernameError"]);
      if (userErr) {
        setMfaCooldown("Entra username rejected", opts.storeOpts);
        throw new EntraAuthRequiredError("AUTH_FAILED", `Entra sign-in failed: ${userErr}`);
      }

      const pwdErr = await readVisibleText(page, ["#passwordError"]);
      if (pwdErr) {
        setMfaCooldown("Entra password rejected", opts.storeOpts);
        throw new EntraAuthRequiredError(
          "AUTH_FAILED",
          "Entra password rejected. Verify PURDUE_ENTRA_PASSWORD and retry after cooldown.",
        );
      }

      if (await handleAccountPickerIfPresent(page, expectedEmail)) {
        continue;
      }

      // If credentials were omitted (e.g. interactive `--headed` without env vars), announce once.
      if ((!envCfg.username || !envCfg.password) && (await anyVisible(page, [...EMAIL_SELECTORS, ...PASSWORD_SELECTORS]))) {
        if (envCfg.headless) {
          throw new EntraAuthRequiredError(
            "NOT_CONFIGURED",
            "Purdue Entra credentials not configured. Set PURDUE_ENTRA_USERNAME, PURDUE_ENTRA_PASSWORD, and optionally PURDUE_ENTRA_TOTP_SECRET, or run `purdue-mcp-auth login --headed`.",
          );
        }
        if (!announcedManualPrompt) {
          say("entra: complete sign-in manually in the browser window");
          announcedManualPrompt = true;
        }
        await sleep(1_000);
        continue;
      }

      // Switch to password on passwordless / "Choose a way to sign in" pages or submit late-arriving password prompt.
      if (envCfg.password && passwordSwitches < 2) {
        const usePwdBtn =
          (await findVisibleHandle(page, [PASSWORDLESS_SWITCH_SELECTOR])) ??
          (await findVisibleControlByText(page, USE_PASSWORD_LABEL));
        if (usePwdBtn) {
          passwordSwitches += 1;
          say('entra: selecting "Use my password"');
          try {
            await usePwdBtn.click().catch(() => {});
          } finally {
            await usePwdBtn.dispose().catch(() => {});
          }
          await sleep(METHOD_SWITCH_SETTLE_MS);
          continue;
        }
      }

      if (envCfg.password && !phase2PasswordSubmitted && (await anyVisible(page, PASSWORD_SELECTORS))) {
        say("entra: submitting password");
        if (await fillWhenReady(page, PASSWORD_SELECTORS, envCfg.password, 15_000)) {
          await clickWhenReady(page, SUBMIT_SELECTORS, 5_000);
          phase2PasswordSubmitted = true;
          await sleep(METHOD_SWITCH_SETTLE_MS);
          continue;
        }
      }

      const passwordlessVisible = await anyVisible(page, PASSWORDLESS_APPROVAL_SELECTORS);
      const automatic =
        Boolean(envCfg.totpUri) &&
        isEntraHost(currentUrl) &&
        !passwordlessVisible &&
        !methodSwitchExhausted;

      // Submit TOTP code if the verification-code input is visible.
      const codeInput = await findVisibleHandle(page, MFA_CODE_SELECTORS);
      if (codeInput) {
        try {
          if (!envCfg.totpUri) {
            if (envCfg.headless) {
              throw new EntraAuthRequiredError(
                "NOT_CONFIGURED",
                "Entra requested a TOTP verification code, but PURDUE_ENTRA_TOTP_SECRET is not configured.",
              );
            }
            if (!announcedManualPrompt) {
              say("entra: enter the verification code in the browser window");
              announcedManualPrompt = true;
            }
          } else if (automatic) {
            let shouldSubmit = mfaCodeAttempts === 0;
            if (mfaCodeAttempts > 0) {
              if (awaitingMfaCodeSettle) {
                awaitingMfaCodeSettle = false;
              } else {
                const codeErr = await readVisibleText(page, MFA_CODE_ERROR_SELECTORS);
                if (codeErr) {
                  say(`entra: TOTP error: ${codeErr.slice(0, 120)}`);
                  if (mfaCodeAttempts >= MAX_MFA_CODE_ATTEMPTS) {
                    setMfaCooldown("TOTP verification failed after 3 attempts", opts.storeOpts);
                    throw new EntraAuthRequiredError(
                      "AUTH_FAILED",
                      "Entra TOTP verification failed after 3 attempts. Check PURDUE_ENTRA_TOTP_SECRET.",
                    );
                  }
                  shouldSubmit = true;
                }
              }
            }

            if (shouldSubmit) {
              await assertExpectedMicrosoftAccount(page, expectedEmail);
              await rememberMfaDevice(page, envCfg.rememberMfa, rememberedFlag);
              const isRetry = mfaCodeAttempts > 0;
              const stepNow = currentTotpStep(envCfg.totpUri);
              const remaining = secondsUntilFreshCode(envCfg.totpUri);
              let freshInput: ElementHandle<HTMLElement> | null = null;
              try {
                if (needsFreshTotpStep(stepNow, lastSubmittedTotpStep, remaining, isRetry)) {
                  const waitMs = Math.ceil(remaining * 1000) + 150;
                  say(`entra: waiting ${Math.ceil(remaining) + 1}s for fresh TOTP code`);
                  deadline += waitMs;
                  await sleep(waitMs);
                  freshInput = await findVisibleHandle(page, MFA_CODE_SELECTORS);
                }
                const targetInput = freshInput ?? codeInput;
                const code = generateTotp(envCfg.totpUri);
                lastSubmittedTotpStep = currentTotpStep(envCfg.totpUri);
                mfaCodeAttempts += 1;
                awaitingMfaCodeSettle = true;
                say(`entra: submitting TOTP code (attempt ${mfaCodeAttempts}/${MAX_MFA_CODE_ATTEMPTS})`);
                await fillHandle(page, targetInput, code);
                const submitted = await clickWhenReady(page, MFA_CODE_SUBMIT_SELECTORS, 3_000);
                if (!submitted) {
                  await targetInput.press("Enter").catch(() => {});
                }
              } finally {
                await freshInput?.dispose().catch(() => {});
              }
            }
          }
        } finally {
          await codeInput.dispose().catch(() => {});
        }
      } else if (automatic && mfaCodeAttempts === 0) {
        const switched = await selectCodeMethod(page, mfaMethodState, expectedEmail, say);
        if (switched === "codeForm") {
          continue;
        }
        if (switched === "clicked") {
          await sleep(METHOD_SWITCH_SETTLE_MS);
          continue;
        }
        const mfaNumber = await readNumberMatch(page);
        const challengeVisible =
          mfaNumber !== null ||
          (await anyVisible(page, ["#idDiv_SAOTCAS_Title", "#idDiv_SAOTCC_Title", ...PASSWORDLESS_APPROVAL_SELECTORS]));
        if (switched === "noSwitch" && challengeVisible && Date.now() - mfaStartedAt >= AUTOMATIC_FALLBACK_MS) {
          methodSwitchExhausted = true;
          say("entra: no verification-code option offered; waiting for device approval");
        }
      }

      if (!automatic) {
        const mfaNumber = await readNumberMatch(page);
        const challengeVisible =
          mfaNumber !== null ||
          (await anyVisible(page, ["#idDiv_SAOTCAS_Title", "#idDiv_SAOTCC_Title", ...PASSWORDLESS_APPROVAL_SELECTORS]));
        if (challengeVisible) {
          await rememberMfaDevice(page, envCfg.rememberMfa, rememberedFlag);
        }
        if (mfaNumber) {
          if (envCfg.headless) {
            setMfaCooldown("MFA number match required", opts.storeOpts);
            throw new EntraAuthRequiredError(
              "MFA_NUMBER_MATCH",
              `Microsoft Authenticator number match required: ${mfaNumber}. Approve in Authenticator or configure PURDUE_ENTRA_TOTP_SECRET / run \`purdue-mcp-auth login --headed\`.`,
              mfaNumber,
            );
          }
          if (mfaNumber !== lastNumberPrompt) {
            lastNumberPrompt = mfaNumber;
            say(`entra: approve sign-in in Microsoft Authenticator with number ${mfaNumber}`);
          }
        }
      }

      await clickProvenKmsi(page, envCfg.rememberMfa, say);
      await clickTrustPrompt(page, expectedEmail, say);
      await sleep(NUMBER_MATCH_POLL_MS);
    }

    const lastPageNote = ` Last page: ${sanitizeUrlForLog(lastUrl)} (${lastHeading || lastTitle || "unknown"}).`;

    if (lastNumberPrompt) {
      setMfaCooldown("MFA number match timed out", opts.storeOpts);
      throw new EntraAuthRequiredError(
        "MFA_NUMBER_MATCH",
        `Timed out waiting for Microsoft Authenticator number match (${lastNumberPrompt}).${lastPageNote}`,
        lastNumberPrompt,
      );
    }

    setMfaCooldown("Entra authentication timed out", opts.storeOpts);
    throw new EntraAuthRequiredError(
      "AUTH_FAILED",
      `Timed out waiting for ${config.service} authentication to complete.${lastPageNote}`,
    );
  } finally {
    const closeTimeout = () => new Promise<void>((resolve) => setTimeout(resolve, 5_000));
    await Promise.race([page?.close().catch(() => {}), closeTimeout()]);
    await Promise.race([session.close().catch(() => {}), closeTimeout()]);
  }
}

/**
 * Ensure a valid authenticated `EntraSession` for `config.service`, reusing
 * cached AES-256-GCM encrypted cookies when fresh or performing single-flight
 * Entra authentication.
 */
export async function ensureServiceSession(
  config: EntraServiceConfig,
  opts: { forceRefresh?: boolean; headless?: boolean; onStatus?: (msg: string) => void } = {},
): Promise<EntraSession> {
  if (!opts.forceRefresh) {
    const cached = getServiceSession(config.service);
    if (cached && isSessionFresh(cached)) {
      return cached;
    }
  }

  return withAuthLock(async () => {
    if (!opts.forceRefresh) {
      const cached = getServiceSession(config.service);
      if (cached && isSessionFresh(cached)) {
        return cached;
      }
    }

    const cooldown = getMfaCooldown();
    if (cooldown.active) {
      const minsLeft = Math.max(1, Math.ceil(cooldown.remainingMs / 60_000));
      throw new EntraAuthRequiredError(
        "COOLDOWN",
        `Entra MFA cooldown active (~${minsLeft}m remaining until ${cooldown.until})${cooldown.reason ? `: ${cooldown.reason}` : ""}.`,
      );
    }

    const envCfg = getEntraEnvConfig(process.env, opts.headless);
    const { profileDir } = getStorePaths();
    const hasProfile = existsSync(profileDir);

    if (!envCfg.username || !envCfg.password) {
      // Allow interactive `--headed` login without env vars, or silent SSO via an existing profile.
      if (opts.headless !== false && !hasProfile) {
        throw new EntraAuthRequiredError(
          "NOT_CONFIGURED",
          "Purdue Entra credentials not configured. Set PURDUE_ENTRA_USERNAME, PURDUE_ENTRA_PASSWORD, and optionally PURDUE_ENTRA_TOTP_SECRET, or run `purdue-mcp-auth login --headed`.",
        );
      }
    }

    return performInteractiveOrHeadlessLogin(config, envCfg, { onStatus: opts.onStatus });
  });
}

async function fetchWithSessionRedirects(
  config: EntraServiceConfig,
  url: string,
  session: EntraSession,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<{ response: Response; authChallenge: boolean }> {
  const timeoutMs = init.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const scopedCookies = session.cookies.filter((c) => pathMatches(c.path, config.cookiePathPrefix));
  const result = await browserFetchWithMeta(url, {
    ...init,
    cookies: scopedCookies.length ? scopedCookies : session.cookies,
    isolatedContext: true,
    timeoutMs,
  });

  const redirectChallenge = result.redirectLocations.some((loc) => AUTH_REDIRECT_RE.test(loc));
  const finalChallenge =
    isAuthChallengeResponse(result.response.status, result.response.headers.get("location")) ||
    AUTH_REDIRECT_RE.test(result.finalUrl);

  return {
    response: result.response,
    authChallenge: redirectChallenge || finalChallenge,
  };
}

/**
 * Perform an authenticated HTTP request with cached Entra cookies through CloakBrowser.
 * Refreshes the service session once and retries if the server responds with
 * `401` or redirects to an Entra/Ellucian login URL.
 */
export async function authenticatedFetch(
  config: EntraServiceConfig,
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  recordCacheOutcome(false);
  const session = await ensureServiceSession(config);
  const first = await fetchWithSessionRedirects(config, url, session, init);
  if (!first.authChallenge) {
    return first.response;
  }

  await first.response.body?.cancel().catch(() => {});
  const refreshed = await ensureServiceSession(config, { forceRefresh: true });
  const retry = await fetchWithSessionRedirects(config, url, refreshed, init);
  return retry.response;
}

/** Clear cached session(s) for one service or all services (and browser profile on full logout). */
export async function clearEntraSession(service?: EntraServiceId): Promise<void> {
  clearServiceSessions(service);
  if (service === undefined) {
    clearMfaCooldown();
  }
}

/** Return non-secret configuration and session status metadata. */
export async function getEntraStatus(
  opts: EntraStoreOptions = {},
): Promise<{
  usernameConfigured: boolean;
  passwordConfigured: boolean;
  totpConfigured: boolean;
  services: Record<string, { capturedAt: string; cookieCount: number }>;
  entraPersistentExpires: string | null;
}> {
  const env = opts.env ?? process.env;
  const usernameConfigured = Boolean(cleanEnvValue(env.PURDUE_ENTRA_USERNAME));
  const rawPwd = env.PURDUE_ENTRA_PASSWORD?.trim();
  const passwordConfigured = Boolean(rawPwd && !PLACEHOLDER_PASSWORD_RE.test(rawPwd));
  let totpConfigured = false;
  const rawTotp = cleanEnvValue(env.PURDUE_ENTRA_TOTP_SECRET);
  if (rawTotp) {
    try {
      normalizeTotpEnrollment(rawTotp);
      totpConfigured = true;
    } catch {
      totpConfigured = false;
    }
  }

  const store = readEntraStore(opts);
  const services: Record<string, { capturedAt: string; cookieCount: number }> = {};
  for (const [key, sess] of Object.entries(store.services)) {
    if (!sess) continue;
    services[key] = {
      capturedAt: sess.capturedAt,
      cookieCount: sess.cookies.length,
    };
  }

  return {
    usernameConfigured,
    passwordConfigured,
    totpConfigured,
    services,
    entraPersistentExpires: store.entraPersistentExpires,
  };
}
