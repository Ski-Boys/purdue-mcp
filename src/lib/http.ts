import { browserFetch, NoBrowserError, resolveBrowserBackend, type BrowserFetchInit } from "./browser.js";
import { recordCacheOutcome, recordTransportMode } from "./telemetry.js";
import { TtlCache } from "./ttl-cache.js";

const UA =
  "purdue-mcp/0.1 (+https://github.com/sharziki/purdue-mcp) open-source MCP server";

export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MAX_REDIRECTS = 5;
const HTTP_JSON_CACHE_MAX_ENTRIES = 512;

const httpJsonCache = new TtlCache<unknown>({ maxEntries: HTTP_JSON_CACHE_MAX_ENTRIES });

export class UpstreamError extends Error {
  constructor(
    public url: string,
    public status: number,
    public body: string,
  ) {
    super(`upstream ${status} for ${url}: ${body.slice(0, 200)}`);
  }
}

/**
 * Isolated in-memory public cookie jar keyed by hostname.
 * Never shared with Microsoft Entra / authenticated session stores.
 */
export class PublicCookieJar {
  private readonly byHost = new Map<string, Map<string, string>>();

  private hostKey(rawUrl: string): string {
    try {
      return new URL(rawUrl).hostname.toLowerCase();
    } catch {
      return "";
    }
  }

  getCookieHeader(rawUrl: string): string {
    const host = this.hostKey(rawUrl);
    if (!host) return "";
    const jar = this.byHost.get(host);
    if (!jar || jar.size === 0) return "";
    return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  captureFromResponse(res: Response, rawUrl: string): void {
    const host = this.hostKey(rawUrl);
    if (!host) return;
    const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
    let rawList: string[] = [];
    if (typeof getSetCookie === "function") {
      rawList = getSetCookie.call(res.headers);
    } else {
      const single = res.headers.get("set-cookie");
      if (single) rawList = [single];
    }
    if (!rawList.length) return;

    let jar = this.byHost.get(host);
    if (!jar) {
      jar = new Map<string, string>();
      this.byHost.set(host, jar);
    }

    for (const line of rawList) {
      const segments = line.split(";");
      const pair = segments[0]?.trim() ?? "";
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();

      let expired = false;
      for (const attr of segments.slice(1)) {
        const trimmed = attr.trim().toLowerCase();
        if (trimmed === "max-age=0" || trimmed.startsWith("max-age=-")) {
          expired = true;
          break;
        }
        if (trimmed.startsWith("expires=")) {
          const ms = Date.parse(attr.trim().slice(8));
          if (Number.isFinite(ms) && ms <= Date.now()) {
            expired = true;
            break;
          }
        }
      }

      if (expired || !value) {
        jar.delete(name);
      } else {
        jar.set(name, value);
      }
    }
  }

  clear(): void {
    this.byHost.clear();
  }

  get size(): number {
    let total = 0;
    for (const jar of this.byHost.values()) total += jar.size;
    return total;
  }
}

const WAF_CHALLENGE_BODY_RE =
  /(?:<title>\s*just a moment\b|cf-browser-verification|_cf_chl_opt|challenge-platform\/|checking your browser before accessing|enable javascript and cookies to continue)/i;

/**
 * Return true when an HTTP response represents an anti-bot block or WAF/Cloudflare challenge
 * that warrants a CloakBrowser fallback.
 */
export function isWafOrChallengeResponse(
  status: number,
  headers: Headers,
  bodyPreview = "",
): boolean {
  if (status === 403 || status === 429) return true;
  if (headers.get("cf-mitigated")?.toLowerCase() === "challenge") return true;
  if (status === 503) {
    const server = headers.get("server") ?? "";
    if (/cloudflare|ddos-guard|sucuri/i.test(server)) return true;
    if (WAF_CHALLENGE_BODY_RE.test(bodyPreview)) return true;
  }
  if (status === 200 && WAF_CHALLENGE_BODY_RE.test(bodyPreview)) {
    return true;
  }
  return false;
}

export interface DirectFetchInit extends RequestInit {
  timeoutMs?: number;
  cookieJar?: PublicCookieJar;
  allowBrowserFallback?: boolean;
  fetchImpl?: typeof fetch;
  browserFetchImpl?: (url: string, init?: BrowserFetchInit) => Promise<Response>;
}

function buildDirectSignal(timeoutMs: number, callerSignal?: AbortSignal | null): AbortSignal {
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSig;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([callerSignal, timeoutSig]);
  }
  return timeoutSig;
}

function serializeDirectBody(body: BodyInit | null | undefined): BodyInit | undefined {
  return body === null ? undefined : body;
}

/**
 * Execute an outbound public HTTP request via Node's native `fetch` (Undici keep-alive),
 * with optional isolated public cookie jar and automatic fallback to `browserFetch()`
 * ONLY on `403`, `429`, or WAF/Cloudflare challenges.
 */
export async function directFetch(
  url: string,
  init: DirectFetchInit = {},
): Promise<Response> {
  const timeoutMs = init.timeoutMs ?? 20_000;
  const fetchFn = init.fetchImpl ?? fetch;
  const browserFn = init.browserFetchImpl ?? browserFetch;
  const allowFallback = init.allowBrowserFallback !== false;
  const jar = init.cookieJar;

  let currentUrl = url;
  let currentMethod = (init.method ?? "GET").toUpperCase();
  let currentBody = serializeDirectBody(init.body);
  const baseHeaders = new Headers(init.headers);
  if (!baseHeaders.has("user-agent")) {
    baseHeaders.set("user-agent", BROWSER_UA);
  }

  let res!: Response;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const reqHeaders = new Headers(baseHeaders);
    if (jar && !reqHeaders.has("cookie")) {
      const jarCookie = jar.getCookieHeader(currentUrl);
      if (jarCookie) reqHeaders.set("cookie", jarCookie);
    }

    res = await fetchFn(currentUrl, {
      method: currentMethod,
      headers: reqHeaders,
      ...(currentBody !== undefined && currentMethod !== "GET" && currentMethod !== "HEAD"
        ? { body: currentBody }
        : {}),
      redirect: jar && init.redirect !== "manual" ? "manual" : init.redirect,
      signal: buildDirectSignal(timeoutMs, init.signal),
    });

    if (jar) {
      jar.captureFromResponse(res, currentUrl);
    }

    if (jar && init.redirect !== "manual" && res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (location && hop < MAX_REDIRECTS) {
        await res.body?.cancel().catch(() => {});
        const nextUrl = new URL(location, currentUrl).toString();
        if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
          baseHeaders.delete("authorization");
          baseHeaders.delete("cookie");
        }
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          if (currentMethod === "POST") {
            currentMethod = "GET";
            currentBody = undefined;
          }
        }
        currentUrl = nextUrl;
        continue;
      }
    }
    break;
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  let bodyPreview = "";
  if (
    res.status === 503 ||
    res.headers.has("cf-mitigated") ||
    (res.status === 200 && contentType.includes("text/html"))
  ) {
    try {
      bodyPreview = (await res.clone().text()).slice(0, 8192);
    } catch {
      bodyPreview = "";
    }
  }

  if (allowFallback && isWafOrChallengeResponse(res.status, res.headers, bodyPreview)) {
    const canTryBrowser =
      Boolean(init.browserFetchImpl) || resolveBrowserBackend().mode !== "none";
    if (canTryBrowser) {
      try {
        const fbHeaders = new Headers(baseHeaders);
        if (jar && !fbHeaders.has("cookie")) {
          const jarCookie = jar.getCookieHeader(currentUrl);
          if (jarCookie) fbHeaders.set("cookie", jarCookie);
        }
        const browserRes = await browserFn(currentUrl, {
          method: currentMethod,
          headers: fbHeaders,
          ...(currentBody !== undefined && currentMethod !== "GET" && currentMethod !== "HEAD"
            ? { body: currentBody }
            : {}),
          redirect: init.redirect,
          timeoutMs,
          isolatedContext: Boolean(jar),
        });
        await res.body?.cancel().catch(() => {});
        if (jar) jar.captureFromResponse(browserRes, currentUrl);
        recordTransportMode("browser");
        return browserRes;
      } catch (err) {
        if (!(err instanceof NoBrowserError)) throw err;
      }
    }
  }

  recordTransportMode("direct");
  return res;
}

export function clearHttpJsonCache(): void {
  httpJsonCache.clear();
}

/**
 * GET JSON with bounded LRU TTL cache + singleflight coalescing via native `fetch`
 * (falling back to CloakBrowser only on 403/429/WAF challenge).
 */
export async function getJSON<T = any>(
  url: string,
  opts: { ttlMs?: number; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<T> {
  const ttl = opts.ttlMs ?? 60_000;
  const loader = async (): Promise<T> => {
    const res = await directFetch(url, {
      timeoutMs: opts.timeoutMs ?? 20_000,
      headers: { Accept: "application/json", "User-Agent": UA, ...opts.headers },
    });
    const text = await res.text();
    if (!res.ok) throw new UpstreamError(url, res.status, text);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new UpstreamError(url, res.status, `non-JSON response: ${text.slice(0, 200)}`);
    }
  };

  if (!Number.isFinite(ttl) || ttl <= 0) {
    recordCacheOutcome(false);
    return loader();
  }

  const headerEntries = opts.headers
    ? Object.entries(opts.headers).sort(([a], [b]) => a.localeCompare(b))
    : [];
  const cacheKey = headerEntries.length
    ? `${url}|${JSON.stringify(headerEntries)}`
    : url;

  return httpJsonCache.getOrLoad(cacheKey, ttl, loader) as Promise<T>;
}

export function qs(params: Record<string, string | number | undefined | null>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") p.append(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

const ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
  rsquo: "'",
  lsquo: "'",
  ldquo: '"',
  rdquo: '"',
  mdash: "—",
  ndash: "–",
  hellip: "…",
};

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z#0-9]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}

/**
 * Strip HTML tags and collapse whitespace — most upstreams return HTML blobs.
 * Runs twice, because some feeds (Reddit's Atom) escape markup inside markup.
 */
export function stripHtml(s: string | null | undefined, max = 600): string {
  if (!s) return "";
  let out = s;
  for (let pass = 0; pass < 2; pass++) {
    out = decodeEntities(
      out
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(p|div|tr|li)>/gi, "\n")
        .replace(/<[^>]+>/g, ""),
    );
    if (!/<[a-z!/]/i.test(out)) break;
  }
  out = out
    .replace(/<[^>]+>/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return out.length > max ? out.slice(0, max) + "…" : out;
}
