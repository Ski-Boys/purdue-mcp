import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir, userInfo } from "node:os";
import { binaryInfo } from "cloakbrowser";
import type { Browser, BrowserContext, Cookie, ElementHandle, Page } from "playwright-core";

export type { BrowserContext, Cookie, ElementHandle, Page };

/**
 * Browser session resolution and launch, powered natively by CloakBrowser (Playwright):
 *   1. Remote/local CDP endpoint (`PURDUE_MCP_CDP_URL`)
 *   2. CloakBrowser stealth Chromium (`CLOAKBROWSER_LICENSE_KEY`, saved `~/.cloakbrowser/license.key`,
 *      `CLOAKBROWSER_BINARY_PATH`, or cached binary)
 */

const PLACEHOLDER_RE =
  /^(?:your[-_]?key|your[-_]?license[-_]?key|placeholder|changeme|replace[-_]?me|none|null|undefined)$/i;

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
    const context =
      browser.contexts()[0] ??
      (await browser.newContext({ viewport: { width: 1280, height: 900 } }));
    return {
      context,
      newPage: () => context.newPage(),
      engine: "cdp",
      close: async () => {
        await Promise.race([
          browser.close().catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 5_000)),
        ]);
      },
    };
  }

  // Prevent a literal placeholder env value from triggering an invalid license check.
  if (!backend.licenseKey && process.env.CLOAKBROWSER_LICENSE_KEY !== undefined) {
    delete process.env.CLOAKBROWSER_LICENSE_KEY;
  }

  say(`browser: cloakbrowser (${backend.binaryPath ?? (backend.cached ? "cached" : "managed")})`);
  const { launchContext, launchPersistentContext } = await import("cloakbrowser");
  const commonArgs = [
    "--disable-gpu",
    "--disable-dev-shm-usage",
    ...(isRootUid() ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
  ];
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
      args: commonArgs,
      launchOptions,
    });
  } else {
    context = await launchContext({
      headless: opts.headless ?? true,
      viewport,
      ...(backend.licenseKey ? { licenseKey: backend.licenseKey } : {}),
      args: commonArgs,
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
