import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import { homedir, platform, userInfo } from "node:os";
import { binaryInfo } from "cloakbrowser";
import type { Browser, Page } from "puppeteer-core";

/**
 * Browser session resolution and launch, modeled on muse-browser:
 *   1. Remote/local CDP endpoint (`PURDUE_MCP_CDP_URL`)
 *   2. CloakBrowser stealth Chromium (`CLOAKBROWSER_LICENSE_KEY`, `CLOAKBROWSER_BINARY_PATH`, or cached binary)
 *   3. System Chrome / Chromium / Edge / Brave fallback via `puppeteer-core`
 */

const PLACEHOLDER_RE = /^(?:your[-_]?key|your[-_]?license[-_]?key|placeholder|changeme|replace[-_]?me|none|null|undefined)$/i;

const BIN_NAMES: Record<string, string[]> = {
  linux: [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "brave-browser",
  ],
  darwin: [],
  win32: [],
};

function knownPaths(os: string, env: NodeJS.ProcessEnv): string[] {
  if (os === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      `${homedir()}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
    ];
  }
  if (os === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    return [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      ...(localAppData ? [join(localAppData, "Google\\Chrome\\Application\\chrome.exe")] : []),
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ];
  }
  if (os === "linux") {
    return [
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
    ];
  }
  return [];
}

/**
 * Sandboxed wrappers, tried only when nothing else exists. A flatpak Chrome
 * starts inside its own sandbox and does not reliably hand the launcher a
 * debug channel back. Real binaries first, always.
 */
const SANDBOXED = [
  "/var/lib/flatpak/exports/bin/com.google.Chrome",
  `${homedir()}/.local/share/flatpak/exports/bin/com.google.Chrome`,
  "/var/lib/flatpak/exports/bin/org.chromium.Chromium",
  "/snap/bin/chromium",
];

const isSandboxed = (path: string) => /flatpak|snap/.test(path);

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

/** Whatever puppeteer downloaded for some other project on this machine. */
function puppeteerCache(): string[] {
  const root = join(homedir(), ".cache", "puppeteer", "chrome");
  if (!existsSync(root)) return [];
  try {
    return readdirSync(root)
      .sort()
      .reverse()
      .flatMap((dir) =>
        [
          "chrome-linux64/chrome",
          "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          "chrome-win64/chrome.exe",
        ].map((rel) => join(root, dir, rel)),
      );
  } catch {
    return [];
  }
}

function onPath(
  name: string,
  env: NodeJS.ProcessEnv,
  os: string,
  pathExists: (p: string) => boolean,
): string | null {
  const exts = os === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = join(dir, name + ext);
      if (pathExists(full)) return full;
    }
  }
  return null;
}

/** The first Chrome-family binary on this machine, or null. */
export function findChrome(
  env: NodeJS.ProcessEnv = process.env,
  pathExists: (p: string) => boolean = existsSync,
  os: string = platform(),
): string | null {
  const explicit = cleanEnvValue(env.PURDUE_MCP_CHROME) || cleanEnvValue(env.PUPPETEER_EXECUTABLE_PATH);
  if (explicit) return pathExists(explicit) ? explicit : null;

  for (const name of BIN_NAMES[os] ?? []) {
    const hit = onPath(name, env, os, pathExists);
    if (hit) return hit;
  }
  for (const candidate of [...knownPaths(os, env), ...puppeteerCache(), ...SANDBOXED]) {
    if (candidate && pathExists(candidate)) return candidate;
  }
  return null;
}

export class NoBrowserError extends Error {
  constructor() {
    super(
      "No browser backend available. Set PURDUE_MCP_CDP_URL, configure CloakBrowser " +
        "(CLOAKBROWSER_LICENSE_KEY or CLOAKBROWSER_BINARY_PATH), install Chrome/Edge/Brave, " +
        "or set PURDUE_MCP_CHROME. Firefox cannot be used — it does not speak the DevTools protocol.",
    );
  }
}

export type BrowserBackend =
  | { mode: "cdp"; cdpUrl: string }
  | { mode: "cloakbrowser"; licenseKey?: string; binaryPath?: string; cached: boolean }
  | { mode: "system-chrome"; executablePath: string }
  | { mode: "none" };

export type BrowserResolveDeps = {
  findChrome?: () => string | null;
  isBinaryInstalled?: () => boolean;
  fileExists?: (p: string) => boolean;
};

/** Resolve which browser engine to use without triggering network downloads. */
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

  let cached = false;
  try {
    cached = deps.isBinaryInstalled ? deps.isBinaryInstalled() : binaryInfo().installed;
  } catch {
    cached = false;
  }

  if (licenseKey || binaryPath || cached) {
    return { mode: "cloakbrowser", licenseKey, binaryPath, cached };
  }

  const executablePath = deps.findChrome ? deps.findChrome() : findChrome(env, fileExists);
  if (executablePath) return { mode: "system-chrome", executablePath };

  return { mode: "none" };
}

export type BrowserSessionOptions = {
  headless?: boolean;
  userDataDir?: string;
  timeoutMs?: number;
  onStatus?: (msg: string) => void;
};

export type BrowserSession = {
  browser: Browser;
  engine: "cdp" | "cloakbrowser" | "system-chrome";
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

async function launchSystemChrome(
  executablePath: string,
  opts: BrowserSessionOptions,
): Promise<BrowserSession> {
  const { launch } = await import("puppeteer-core");
  if (opts.userDataDir) mkdirSync(opts.userDataDir, { recursive: true });
  const browser = await launch({
    executablePath,
    headless: opts.headless ?? true,
    timeout: 30_000,
    protocolTimeout: 20_000,
    ...(opts.userDataDir ? { userDataDir: opts.userDataDir } : {}),
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      ...(isRootUid() ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
    ],
  });
  return {
    browser,
    engine: "system-chrome",
    executablePath,
    close: async () => {
      await Promise.race([
        browser.close().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 5_000)),
      ]);
      try {
        browser.process()?.kill("SIGKILL");
      } catch {
        // Ignore cleanup kill errors if process already exited.
      }
    },
  };
}

/**
 * Open a browser session using remote CDP, CloakBrowser stealth Chromium, or system Chrome.
 * In CDP mode, `close()` disconnects without closing the shared remote browser.
 */
export async function openBrowserSession(
  opts: BrowserSessionOptions = {},
): Promise<BrowserSession> {
  const say = opts.onStatus ?? (() => {});
  const backend = resolveBrowserBackend();

  if (backend.mode === "none") throw new NoBrowserError();

  if (backend.mode === "cdp") {
    say(`browser: cdp (${redactCdpUrl(backend.cdpUrl)})`);
    const puppeteer = await import("puppeteer-core");
    const isWs = /^wss?:\/\//i.test(backend.cdpUrl);
    const isHttp = /^https?:\/\//i.test(backend.cdpUrl);
    if (!isWs && !isHttp) {
      throw new Error("Invalid PURDUE_MCP_CDP_URL: expected ws://, wss://, http://, or https://");
    }
    const browser = await puppeteer.connect(
      isWs ? { browserWSEndpoint: backend.cdpUrl } : { browserURL: backend.cdpUrl },
    );
    return {
      browser,
      engine: "cdp",
      close: async () => {
        await browser.disconnect();
      },
    };
  }

  if (backend.mode === "cloakbrowser") {
    // Prevent a literal placeholder env value from triggering an invalid license check.
    if (!backend.licenseKey && process.env.CLOAKBROWSER_LICENSE_KEY !== undefined) {
      delete process.env.CLOAKBROWSER_LICENSE_KEY;
    }
    try {
      say(`browser: cloakbrowser (${backend.binaryPath ?? (backend.cached ? "cached" : "managed")})`);
      const cloak = await import("cloakbrowser/puppeteer");
      const commonArgs = [
        "--disable-gpu",
        "--disable-dev-shm-usage",
        ...(isRootUid() ? ["--no-sandbox"] : []),
      ];
      const launchOptions = { timeout: 30_000 };
      let browser: Browser;
      if (opts.userDataDir) {
        mkdirSync(opts.userDataDir, { recursive: true });
        browser = await cloak.launchPersistentContext({
          userDataDir: opts.userDataDir,
          headless: opts.headless ?? true,
          ...(backend.licenseKey ? { licenseKey: backend.licenseKey } : {}),
          args: commonArgs,
          launchOptions,
        });
      } else {
        browser = await cloak.launch({
          headless: opts.headless ?? true,
          ...(backend.licenseKey ? { licenseKey: backend.licenseKey } : {}),
          args: commonArgs,
          launchOptions,
        });
      }
      return {
        browser,
        engine: "cloakbrowser",
        executablePath: backend.binaryPath,
        close: async () => {
          await browser.close();
        },
      };
    } catch (e) {
      const err = e as Error;
      if (err.name === "BinaryVerificationError") throw err;
      const fallback = findChrome();
      if (!fallback) throw err;
      say(`warning: CloakBrowser unavailable (${err.message}); falling back to ${fallback}`);
      return launchSystemChrome(fallback, opts);
    }
  }

  say(`browser: ${backend.executablePath}`);
  return launchSystemChrome(backend.executablePath, opts);
}

/**
 * Load `pageUrl` in a browser session, wait for `ready` to match the title,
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
    page = await session.browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout });

    if (opts.ready) {
      const pattern = opts.ready;
      await page
        .waitForFunction((re: string) => new RegExp(re).test(document.title), { timeout: 30_000 }, pattern.source)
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
  } catch (e) {
    const err = e as Error;
    if (
      session.engine === "system-chrome" &&
      session.executablePath &&
      isSandboxed(session.executablePath) &&
      /timeout|timed out|target closed/i.test(err.message)
    ) {
      throw new Error(
        `${session.executablePath} is a sandboxed (flatpak/snap) browser and did not respond — those ` +
          "hand automation an unreliable debug channel. Install a normal Chrome or Chromium, " +
          "or set PURDUE_MCP_CHROME to one.",
      );
    }
    throw err;
  } finally {
    await page?.close().catch(() => {});
    await session.close().catch(() => {});
  }
}
