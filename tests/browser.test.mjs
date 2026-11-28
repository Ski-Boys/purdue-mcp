import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  buildFetchShellUrl,
  buildWebResponseFromBrowserResult,
  cleanEnvValue,
  isForbiddenBrowserFetchHeader,
  parseCookieHeader,
  redactCdpUrl,
  resolveBrowserBackend,
  sanitizeBrowserFetchHeaders,
} from "../dist/lib/browser.js";

test("resolveBrowserBackend prefers CDP when PURDUE_MCP_CDP_URL is set", () => {
  const backend = resolveBrowserBackend(
    {
      PURDUE_MCP_CDP_URL: "wss://browser.cool.yanni.dev/cdp?token=secret-123",
      CLOAKBROWSER_LICENSE_KEY: "cb_real_key",
    },
    {
      isBinaryInstalled: () => true,
      fileExists: () => true,
    },
  );
  assert.deepEqual(backend, {
    mode: "cdp",
    cdpUrl: "wss://browser.cool.yanni.dev/cdp?token=secret-123",
  });
});

test("resolveBrowserBackend selects cloakbrowser for valid key, cached binary, binary path, or license file", () => {
  assert.deepEqual(
    resolveBrowserBackend(
      { CLOAKBROWSER_LICENSE_KEY: "cb_test_123" },
      { isBinaryInstalled: () => false, fileExists: () => false },
    ),
    {
      mode: "cloakbrowser",
      licenseKey: "cb_test_123",
      binaryPath: undefined,
      cached: false,
      hasLicenseFile: false,
    },
  );

  assert.deepEqual(
    resolveBrowserBackend(
      {},
      { isBinaryInstalled: () => true, fileExists: () => false },
    ),
    {
      mode: "cloakbrowser",
      licenseKey: undefined,
      binaryPath: undefined,
      cached: true,
      hasLicenseFile: false,
    },
  );

  assert.deepEqual(
    resolveBrowserBackend(
      { CLOAKBROWSER_BINARY_PATH: "/opt/cloak/chrome" },
      {
        fileExists: (p) => p === "/opt/cloak/chrome",
        isBinaryInstalled: () => false,
      },
    ),
    {
      mode: "cloakbrowser",
      licenseKey: undefined,
      binaryPath: "/opt/cloak/chrome",
      cached: false,
      hasLicenseFile: false,
    },
  );

  assert.deepEqual(
    resolveBrowserBackend(
      { CLOAKBROWSER_CACHE_DIR: "/data/cloakbrowser" },
      {
        fileExists: (p) => p === join("/data/cloakbrowser", "license.key"),
        isBinaryInstalled: () => false,
      },
    ),
    {
      mode: "cloakbrowser",
      licenseKey: undefined,
      binaryPath: undefined,
      cached: false,
      hasLicenseFile: true,
    },
  );
});

test("resolveBrowserBackend ignores placeholder and UNSET keys and returns none when unconfigured", () => {
  assert.equal(cleanEnvValue("UNSET"), undefined);
  assert.equal(cleanEnvValue("  placeholder  "), undefined);
  const withUnset = resolveBrowserBackend(
    { CLOAKBROWSER_LICENSE_KEY: "UNSET" },
    { isBinaryInstalled: () => false, fileExists: () => false },
  );
  assert.deepEqual(withUnset, { mode: "none" });
});

test("redactCdpUrl strips token query strings and userinfo", () => {
  assert.equal(
    redactCdpUrl("wss://user:pass@browser.cool.yanni.dev/cdp?token=abc123"),
    "wss://redacted:redacted@browser.cool.yanni.dev/cdp?redacted",
  );
  assert.equal(
    redactCdpUrl("not a url?token=abc123&foo=bar"),
    "not a url?token=redacted&foo=bar",
  );
});

test("browserFetch header sanitization, cookie parsing, and binary Response reconstruction", async () => {
  assert.equal(isForbiddenBrowserFetchHeader("User-Agent"), true);
  assert.equal(isForbiddenBrowserFetchHeader("Sec-CH-UA"), true);
  assert.equal(isForbiddenBrowserFetchHeader("Accept"), false);

  const safe = sanitizeBrowserFetchHeaders({
    "User-Agent": "Custom",
    Cookie: "a=1",
    Referer: "https://example.com",
    Accept: "application/json",
    "X-Custom": "ok",
  });
  assert.deepEqual(safe, {
    accept: "application/json",
    "x-custom": "ok",
  });

  const cookies = parseCookieHeader("JSESSIONID=abc=123; route=wl", "https://apps.mypurdue.purdue.edu/ssb");
  assert.deepEqual(cookies, [
    { name: "JSESSIONID", value: "abc=123", url: "https://apps.mypurdue.purdue.edu/ssb" },
    { name: "route", value: "wl", url: "https://apps.mypurdue.purdue.edu/ssb" },
  ]);

  assert.equal(
    buildFetchShellUrl("https://www.boilergrades.com/api/grades?course=CS%2038100"),
    "https://www.boilergrades.com/__purdue_mcp_fetch_shell__",
  );

  const binarySample = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
  const res = buildWebResponseFromBrowserResult({
    status: 200,
    statusText: "OK",
    headers: [
      ["content-type", "application/pdf"],
      ["content-encoding", "gzip"],
      ["content-length", "999"],
    ],
    setCookies: ["JSESSIONID=xyz; Path=/; HttpOnly"],
    bodyBase64: binarySample.toString("base64"),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.equal(res.headers.get("content-encoding"), null);
  assert.deepEqual(res.headers.getSetCookie(), ["JSESSIONID=xyz; Path=/; HttpOnly"]);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), binarySample);

  const empty204 = buildWebResponseFromBrowserResult({
    status: 204,
    headers: [],
    bodyBase64: "",
  });
  assert.equal(empty204.status, 204);
  assert.equal(empty204.body, null);
});
