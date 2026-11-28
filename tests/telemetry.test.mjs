import assert from "node:assert/strict";
import test from "node:test";
import { isAuthorizedBearer } from "../dist/http.js";
import {
  parseOtlpHeaders,
  parseTraceparent,
  resolveTracesUrl,
  scrubText,
  setTelemetryClientForTest,
  SPAN_KIND_SERVER,
  TelemetryClient,
  withSpan,
} from "../dist/lib/telemetry.js";

test("parseTraceparent validates W3C traceparent headers", () => {
  const ctx = parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
  assert.deepEqual(ctx, {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: "00f067aa0ba902b7",
  });
  assert.equal(parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01"), null);
  assert.equal(parseTraceparent("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"), null);
  assert.equal(parseTraceparent("bad"), null);
});

test("scrubText, resolveTracesUrl, and parseOtlpHeaders protect secrets", () => {
  assert.equal(
    scrubText("Bearer tok_12345 and ?token=abc999 and pw=my-secret-pw", ["my-secret-pw"]),
    "Bearer [REDACTED] and ?token=[REDACTED] and pw=[REDACTED]",
  );
  assert.equal(resolveTracesUrl("http://otel:4318/"), "http://otel:4318/v1/traces");
  assert.equal(resolveTracesUrl("http://otel:4318/v1/traces"), "http://otel:4318/v1/traces");
  assert.deepEqual(parseOtlpHeaders("x-key=abc, env=prod"), { "x-key": "abc", env: "prod" });
});

test("TelemetryClient emits scrubbed OTLP protojson spans and honors Bearer auth", async () => {
  const batches = [];
  const prev = new TelemetryClient({
    endpoint: "https://otel.example.test",
    serviceName: "purdue-mcp-test",
    secrets: ["super-secret-totp"],
    flushIntervalMs: 60_000,
    fetchImpl: async (url, init) => {
      batches.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response("{}", { status: 200 });
    },
  });
  setTelemetryClientForTest(prev);

  try {
    await withSpan(
      "http.mcp",
      {
        kind: SPAN_KIND_SERVER,
        attributes: {
          "http.route": "/mcp",
          "auth.token": "should-be-redacted",
          "detail": "leaked super-secret-totp here",
        },
      },
      async () => "ok",
    );
    await prev.flush();

    assert.equal(batches.length, 1);
    assert.equal(batches[0].url, "https://otel.example.test/v1/traces");
    const serialized = JSON.stringify(batches[0].body);
    assert.equal(serialized.includes("should-be-redacted"), false);
    assert.equal(serialized.includes("super-secret-totp"), false);
    assert.match(serialized, /purdue-mcp-test/);
  } finally {
    await prev.shutdown();
  }

  assert.equal(isAuthorizedBearer(undefined, ""), true);
  assert.equal(isAuthorizedBearer("Bearer my-token-123", "my-token-123"), true);
  assert.equal(isAuthorizedBearer("Bearer wrong", "my-token-123"), false);
  assert.equal(isAuthorizedBearer(undefined, "my-token-123"), false);
});
