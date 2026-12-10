#!/usr/bin/env node
/**
 * Streamable-HTTP front door for purdue-mcp.
 *
 * Stateless by design: a fresh server + transport per request. Callers here are
 * short-lived agent turns (Rex opens a session, makes a call or two, drops it),
 * so there is no session worth pooling and a dead pooled socket is a worse
 * failure than a fresh handshake. Stdlib `node:http` — no express.
 */
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  getTelemetryClient,
  parseTraceparent,
  shutdownTelemetry,
  SPAN_KIND_SERVER,
  withSpan,
} from "./lib/telemetry.js";
import { acquireHttpMcpServer, prewarmHttpMcpServerPool } from "./server.js";

const PORT = Number(process.env.PORT ?? 8971);
const HOST = process.env.HOST ?? "127.0.0.1";
const PATH = process.env.MCP_PATH ?? "/mcp";
const MAX_BODY_BYTES = 1_000_000;
const HTTP_TOKEN = process.env.PURDUE_MCP_HTTP_TOKEN?.trim() || "";

function loadVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const SERVER_VERSION = loadVersion();

export class HttpRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

export function parseRequestUrl(reqUrl: string | undefined, hostHeader: string | undefined): URL {
  const host = (hostHeader ?? "localhost").trim();
  if (!host || /[\s/\\@#?]/.test(host)) {
    throw new HttpRequestError(400, -32700, "malformed Host header");
  }
  try {
    return new URL(reqUrl ?? "/", `http://${host}`);
  } catch {
    throw new HttpRequestError(400, -32700, "malformed request URL or Host header");
  }
}

function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
) {
  if (res.headersSent) return;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (status === 413) headers.connection = "close";
  res.writeHead(status, headers);
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    }),
  );
}

function readBody(req: IncomingMessage): Promise<unknown> {
  const cl = Number(req.headers["content-length"]);
  if (Number.isFinite(cl) && cl > MAX_BODY_BYTES) {
    req.resume();
    return Promise.reject(new HttpRequestError(413, -32700, "request body too large"));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on("data", (c: Buffer) => {
      if (settled) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        req.resume();
        reject(new HttpRequestError(413, -32700, "request body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        settled = true;
        return resolve(undefined);
      }
      try {
        settled = true;
        resolve(JSON.parse(raw));
      } catch {
        settled = true;
        reject(new HttpRequestError(400, -32700, "invalid JSON body"));
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

export function isAuthorizedBearer(authHeader: string | undefined, expectedToken: string): boolean {
  if (!expectedToken) return true;
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(authHeader.slice(7).trim(), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (supplied.length !== expected.length) return false;
  return timingSafeEqual(supplied, expected);
}

export async function handleHttpRequest(req: IncomingMessage, res: ServerResponse) {
  let url: URL;
  try {
    url = parseRequestUrl(req.url, req.headers.host);
  } catch (err) {
    if (err instanceof HttpRequestError) {
      sendJsonRpcError(res, err.status, err.code, err.message);
      return;
    }
    sendJsonRpcError(res, 400, -32700, "malformed request");
    return;
  }

  if (url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        server: "purdue-mcp",
        version: SERVER_VERSION,
        authRequired: Boolean(HTTP_TOKEN),
        telemetryEnabled: getTelemetryClient().enabled,
      }),
    );
    return;
  }

  if (url.pathname !== PATH) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found", expected: PATH }));
    return;
  }

  if (!isAuthorizedBearer(req.headers.authorization, HTTP_TOKEN)) {
    sendJsonRpcError(res, 401, -32001, "unauthorized");
    return;
  }

  const parent = parseTraceparent(
    typeof req.headers.traceparent === "string" ? req.headers.traceparent : undefined,
  );

  await withSpan(
    "http.mcp",
    {
      kind: SPAN_KIND_SERVER,
      parent,
      attributes: {
        "http.method": req.method ?? "UNKNOWN",
        "http.route": url.pathname,
      },
    },
    async (span) => {
      // Stateless: 1:1 fresh disconnected McpServer <-> StreamableHTTPServerTransport per request.
      const server = acquireHttpMcpServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

      res.on("close", () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });

      try {
        const body = req.method === "POST" ? await readBody(req) : undefined;
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
        span.setAttribute("http.status_code", res.statusCode);
        if (res.statusCode >= 500) span.setError(`HTTP ${res.statusCode}`);
      } catch (err) {
        if (err instanceof HttpRequestError) {
          span.setAttribute("http.status_code", err.status);
          sendJsonRpcError(res, err.status, err.code, err.message);
          return;
        }
        span.setAttribute("http.status_code", 500);
        span.setError(err instanceof Error ? err.message : String(err));
        console.error("purdue-mcp http error:", err);
        sendJsonRpcError(res, 500, -32603, "internal server error");
      }
    },
  );
}

const isEntry =
  process.argv[1] &&
  fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase();

if (isEntry) {
  const hasEntraCreds = Boolean(
    process.env.PURDUE_ENTRA_USERNAME ||
      process.env.PURDUE_ENTRA_PASSWORD ||
      process.env.PURDUE_ENTRA_TOTP_SECRET,
  );
  if (!isLoopbackHost(HOST) && hasEntraCreds && !HTTP_TOKEN) {
    console.error(
      `WARNING: purdue-mcp-http is binding to non-loopback host "${HOST}" while PURDUE_ENTRA_* credentials are set. ` +
        `Set PURDUE_MCP_HTTP_TOKEN, restrict network access, or bind HOST=127.0.0.1.`,
    );
  }

  const server = createHttpServer((req, res) => {
    handleHttpRequest(req, res).catch((err) => {
      console.error("purdue-mcp unhandled:", err);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  prewarmHttpMcpServerPool();
  server.listen(PORT, HOST, () => {
    console.error(
      `purdue-mcp streamable-http v${SERVER_VERSION} listening on http://${HOST}:${PORT}${PATH}`,
    );
  });

  const onSignal = () => {
    void shutdownTelemetry().finally(() => {
      server.close(() => process.exit(0));
    });
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
}
