import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir, userInfo } from "node:os";
import { binaryInfo } from "cloakbrowser";
import type { Browser, BrowserContext, Cookie, ElementHandle, Page } from "playwright-core";
import { recordTransportMode } from "./telemetry.js";

export type { BrowserContext, Cookie, ElementHandle, Page };

/**
 * Browser session & outbound HTTP transport powered natively by CloakBrowser (Playwright):
 *   1. Remote/local CDP endpoint (`PURDUE_MCP_CDP_URL`)
 *   2. CloakBrowser stealth Chromium (`CLOAKBROWSER_LICENSE_KEY`, saved `~/.cloakbrowser/license.key`,
 *      `CLOAKBROWSER_BINARY_PATH`, or cached binary)
 */

const PLACEHOLDER_RE =
  /^(?:your[-_]?key|your[-_]?license[-_]?key|placeholder|changeme|replace[-_]?me|unset|none|null|undefined)$/i;

const FETCH_SHELL_PATH = "/__purdue_mcp_fetch_shell__";
const SHARED_IDLE_MS = 5 * 60 * 1000;
// Cap to 1 concurrent page so shared remote CDP (--pids-limit=256) never hits fork exhaustion.
const MAX_CONCURRENT_FETCH_PAGES = 1;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

const FORBIDDEN_FETCH_HEADERS = new Set([
  "user-agent",
  "cookie",
  "cookie2",
  "origin",
  "referer",
  "host",
  "connection",
  "keep-alive",
  "content-length",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "accept-encoding",
  "dnt",
  "expect",
  "date",
  "via",
]);

/** Strip whitespace and reject empty or placeholder values from env vars. */
export function cleanEnvValue(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || PLACEHOLDER_RE.test(trimmed)) return undefined;
  return trimmed;
}

/** Redact credentials and query tokens before printing or logging a CDP URL. */
export function redactCdpUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.username) u.username = "redacted";
    if (u.password) u.password = "redacted";
    if (u.search) u.search = "?redacted";
    return u.toString();
  } catch {
    return raw.replace(/([?&](?:token|key|secret|auth)=)[^&\s]+/gi, "$1redacted");
  }
}

/** Return true if Chromium forbids scripts from overriding this request header in window.fetch(). */
export function isForbiddenBrowserFetchHeader(name: string): boolean {
  const low = name.trim().toLowerCase();
  return FORBIDDEN_FETCH_HEADERS.has(low) || low.startsWith("sec-") || low.startsWith("proxy-");
}

/** Remove Chromium-controlled forbidden headers while preserving caller headers such as Accept / Content-Type / tokens. */
export function sanitizeBrowserFetchHeaders(initHeaders?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!initHeaders) return out;
  const h = new Headers(initHeaders);
  h.forEach((val, key) => {
    if (!isForbiddenBrowserFetchHeader(key)) {
      out[key] = val;
    }
  });
  return out;
}

/** Parse an explicit `Cookie: a=1; b=2` header into Playwright `addCookies()` descriptors scoped to `targetUrl`. */
export function parseCookieHeader(
  cookieHeader: string,
  targetUrl: string,
): Array<{ name: string; value: string; url: string }> {
  const out: Array<{ name: string; value: string; url: string }> = [];
  if (!cookieHeader.trim()) return out;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    out.push({
      name: trimmed.slice(0, eq).trim(),
      value: trimmed.slice(eq + 1).trim(),
      url: targetUrl,
    });
  }
  return out;
}

/** Build a synthetic same-origin document URL intercepted via page.route for zero-network window.fetch() execution. */
export function buildFetchShellUrl(targetUrl: string): string {
  const parsed = new URL(targetUrl);
  return `${parsed.origin}${FETCH_SHELL_PATH}`;
}

/** Construct a standard Web `Response` from captured Chromium response metadata and base64 payload. */
export function buildWebResponseFromBrowserResult(raw: {
  status: number;
  statusText?: string;
  headers: Array<[string, string]>;
  setCookies?: string[];
  bodyBase64: string;
}): Response {
  const headers = new Headers();
  for (const [k, v] of raw.headers) {
    if (!k) continue;
    const low = k.toLowerCase();
    // Node's undici/Response already decompressed body via Chromium; drop content-encoding/length.
    if (low === "content-encoding" || low === "content-length" || low === "transfer-encoding") {
      continue;
    }
    headers.append(k, v);
  }
  for (const sc of raw.setCookies ?? []) {
    if (sc) headers.append("set-cookie", sc);
  }

  if (NULL_BODY_STATUSES.has(raw.status)) {
    return new Response(null, { status: raw.status, statusText: raw.statusText ?? "", headers });
  }
  const bytes = raw.bodyBase64 ? Buffer.from(raw.bodyBase64, "base64") : Buffer.alloc(0);
  return new Response(bytes, { status: raw.status, statusText: raw.statusText ?? "", headers });
}

export class NoBrowserError extends Error {
  constructor() {
    super(
      "No CloakBrowser backend available. Set CLOAKBROWSER_LICENSE_KEY (or run `npx cloakbrowser login`), " +
        "set CLOAKBROWSER_BINARY_PATH, or configure PURDUE_MCP_CDP_URL.",
    );
  }
}

export type BrowserBackend =
  | { mode: "cdp"; cdpUrl: string }
  | { mode: "cloakbrowser"; licenseKey?: string; binaryPath?: string; cached: boolean; hasLicenseFile: boolean }
  | { mode: "none" };

export type BrowserResolveDeps = {
  isBinaryInstalled?: () => boolean;
  fileExists?: (p: string) => boolean;
};

/** Resolve which CloakBrowser/CDP engine to use without triggering network downloads. */
export function resolveBrowserBackend(
  env: NodeJS.ProcessEnv = process.env,
  deps: BrowserResolveDeps = {},
): BrowserBackend {
  const cdpUrl = cleanEnvValue(env.PURDUE_MCP_CDP_URL);
  if (cdpUrl) return { mode: "cdp", cdpUrl };

  const licenseKey = cleanEnvValue(env.CLOAKBROWSER_LICENSE_KEY);
  const customBin = cleanEnvValue(env.CLOAKBROWSER_BINARY_PATH);
  const fileExists = deps.fileExists ?? existsSync;
  const binaryPath = customBin && fileExists(customBin) ? customBin : undefined;

  const cacheDir = cleanEnvValue(env.CLOAKBROWSER_CACHE_DIR) ?? join(homedir(), ".cloakbrowser");
  const hasLicenseFile = fileExists(join(cacheDir, "license.key"));

  let cached = false;
  try {
    cached = deps.isBinaryInstalled ? deps.isBinaryInstalled() : binaryInfo().installed;
  } catch {
    cached = false;
  }

  if (licenseKey || binaryPath || cached || hasLicenseFile) {
    return { mode: "cloakbrowser", licenseKey, binaryPath, cached, hasLicenseFile };
  }

  return { mode: "none" };
}

export type BrowserSessionOptions = {
  headless?: boolean;
  userDataDir?: string;
  timeoutMs?: number;
  onStatus?: (msg: string) => void;
};

export type BrowserSession = {
  context: BrowserContext;
  newPage: () => Promise<Page>;
  engine: "cdp" | "cloakbrowser";
  executablePath?: string;
  close: () => Promise<void>;
};

const isRootUid = (): boolean => {
  try {
    return userInfo().uid === 0;
  } catch {
    return false;
  }
};

function commonBrowserArgs(): string[] {
  return [
    "--disable-gpu",
    "--disable-dev-shm-usage",
    ...(isRootUid() ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
  ];
}

function sanitizeLicenseEnv(licenseKey?: string): void {
  if (!licenseKey && process.env.CLOAKBROWSER_LICENSE_KEY !== undefined) {
    delete process.env.CLOAKBROWSER_LICENSE_KEY;
  }
}

/**
 * Open a CloakBrowser stealth Chromium session (or remote CDP session).
 * In CDP mode, `close()` disconnects without closing a shared remote browser.
 */
export async function openBrowserSession(
  opts: BrowserSessionOptions = {},
): Promise<BrowserSession> {
  const say = opts.onStatus ?? (() => {});
  const backend = resolveBrowserBackend();

  if (backend.mode === "none") throw new NoBrowserError();

  if (backend.mode === "cdp") {
    say(`browser: cdp (${redactCdpUrl(backend.cdpUrl)})`);
    const { chromium } = await import("playwright-core");
    const isWs = /^wss?:\/\//i.test(backend.cdpUrl);
    const isHttp = /^https?:\/\//i.test(backend.cdpUrl);
    if (!isWs && !isHttp) {
      throw new Error("Invalid PURDUE_MCP_CDP_URL: expected ws://, wss://, http://, or https://");
    }
    const browser: Browser = await chromium.connectOverCDP(backend.cdpUrl, {
      timeout: opts.timeoutMs ?? 30_000,
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    return {
      context,
      newPage: () => context.newPage(),
      engine: "cdp",
      close: async () => {
        await Promise.race([
          context.close().catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 2_000)),
        ]);
        await Promise.race([
          browser.close().catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 5_000)),
        ]);
      },
    };
  }

  sanitizeLicenseEnv(backend.licenseKey);

  say(`browser: cloakbrowser (${backend.binaryPath ?? (backend.cached ? "cached" : "managed")})`);
  const { launchContext, launchPersistentContext } = await import("cloakbrowser");
  const args = commonBrowserArgs();
  const launchOptions = { timeout: opts.timeoutMs ?? 30_000 };
  const viewport = { width: 1280, height: 900 };
  let context: BrowserContext;
  if (opts.userDataDir) {
    mkdirSync(opts.userDataDir, { recursive: true });
    context = await launchPersistentContext({
      userDataDir: opts.userDataDir,
      headless: opts.headless ?? true,
      viewport,
      ...(backend.licenseKey ? { licenseKey: backend.licenseKey } : {}),
      args,
      launchOptions,
    });
  } else {
    context = await launchContext({
      headless: opts.headless ?? true,
      viewport,
      ...(backend.licenseKey ? { licenseKey: backend.licenseKey } : {}),
      args,
      launchOptions,
    });
  }

  return {
    context,
    newPage: () => context.newPage(),
    engine: "cloakbrowser",
    executablePath: backend.binaryPath,
    close: async () => {
      await Promise.race([
        context.close().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 5_000)),
      ]);
    },
  };
}

// ---------------------------------------------------------------------------
// Shared CloakBrowser HTTP transport (browserFetch / browserFetchWithMeta)
// ---------------------------------------------------------------------------

interface SharedBrowserHandle {
  browser: Browser;
  publicContext: BrowserContext;
  publicPage: Page | null;
  publicPageOrigin: string | null;
  engine: "cdp" | "cloakbrowser";
}

let sharedHandle: SharedBrowserHandle | null = null;
let sharedLaunching: Promise<SharedBrowserHandle> | null = null;
let sharedIdleTimer: ReturnType<typeof setTimeout> | null = null;
let signalHooksInstalled = false;

let activeFetchPages = 0;
const fetchWaiters: Array<() => void> = [];

async function withFetchSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeFetchPages >= MAX_CONCURRENT_FETCH_PAGES) {
    await new Promise<void>((resolve) => fetchWaiters.push(resolve));
  }
  activeFetchPages += 1;
  try {
    return await fn();
  } finally {
    activeFetchPages -= 1;
    const next = fetchWaiters.shift();
    if (next) next();
  }
}

function resetSharedIdleTimer(): void {
  if (sharedIdleTimer) {
    clearTimeout(sharedIdleTimer);
    sharedIdleTimer = null;
  }
  if (!sharedHandle) return;
  sharedIdleTimer = setTimeout(() => {
    void closeSharedHttpBrowser();
  }, SHARED_IDLE_MS);
  sharedIdleTimer.unref?.();
}

function installShutdownHooks(): void {
  if (signalHooksInstalled) return;
  signalHooksInstalled = true;
  const cleanup = () => {
    void closeSharedHttpBrowser();
  };
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
}

/** Close the shared CloakBrowser HTTP instance if running (used on idle timeout or shutdown). */
export async function closeSharedHttpBrowser(): Promise<void> {
  if (sharedIdleTimer) {
    clearTimeout(sharedIdleTimer);
    sharedIdleTimer = null;
  }
  const cur = sharedHandle;
  sharedHandle = null;
  if (!cur) return;
  const publicPage = cur.publicPage;
  cur.publicPage = null;
  cur.publicPageOrigin = null;
  if (publicPage) {
    await Promise.race([
      publicPage.close().catch(() => {}),
      new Promise((r) => setTimeout(r, 1_000)),
    ]);
  }
  await Promise.race([
    cur.publicContext.close().catch(() => {}),
    new Promise((r) => setTimeout(r, 2_000)),
  ]);
  await Promise.race([
    cur.browser.close().catch(() => {}),
    new Promise((r) => setTimeout(r, 4_000)),
  ]);
}

async function getSharedHttpBrowser(): Promise<SharedBrowserHandle> {
  if (sharedHandle && sharedHandle.browser.isConnected()) {
    resetSharedIdleTimer();
    return sharedHandle;
  }
  sharedHandle = null;
  if (sharedLaunching) return sharedLaunching;

  sharedLaunching = (async (): Promise<SharedBrowserHandle> => {
    const backend = resolveBrowserBackend();
    if (backend.mode === "none") throw new NoBrowserError();

    installShutdownHooks();
    if (backend.mode === "cdp") {
      const { chromium } = await import("playwright-core");
      const browser = await chromium.connectOverCDP(backend.cdpUrl, { timeout: 30_000 });
      const publicContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      sharedHandle = {
        browser,
        publicContext,
        publicPage: null,
        publicPageOrigin: null,
        engine: "cdp",
      };
      resetSharedIdleTimer();
      return sharedHandle;
    }

    sanitizeLicenseEnv(backend.licenseKey);
    const { launch } = await import("cloakbrowser");
    const browser = await launch({
      headless: true,
      ...(backend.licenseKey ? { licenseKey: backend.licenseKey } : {}),
      args: commonBrowserArgs(),
      launchOptions: { timeout: 30_000 },
    });
    const publicContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    sharedHandle = {
      browser,
      publicContext,
      publicPage: null,
      publicPageOrigin: null,
      engine: "cloakbrowser",
    };
    resetSharedIdleTimer();
    return sharedHandle;
  })().finally(() => {
    sharedLaunching = null;
  });

  return sharedLaunching;
}

export interface BrowserFetchInit extends RequestInit {
  timeoutMs?: number;
  isolatedContext?: boolean;
  cookies?: ReadonlyArray<{ name: string; value: string; domain: string; path?: string; expires?: number }>;
}

export interface BrowserFetchResult {
  response: Response;
  finalUrl: string;
  redirectLocations: string[];
}

function serializeRequestBody(body: BodyInit | null | undefined): string | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(body)) return body.toString("utf8");
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  if (body instanceof ArrayBuffer) return Buffer.from(body).toString("utf8");
  return String(body);
}

async function createBoundedFetchPage(context: BrowserContext, timeoutMs = 15_000): Promise<Page> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pagePromise = context.newPage();
  void pagePromise.then(
    (page) => {
      if (timedOut) void page.close().catch(() => {});
    },
    () => {},
  );
  return Promise.race([
    pagePromise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("Browser fetch newPage timed out"));
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function runFetchHopOnPage(
  context: BrowserContext,
  targetUrl: string,
  method: string,
  safeHeaders: Record<string, string>,
  bodyText: string | undefined,
  timeoutMs: number,
  redirectLocations: string[],
  reusable?: { page: Page; currentOrigin: string | null },
): Promise<{
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  setCookies: string[];
  bodyBase64: string;
  finalUrl: string;
  origin: string;
  crossOriginRedirect?: string;
}> {
  const page = reusable ? reusable.page : await createBoundedFetchPage(context);
  const shellUrl = buildFetchShellUrl(targetUrl);
  const targetOrigin = new URL(targetUrl).origin;
  const setCookies: string[] = [];

  const onResponse = async (resp: import("playwright-core").Response) => {
    try {
      const status = resp.status();
      const hdrs = await resp.headersArray().catch(() => []);
      for (const h of hdrs) {
        const low = h.name.toLowerCase();
        if (low === "set-cookie") {
          setCookies.push(h.value);
        } else if (status >= 300 && status < 400 && low === "location") {
          redirectLocations.push(new URL(h.value, resp.url()).toString());
        }
      }
    } catch {
      // Ignore closed-page listener cleanup races.
    }
  };
  page.on("response", onResponse);

  try {
    if (!reusable || reusable.currentOrigin !== targetOrigin) {
      await page.route(shellUrl, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><meta charset=utf-8>",
        });
      });
      try {
        await page.goto(shellUrl, { waitUntil: "commit", timeout: Math.min(timeoutMs, 15_000) });
      } finally {
        await page.unroute(shellUrl).catch(() => {});
      }
    }

    const evalPromise = page.evaluate(
      async ({
        reqUrl,
        reqMethod,
        reqHeaders,
        reqBody,
        reqTimeoutMs,
      }: {
        reqUrl: string;
        reqMethod: string;
        reqHeaders: Record<string, string>;
        reqBody: string | undefined;
        reqTimeoutMs: number;
      }) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), reqTimeoutMs);
        try {
          const r = await fetch(reqUrl, {
            method: reqMethod,
            headers: reqHeaders,
            ...(reqBody !== undefined ? { body: reqBody } : {}),
            credentials: "include",
            redirect: "follow",
            signal: ctrl.signal,
          });
          const buf = await r.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let binary = "";
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
          }
          const hdrs: Array<[string, string]> = [];
          r.headers.forEach((v, k) => hdrs.push([k, v]));
          return {
            okEval: true as const,
            status: r.status,
            statusText: r.statusText,
            headers: hdrs,
            bodyBase64: btoa(binary),
            finalUrl: r.url || reqUrl,
          };
        } catch (err) {
          return {
            okEval: false as const,
            errorName: err instanceof Error ? err.name : "Error",
            errorMessage: err instanceof Error ? err.message : String(err),
          };
        } finally {
          clearTimeout(timer);
        }
      },
      {
        reqUrl: targetUrl,
        reqMethod: method,
        reqHeaders: safeHeaders,
        reqBody: bodyText,
        reqTimeoutMs: timeoutMs,
      },
    );

    const res = await evalPromise;
    await new Promise((r) => setTimeout(r, 15));

    if (!res.okEval) {
      if (redirectLocations.length > 0) {
        return {
          status: 302,
          statusText: "Found",
          headers: [["location", redirectLocations[redirectLocations.length - 1]]],
          setCookies,
          bodyBase64: "",
          finalUrl: redirectLocations[redirectLocations.length - 1],
          origin: targetOrigin,
          crossOriginRedirect: redirectLocations[redirectLocations.length - 1],
        };
      }
      throw new Error(`${res.errorName}: ${res.errorMessage}`);
    }

    return {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
      setCookies,
      bodyBase64: res.bodyBase64,
      finalUrl: res.finalUrl,
      origin: targetOrigin,
    };
  } finally {
    page.off("response", onResponse);
    if (!reusable) {
      await page.close().catch(() => {});
    }
  }
}

async function browserFetchOnce(
  url: string,
  init: BrowserFetchInit,
): Promise<BrowserFetchResult> {
  const timeoutMs = init.timeoutMs ?? 25_000;
  const method = (init.method ?? "GET").toUpperCase();
  const safeHeaders = sanitizeBrowserFetchHeaders(init.headers);
  const bodyText = serializeRequestBody(init.body);
  const rawCookieHdr = new Headers(init.headers).get("cookie") ?? "";

  const shared = await getSharedHttpBrowser();
  const isolated = Boolean(init.isolatedContext);
  const context = isolated
    ? await shared.browser.newContext({ viewport: { width: 1280, height: 900 } })
    : shared.publicContext;

  try {
    if (init.cookies?.length) {
      await context.addCookies(
        init.cookies.map((c) => ({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path || "/",
          secure: true,
          ...(typeof c.expires === "number" && c.expires > 0 ? { expires: c.expires } : {}),
        })),
      );
    } else if (rawCookieHdr) {
      const parsedCookies = parseCookieHeader(rawCookieHdr, url);
      if (parsedCookies.length) {
        await context.addCookies(parsedCookies);
      }
    }

    const redirectLocations: string[] = [];
    let currentUrl = url;
    let currentMethod = method;
    let currentBody = bodyText;

    for (let hop = 0; hop < 4; hop++) {
      let hopRes;
      if (!isolated) {
        if (!shared.publicPage || shared.publicPage.isClosed()) {
          shared.publicPage = await createBoundedFetchPage(context);
          shared.publicPageOrigin = null;
        }
        const activePage = shared.publicPage;
        try {
          hopRes = await runFetchHopOnPage(
            context,
            currentUrl,
            currentMethod,
            safeHeaders,
            currentBody,
            timeoutMs,
            redirectLocations,
            { page: activePage, currentOrigin: shared.publicPageOrigin },
          );
          shared.publicPageOrigin = hopRes.origin;
        } catch (err) {
          if (shared.publicPage === activePage) {
            shared.publicPage = null;
            shared.publicPageOrigin = null;
          }
          await activePage.close().catch(() => {});
          throw err;
        }
      } else {
        hopRes = await runFetchHopOnPage(
          context,
          currentUrl,
          currentMethod,
          safeHeaders,
          currentBody,
          timeoutMs,
          redirectLocations,
        );
      }

      if (hopRes.crossOriginRedirect && init.redirect !== "manual") {
        // Cross-origin redirect blocked by CORS inside window.fetch — switch shell origin and retry once.
        currentUrl = hopRes.crossOriginRedirect;
        if (currentMethod === "POST") {
          currentMethod = "GET";
          currentBody = undefined;
        }
        continue;
      }

      const response = buildWebResponseFromBrowserResult({
        status: hopRes.status,
        statusText: hopRes.statusText,
        headers: hopRes.headers,
        setCookies: hopRes.setCookies,
        bodyBase64: hopRes.bodyBase64,
      });
      resetSharedIdleTimer();
      return {
        response,
        finalUrl: hopRes.finalUrl,
        redirectLocations,
      };
    }

    throw new Error(`Too many cross-origin redirects for ${url}`);
  } finally {
    if (isolated) {
      await context.close().catch(() => {});
    }
  }
}

export function isBrowserBackendAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveBrowserBackend(env).mode !== "none";
}

/**
 * Execute an outbound HTTP request inside a real CloakBrowser Chromium page,
 * returning both a standard Web `Response` and redirect metadata.
 */
export async function browserFetchWithMeta(
  url: string,
  init: BrowserFetchInit = {},
): Promise<BrowserFetchResult> {
  recordTransportMode("browser");
  return withFetchSlot(async () => {
    try {
      return await browserFetchOnce(url, init);
    } catch (err) {
      if (err instanceof NoBrowserError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        /Target page, context or browser has been closed|Target closed|browser has crashed|disconnected|newPage timed out|ECONNRESET|ECONNREFUSED/i.test(
          msg,
        )
      ) {
        await closeSharedHttpBrowser();
        return browserFetchOnce(url, init);
      }
      throw err;
    }
  });
}

/** Execute an outbound HTTP request using CloakBrowser's stealth Chromium network stack. */
export async function browserFetch(url: string, init: BrowserFetchInit = {}): Promise<Response> {
  const { response } = await browserFetchWithMeta(url, init);
  return response;
}

/**
 * Load `pageUrl` in a CloakBrowser session, wait for `ready` to match the title,
 * then run `fetch(apiPath)` from inside that page and return the parsed JSON.
 */
export async function fetchInPage<T>(
  pageUrl: string,
  apiPath: string,
  opts: {
    ready?: RegExp;
    timeoutMs?: number;
    onStatus?: (msg: string) => void;
    userDataDir?: string;
    headless?: boolean;
  } = {},
): Promise<T> {
  const timeout = opts.timeoutMs ?? 45_000;
  const session = await openBrowserSession({
    headless: opts.headless ?? true,
    userDataDir: opts.userDataDir,
    timeoutMs: timeout,
    onStatus: opts.onStatus,
  });

  let page: Page | undefined;
  try {
    page = await session.newPage();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout });

    if (opts.ready) {
      const pattern = opts.ready;
      await page
        .waitForFunction(
          (re: string) => new RegExp(re).test(document.title),
          pattern.source,
          { timeout: 30_000 },
        )
        .catch(() => {});
      const title = await page.title();
      if (!pattern.test(title)) {
        throw new Error(
          `the page never finished loading (title: "${title}"). If it says "Security Checkpoint", ` +
            "this network's IP is being challenged — try a different connection.",
        );
      }
    }

    const res = await page.evaluate(async (path: string) => {
      const r = await fetch(path, { headers: { Accept: "application/json" } });
      return { status: r.status, body: await r.text() };
    }, apiPath);

    if (res.status !== 200) throw new Error(`upstream ${res.status}: ${res.body.slice(0, 200)}`);
    return JSON.parse(res.body) as T;
  } finally {
    await page?.close().catch(() => {});
    await session.close().catch(() => {});
  }
}
