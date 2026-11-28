import assert from "node:assert/strict";
import test from "node:test";
import { findChrome, redactCdpUrl, resolveBrowserBackend } from "../dist/lib/browser.js";

test("resolveBrowserBackend prefers CDP when PURDUE_MCP_CDP_URL is set", () => {
  const backend = resolveBrowserBackend(
    {
      PURDUE_MCP_CDP_URL: "wss://browser.cool.yanni.dev/cdp?token=secret-123",
      CLOAKBROWSER_LICENSE_KEY: "cb_real_key",
    },
    {
      isBinaryInstalled: () => true,
      findChrome: () => "/usr/bin/google-chrome",
    },
  );
  assert.deepEqual(backend, {
    mode: "cdp",
    cdpUrl: "wss://browser.cool.yanni.dev/cdp?token=secret-123",
  });
});

test("resolveBrowserBackend selects cloakbrowser for valid key, cached binary, or binary path", () => {
  assert.deepEqual(
    resolveBrowserBackend(
      { CLOAKBROWSER_LICENSE_KEY: "cb_test_123" },
      { isBinaryInstalled: () => false, findChrome: () => null },
    ),
    { mode: "cloakbrowser", licenseKey: "cb_test_123", binaryPath: undefined, cached: false },
  );

  assert.deepEqual(
    resolveBrowserBackend(
      {},
      { isBinaryInstalled: () => true, findChrome: () => null },
    ),
    { mode: "cloakbrowser", licenseKey: undefined, binaryPath: undefined, cached: true },
  );

  assert.deepEqual(
    resolveBrowserBackend(
      { CLOAKBROWSER_BINARY_PATH: "/opt/cloak/chrome" },
      {
        fileExists: (p) => p === "/opt/cloak/chrome",
        isBinaryInstalled: () => false,
        findChrome: () => null,
      },
    ),
    { mode: "cloakbrowser", licenseKey: undefined, binaryPath: "/opt/cloak/chrome", cached: false },
  );
});

test("resolveBrowserBackend ignores placeholder license keys and falls back cleanly", () => {
  const withChrome = resolveBrowserBackend(
    { CLOAKBROWSER_LICENSE_KEY: "your-key" },
    { isBinaryInstalled: () => false, findChrome: () => "/usr/bin/chromium" },
  );
  assert.deepEqual(withChrome, {
    mode: "system-chrome",
    executablePath: "/usr/bin/chromium",
  });

  const withNone = resolveBrowserBackend(
    { CLOAKBROWSER_LICENSE_KEY: "  placeholder  " },
    { isBinaryInstalled: () => false, findChrome: () => null },
  );
  assert.deepEqual(withNone, { mode: "none" });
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

test("findChrome ignores relative LOCALAPPDATA Chrome path when LOCALAPPDATA is unset", () => {
  const hit = findChrome(
    { PATH: "" },
    (p) => p === "Google\\Chrome\\Application\\chrome.exe",
    "win32",
  );
  assert.equal(hit, null);
});
