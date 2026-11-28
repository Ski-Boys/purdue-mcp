import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { redactCdpUrl, resolveBrowserBackend } from "../dist/lib/browser.js";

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

test("resolveBrowserBackend ignores placeholder license keys and returns none when unconfigured", () => {
  const withNone = resolveBrowserBackend(
    { CLOAKBROWSER_LICENSE_KEY: "  placeholder  " },
    { isBinaryInstalled: () => false, fileExists: () => false },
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
