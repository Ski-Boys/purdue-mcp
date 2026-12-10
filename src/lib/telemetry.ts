/**
 * Lightweight async OTLP/HTTP JSON (protojson) tracing exporter for SigNoz / OpenTelemetry.
 * Modeled on `muse-browser/telemetry.py` with zero extra npm dependencies and strict secret scrubbing.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

export const SPAN_KIND_INTERNAL = 1;
export const SPAN_KIND_SERVER = 2;
export const SPAN_KIND_CLIENT = 3;

export const STATUS_UNSET = 0;
export const STATUS_OK = 1;
export const STATUS_ERROR = 2;

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.*)?$/;
const BEARER_RE = /(bearer\s+)[^\s&"']+/gi;
const TOKEN_PARAM_RE = /([?&]?(?:token|ticket|key|secret|auth)=)[^\s&"']+/gi;
const COOKIE_HDR_RE = /((?:cookie|set-cookie)\s*[:=]\s*)[^\r\n]+/gi;
const SENSITIVE_ATTR_SUBSTRINGS = [
  "password",
  "secret",
  "token",
  "cookie",
  "totp",
  "authorization",
  "credential",
  "cdp_url",
  "pin",
  "confirm_token",
];

const SECRET_ENV_KEYS = [
  "PURDUE_ENTRA_PASSWORD",
  "PURDUE_ENTRA_TOTP_SECRET",
  "PURDUE_ENTRA_KEY",
  "PURDUE_MCP_HTTP_TOKEN",
  "CLOAKBROWSER_LICENSE_KEY",
  "PURDUE_MCP_CDP_URL",
] as const;

export interface SpanContext {
  traceId: string;
  spanId: string;
}

interface ActiveSpanContext extends SpanContext {
  setAttribute: (key: string, value: unknown) => void;
  getAttribute: (key: string) => unknown;
}

export interface RecordedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startNs: string;
  endNs: string;
  attributes: Record<string, unknown>;
  statusCode: number;
  statusMessage?: string;
}

const spanStorage = new AsyncLocalStorage<ActiveSpanContext>();

export function setActiveSpanAttribute(key: string, value: unknown): void {
  spanStorage.getStore()?.setAttribute(key, value);
}

export function recordCacheOutcome(hit: boolean): void {
  const store = spanStorage.getStore();
  if (!store) return;
  if (!hit) {
    store.setAttribute("cache.hit", false);
  } else if (store.getAttribute("cache.hit") === undefined) {
    store.setAttribute("cache.hit", true);
  }
}

export function recordTransportMode(mode: "direct" | "browser"): void {
  const store = spanStorage.getStore();
  if (!store) return;
  if (mode === "browser") {
    store.setAttribute("transport.mode", "browser");
  } else if (store.getAttribute("transport.mode") !== "browser") {
    store.setAttribute("transport.mode", "direct");
  }
}

function cleanEnv(raw: string | undefined, fallback = ""): string {
  const t = raw?.trim() ?? "";
  return !t || t === "UNSET" ? fallback : t;
}

function nowNs(): string {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

export function parseTraceparent(header: string | undefined): SpanContext | null {
  if (!header) return null;
  const raw = header.trim().toLowerCase();
  if (raw.startsWith("ff-")) return null;
  const m = TRACEPARENT_RE.exec(raw);
  if (!m) return null;
  const [, , traceId, spanId] = m;
  if (!traceId || !spanId || traceId === "0".repeat(32) || spanId === "0".repeat(16)) {
    return null;
  }
  return { traceId, spanId };
}

export function scrubText(text: string, secrets: readonly string[] = []): string {
  let out = text;
  const candidates = new Set<string>();
  for (const s of secrets) {
    if (s && s.length >= 4) {
      candidates.add(s);
      candidates.add(encodeURIComponent(s));
    }
  }
  for (const c of [...candidates].sort((a, b) => b.length - a.length)) {
    out = out.split(c).join("[REDACTED]");
  }
  out = out.replace(BEARER_RE, "$1[REDACTED]");
  out = out.replace(TOKEN_PARAM_RE, "$1[REDACTED]");
  out = out.replace(COOKIE_HDR_RE, "$1[REDACTED]");
  return out;
}

function isSensitiveAttrKey(key: string): boolean {
  const low = key.toLowerCase();
  return SENSITIVE_ATTR_SUBSTRINGS.some((sub) => low.includes(sub));
}

function encodeAttributes(
  attrs: Record<string, unknown>,
  secrets: readonly string[],
): Array<{ key: string; value: Record<string, unknown> }> {
  const out: Array<{ key: string; value: Record<string, unknown> }> = [];
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null) continue;
    if (isSensitiveAttrKey(key)) {
      out.push({ key, value: { stringValue: "[REDACTED]" } });
      continue;
    }
    if (typeof val === "boolean") {
      out.push({ key, value: { boolValue: val } });
    } else if (typeof val === "number") {
      if (!Number.isFinite(val)) continue;
      if (Number.isInteger(val)) {
        out.push({ key, value: { intValue: String(val) } });
      } else {
        out.push({ key, value: { doubleValue: val } });
      }
    } else if (typeof val === "string") {
      out.push({ key, value: { stringValue: scrubText(val, secrets) } });
    }
  }
  return out;
}

export function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const pair of raw.split(",")) {
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

export function resolveTracesUrl(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/v1/traces") ? trimmed : `${trimmed}/v1/traces`;
}

export class TelemetryClient {
  readonly enabled: boolean;
  readonly tracesUrl: string;
  readonly serviceName: string;
  readonly environment: string;
  readonly headers: Record<string, string>;
  private readonly secrets: string[];
  private readonly queue: RecordedSpan[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight: Promise<void> | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly maxQueue: number;
  private readonly batchSize: number;

  constructor(opts: {
    endpoint?: string;
    serviceName?: string;
    environment?: string;
    headers?: Record<string, string>;
    secrets?: string[];
    flushIntervalMs?: number;
    maxQueue?: number;
    batchSize?: number;
    fetchImpl?: typeof fetch;
  } = {}) {
    const endpoint = opts.endpoint?.trim() ?? "";
    this.enabled = Boolean(endpoint);
    this.tracesUrl = endpoint ? resolveTracesUrl(endpoint) : "";
    this.serviceName = opts.serviceName?.trim() || "purdue-mcp";
    this.environment = opts.environment?.trim() || "production";
    this.headers = opts.headers ?? {};
    this.secrets = opts.secrets ?? [];
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.maxQueue = opts.maxQueue ?? 512;
    this.batchSize = opts.batchSize ?? 64;

    if (this.enabled) {
      const interval = opts.flushIntervalMs ?? 2_000;
      this.timer = setInterval(() => {
        void this.flush();
      }, interval);
      this.timer.unref?.();
    }
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): TelemetryClient {
    const endpoint =
      cleanEnv(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) ||
      cleanEnv(env.OTEL_EXPORTER_OTLP_ENDPOINT);
    const serviceName = cleanEnv(env.OTEL_SERVICE_NAME, "purdue-mcp");
    const environment = cleanEnv(env.OTEL_DEPLOYMENT_ENVIRONMENT, "production");
    const headers = parseOtlpHeaders(cleanEnv(env.OTEL_EXPORTER_OTLP_HEADERS));
    const secrets = SECRET_ENV_KEYS.map((k) => cleanEnv(env[k])).filter(Boolean);
    return new TelemetryClient({ endpoint, serviceName, environment, headers, secrets });
  }

  emit(span: RecordedSpan): void {
    if (!this.enabled) return;
    if (this.queue.length >= this.maxQueue) {
      this.queue.shift();
    }
    this.queue.push(span);
    if (this.queue.length >= this.batchSize) {
      void this.flush();
    }
  }

  buildPayload(spans: readonly RecordedSpan[]): Record<string, unknown> {
    const resourceAttributes = encodeAttributes(
      {
        "service.name": this.serviceName,
        "deployment.environment": this.environment,
        "telemetry.sdk.name": "purdue-mcp-otlp",
        "telemetry.sdk.language": "nodejs",
      },
      this.secrets,
    );

    const encodedSpans = spans.map((sp) => ({
      traceId: sp.traceId,
      spanId: sp.spanId,
      ...(sp.parentSpanId ? { parentSpanId: sp.parentSpanId } : {}),
      name: sp.name,
      kind: sp.kind,
      startTimeUnixNano: sp.startNs,
      endTimeUnixNano: sp.endNs,
      attributes: encodeAttributes(sp.attributes, this.secrets),
      status: {
        code: sp.statusCode,
        ...(sp.statusMessage ? { message: scrubText(sp.statusMessage, this.secrets) } : {}),
      },
    }));

    return {
      resourceSpans: [
        {
          resource: { attributes: resourceAttributes },
          scopeSpans: [
            {
              scope: { name: "purdue-mcp.telemetry", version: "0.13.0" },
              spans: encodedSpans,
            },
          ],
        },
      ],
    };
  }

  async flush(): Promise<void> {
    if (!this.enabled) return;
    if (this.inflight) {
      await this.inflight;
      return;
    }
    this.inflight = this.drainQueue().finally(() => {
      this.inflight = null;
    });
    await this.inflight;
  }

  private async drainQueue(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.batchSize);
      try {
        const res = await this.fetchImpl(this.tracesUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...this.headers,
          },
          body: JSON.stringify(this.buildPayload(batch)),
          signal: AbortSignal.timeout(5_000),
        });
        await res.body?.cancel().catch(() => {});
      } catch {
        // Telemetry export must never crash or fail MCP requests.
      }
    }
  }

  async shutdown(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }
}

let activeTelemetry = TelemetryClient.fromEnv();

export function getTelemetryClient(): TelemetryClient {
  return activeTelemetry;
}

export function setTelemetryClientForTest(client: TelemetryClient): void {
  activeTelemetry = client;
}

export async function flushTelemetry(): Promise<void> {
  await activeTelemetry.flush();
}

export async function shutdownTelemetry(): Promise<void> {
  await activeTelemetry.shutdown();
}

export async function withSpan<T>(
  name: string,
  opts: {
    kind?: number;
    attributes?: Record<string, unknown>;
    parent?: SpanContext | null;
  },
  fn: (span: {
    setAttribute: (key: string, value: unknown) => void;
    setError: (message: string) => void;
  }) => Promise<T>,
): Promise<T> {
  const client = activeTelemetry;
  const parentCtx = opts.parent ?? spanStorage.getStore() ?? null;
  const traceId = parentCtx?.traceId ?? randomHex(16);
  const spanId = randomHex(8);
  const attrs: Record<string, unknown> = { ...(opts.attributes ?? {}) };
  const startNs = nowNs();
  let statusCode = STATUS_OK;
  let statusMessage: string | undefined;

  const handle = {
    setAttribute(key: string, value: unknown) {
      attrs[key] = value;
    },
    getAttribute(key: string): unknown {
      return attrs[key];
    },
    setError(message: string) {
      statusCode = STATUS_ERROR;
      statusMessage = message;
    },
  };

  return spanStorage.run(
    {
      traceId,
      spanId,
      setAttribute: handle.setAttribute,
      getAttribute: handle.getAttribute,
    },
    async () => {
    try {
      return await fn(handle);
    } catch (err) {
      statusCode = STATUS_ERROR;
      statusMessage = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      if (client.enabled) {
        client.emit({
          traceId,
          spanId,
          ...(parentCtx?.spanId ? { parentSpanId: parentCtx.spanId } : {}),
          name,
          kind: opts.kind ?? SPAN_KIND_INTERNAL,
          startNs,
          endNs: nowNs(),
          attributes: attrs,
          statusCode,
          statusMessage,
        });
      }
    }
  });
}
