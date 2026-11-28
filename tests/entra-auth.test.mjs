import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildCookieHeader,
  chooseMfaMethodStep,
  domainMatches,
  EntraAuthRequiredError,
  extractTrustDomain,
  getEntraEnvConfig,
  getEntraStatus,
  isAuthChallengeResponse,
  isEllucianPortalUrl,
  needsFreshTotpStep,
  sanitizeUrlForLog,
  signInName,
} from "../dist/lib/entra-auth.js";
import {
  clearMfaCooldown,
  clearServiceSessions,
  decryptStorePayload,
  encryptStorePayload,
  EntraLockBusyError,
  extractEntraPersistentExpires,
  getEntraIdpCookies,
  getMfaCooldown,
  getServiceSession,
  getStorePaths,
  MFA_COOLDOWN_MS,
  readEntraStore,
  resolveEncryptionKey,
  saveServiceSession,
  setMfaCooldown,
  withAuthLock,
  writeEntraStore,
} from "../dist/lib/entra-store.js";
import {
  currentTotpStep,
  decodeBase32,
  generateTotp,
  normalizeTotpEnrollment,
  secondsUntilFreshCode,
} from "../dist/lib/totp.js";

function toBase32(buf) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += alphabet[(value << (5 - bits)) & 31];
  }
  return out;
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "purdue-mcp-entra-test-"));
}

test("RFC 6238 TOTP test vectors for SHA1, SHA256, and SHA512", () => {
  const seed20 = Buffer.from("12345678901234567890", "ascii");
  const seed32 = Buffer.from("12345678901234567890123456789012", "ascii");
  const seed64 = Buffer.from(
    "1234567890123456789012345678901234567890123456789012345678901234",
    "ascii",
  );

  const uriSha1 = `otpauth://totp/Test:sha1?secret=${toBase32(seed20)}&algorithm=SHA1&digits=8&period=30`;
  const uriSha256 = `otpauth://totp/Test:sha256?secret=${toBase32(seed32)}&algorithm=SHA256&digits=8&period=30`;
  const uriSha512 = `otpauth://totp/Test:sha512?secret=${toBase32(seed64)}&algorithm=SHA512&digits=8&period=30`;

  const vectors = [
    [59, "94287082", "46119246", "90693936"],
    [1111111109, "07081804", "68084774", "25091201"],
    [1111111111, "14050471", "67062674", "99943326"],
    [1234567890, "89005924", "91819424", "93441116"],
    [2000000000, "69279037", "90698825", "38618901"],
    [20000000000, "65353130", "77737706", "47863826"],
  ];

  for (const [sec, exp1, exp256, exp512] of vectors) {
    const ms = sec * 1000;
    assert.equal(generateTotp(uriSha1, ms), exp1, `SHA1 @ ${sec}`);
    assert.equal(generateTotp(uriSha256, ms), exp256, `SHA256 @ ${sec}`);
    assert.equal(generateTotp(uriSha512, ms), exp512, `SHA512 @ ${sec}`);
  }
});

test("normalizeTotpEnrollment handles bare base32, otpauth:// URIs, and rejects invalid secrets cleanly", () => {
  const bare = normalizeTotpEnrollment("jbsw y3dp-ehpk 3pxp", "boiler@purdue.edu");
  assert.match(bare, /^otpauth:\/\/totp\/Purdue%3Aboiler%40purdue\.edu\?/);
  const parsedBare = new URL(bare);
  assert.equal(parsedBare.searchParams.get("secret"), "JBSWY3DPEHPK3PXP");
  assert.equal(parsedBare.searchParams.get("digits"), "6");
  assert.equal(parsedBare.searchParams.get("period"), "30");
  assert.equal(parsedBare.searchParams.get("algorithm"), "SHA1");

  const padded = normalizeTotpEnrollment("mfrg gzdf my======", "boiler@purdue.edu");
  assert.equal(new URL(padded).searchParams.get("secret"), "MFRGGZDFMY");
  assert.equal(decodeBase32("MFRGGZDFMY======").toString("ascii"), "abcdef");

  const code = generateTotp(bare, 59_000);
  assert.equal(code.length, 6);
  assert.match(code, /^\d{6}$/);

  const uri = normalizeTotpEnrollment(
    "otpauth://totp/Microsoft:student@purdue.edu?secret=jbswy3dpehpk3pxp&issuer=Microsoft&algorithm=sha256&digits=6&period=30",
  );
  assert.equal(new URL(uri).searchParams.get("algorithm"), "SHA256");
  assert.equal(new URL(uri).searchParams.get("issuer"), "Microsoft");

  assert.equal(secondsUntilFreshCode(bare, 0), 30);
  assert.equal(secondsUntilFreshCode(bare, 26_000), 4);
  assert.equal(secondsUntilFreshCode(bare, 29_000), 1);

  assert.throws(
    () => normalizeTotpEnrollment("not!valid!secret!12345"),
    (err) => err instanceof Error && !err.message.includes("not!valid!secret!12345"),
  );
  assert.throws(() => decodeBase32("JBSW=Y3DP"));
  assert.throws(() => normalizeTotpEnrollment("otpauth://hotp/Test?secret=JBSWY3DPEHPK3PXP"));
  assert.throws(() => decodeBase32("   "));
});

test("AES-256-GCM store encrypts, decrypts, uses PURDUE_ENTRA_KEY, and rejects tampering", () => {
  const dir = makeTempDir();
  try {
    const session = {
      service: "banner",
      cookieHeader: "JSESSIONID=secret-cookie-val; BIGip=xyz",
      cookies: [
        {
          name: "JSESSIONID",
          value: "secret-cookie-val",
          domain: "wl.mypurdue.purdue.edu",
          path: "/",
          expires: Math.floor(Date.now() / 1000) + 3600,
        },
      ],
      origin: "https://wl.mypurdue.purdue.edu",
      capturedAt: new Date().toISOString(),
    };

    saveServiceSession(session, "2026-12-27T00:00:00.000Z", { dir });
    const { storeFile, keyFile } = getStorePaths({ dir });
    assert.equal(existsSync(storeFile), true);
    assert.equal(existsSync(keyFile), true);
    assert.equal(readdirSync(dir).some((f) => f.includes(".tmp.")), false);

    if (process.platform !== "win32") {
      assert.equal(statSync(keyFile).mode & 0o777, 0o600);
      assert.equal(statSync(storeFile).mode & 0o777, 0o600);
    }

    const rawCipherFile = readFileSync(storeFile, "utf8");
    assert.equal(rawCipherFile.includes("secret-cookie-val"), false);
    assert.equal(rawCipherFile.includes("JSESSIONID"), false);

    const loaded = getServiceSession("banner", { dir });
    assert.deepEqual(loaded, session);
    assert.equal(readEntraStore({ dir }).entraPersistentExpires, "2026-12-27T00:00:00.000Z");

    // Tamper ciphertext
    const parsed = JSON.parse(rawCipherFile);
    const tamperedCipher = Buffer.from(parsed.ciphertext, "base64");
    tamperedCipher[0] ^= 0xff;
    writeFileSync(storeFile, JSON.stringify({ ...parsed, ciphertext: tamperedCipher.toString("base64") }));
    assert.throws(() => readEntraStore({ dir }));

    // Tamper auth tag
    const tamperedTag = Buffer.from(parsed.tag, "base64");
    tamperedTag[0] ^= 0xff;
    writeFileSync(storeFile, JSON.stringify({ ...parsed, tag: tamperedTag.toString("base64") }));
    assert.throws(() => readEntraStore({ dir }));

    // PURDUE_ENTRA_KEY override
    const customEnv = { PURDUE_ENTRA_KEY: "0123456789abcdef".repeat(4) };
    const envDir = makeTempDir();
    try {
      const payload = encryptStorePayload(
        {
          version: 1,
          services: { syllabus: { ...session, service: "syllabus" } },
          cooldownUntil: null,
          cooldownReason: null,
          entraPersistentExpires: null,
        },
        resolveEncryptionKey({ dir: envDir, env: customEnv }),
      );
      const dec = decryptStorePayload(payload, resolveEncryptionKey({ dir: envDir, env: customEnv }));
      assert.equal(dec.services.syllabus?.service, "syllabus");
      assert.equal(existsSync(getStorePaths({ dir: envDir }).keyFile), false);
    } finally {
      rmSync(envDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MFA cooldown tracking and single-flight auth.lock with stale PID recovery", async () => {
  const dir = makeTempDir();
  try {
    let fakeNow = 1_700_000_000_000;
    const now = () => fakeNow;

    assert.equal(getMfaCooldown({ dir, now }).active, false);
    setMfaCooldown("bad TOTP", { dir, now });
    const active = getMfaCooldown({ dir, now });
    assert.equal(active.active, true);
    assert.equal(active.remainingMs, MFA_COOLDOWN_MS);
    assert.equal(active.reason, "bad TOTP");

    fakeNow += MFA_COOLDOWN_MS + 1;
    assert.equal(getMfaCooldown({ dir, now }).active, false);

    setMfaCooldown("retry test", { dir, now });
    clearMfaCooldown({ dir });
    assert.equal(getMfaCooldown({ dir, now }).active, false);

    // Concurrent in-process lock serialization
    const order = [];
    await Promise.all([
      withAuthLock(
        async () => {
          order.push("start-1");
          await new Promise((r) => setTimeout(r, 30));
          order.push("end-1");
        },
        { dir },
      ),
      withAuthLock(
        async () => {
          order.push("start-2");
          order.push("end-2");
        },
        { dir },
      ),
    ]);
    assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);

    // Active lock rejects non-waiting acquisition
    const { lockFile } = getStorePaths({ dir });
    writeFileSync(
      lockFile,
      JSON.stringify({
        pid: process.pid,
        token: "other",
        createdAt: new Date(fakeNow).toISOString(),
        host: (await import("node:os")).hostname(),
      }),
    );
    await assert.rejects(
      () => withAuthLock(async () => {}, { dir, now, wait: false }),
      (err) => err instanceof EntraLockBusyError,
    );

    // Stale dead PID lock is automatically cleared
    writeFileSync(
      lockFile,
      JSON.stringify({
        pid: 999_999_999,
        token: "dead",
        createdAt: new Date(fakeNow).toISOString(),
        host: (await import("node:os")).hostname(),
      }),
    );
    let ranAfterDeadLock = false;
    await withAuthLock(
      async () => {
        ranAfterDeadLock = true;
      },
      { dir, now, wait: false },
    );
    assert.equal(ranAfterDeadLock, true);
    assert.equal(existsSync(lockFile), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("getEntraStatus omits all secrets and helpers handle cookies, domains, and auth challenges", async () => {
  const dir = makeTempDir();
  try {
    const env = {
      PURDUE_ENTRA_USERNAME: "secretuser@purdue.edu",
      PURDUE_ENTRA_PASSWORD: "super-secret-password-999",
      PURDUE_ENTRA_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
    };

    const secretCookieVal = "sensitive-banner-cookie-xyz";
    const expEpochSec = 1_800_000_000;
    const persistentIso = extractEntraPersistentExpires([
      { name: "ESTSAUTHPERSISTENT", expires: expEpochSec },
      { name: "OTHER", expires: 1234 },
    ]);
    assert.equal(persistentIso, new Date(expEpochSec * 1000).toISOString());

    saveServiceSession(
      {
        service: "banner",
        cookieHeader: `JSESSIONID=${secretCookieVal}`,
        cookies: [
          {
            name: "JSESSIONID",
            value: secretCookieVal,
            domain: "wl.mypurdue.purdue.edu",
            path: "/",
          },
        ],
        origin: "https://wl.mypurdue.purdue.edu",
        capturedAt: "2026-11-27T12:00:00.000Z",
      },
      persistentIso,
      { dir, env },
    );

    const status = await getEntraStatus({ dir, env });
    assert.equal(status.usernameConfigured, true);
    assert.equal(status.passwordConfigured, true);
    assert.equal(status.totpConfigured, true);
    assert.equal(status.entraPersistentExpires, persistentIso);
    assert.deepEqual(status.services.banner, {
      capturedAt: "2026-11-27T12:00:00.000Z",
      cookieCount: 1,
    });

    const serialized = JSON.stringify(status);
    assert.equal(serialized.includes("secretuser@purdue.edu"), false);
    assert.equal(serialized.includes("super-secret-password-999"), false);
    assert.equal(serialized.includes("JBSWY3DPEHPK3PXP"), false);
    assert.equal(serialized.includes(secretCookieVal), false);

    assert.equal(domainMatches(".mypurdue.purdue.edu", ["wl.mypurdue.purdue.edu"]), true);
    assert.equal(domainMatches("evil.example.com", ["wl.mypurdue.purdue.edu"]), false);
    assert.equal(
      buildCookieHeader([
        { name: "A", value: "1" },
        { name: "B", value: "2" },
      ]),
      "A=1; B=2",
    );

    assert.equal(isAuthChallengeResponse(401, null), true);
    assert.equal(isAuthChallengeResponse(302, "https://login.microsoftonline.com/common/oauth2"), true);
    assert.equal(isAuthChallengeResponse(302, "https://login.microsoft.com/tenant/bridge/fido"), true);
    assert.equal(isAuthChallengeResponse(302, "https://experience.elluciancloud.com/login"), true);
    assert.equal(isAuthChallengeResponse(302, "https://wl.mypurdue.purdue.edu/StudentRegistrationSsb/ssb/term"), false);
    assert.equal(isAuthChallengeResponse(200, null), false);

    assert.equal(getEntraEnvConfig(env).headless, true);
    assert.equal(
      getEntraEnvConfig({ PURDUE_ENTRA_USERNAME: "u", PURDUE_ENTRA_PASSWORD: "p" }).headless,
      false,
    );
    assert.equal(
      getEntraEnvConfig({ ...env, PURDUE_ENTRA_HEADLESS: "false" }).headless,
      false,
    );

    const err = new EntraAuthRequiredError("MFA_NUMBER_MATCH", "Enter 42", "42");
    assert.equal(err.code, "MFA_NUMBER_MATCH");
    assert.equal(err.mfaNumber, "42");

    writeEntraStore(
      {
        version: 1,
        services: {},
        cooldownUntil: null,
        cooldownReason: null,
        entraPersistentExpires: null,
      },
      { dir, env },
    );
    clearServiceSessions(undefined, { dir });
    assert.equal(existsSync(getStorePaths({ dir }).storeFile), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sanitizeUrlForLog strips query/hash/userinfo and isEllucianPortalUrl detects portal vs auth", () => {
  assert.equal(
    sanitizeUrlForLog("https://user:pass@login.microsoftonline.com/common/oauth2/v2.0/authorize?code=secret#state=1"),
    "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
  );
  assert.equal(sanitizeUrlForLog("not-a-url?token=abc#frag"), "not-a-url");

  assert.equal(isEllucianPortalUrl("https://experience.elluciancloud.com/mypurdue"), true);
  assert.equal(isEllucianPortalUrl("https://experience.elluciancloud.com/mypurdue/"), true);
  assert.equal(isEllucianPortalUrl("https://experience.elluciancloud.com/mypurdue/auth"), false);
  assert.equal(isEllucianPortalUrl("https://experience.elluciancloud.com/mypurdue/auth/callback?loginTxId=1"), false);
  assert.equal(isEllucianPortalUrl("https://login.microsoftonline.com/mypurdue"), false);

  assert.equal(signInName("ipang"), "ipang@purdue.edu");
  assert.equal(signInName("ipang@purdue.edu"), "ipang@purdue.edu");
  assert.equal(extractTrustDomain("Do you trust purdue.edu?"), "purdue.edu");
  assert.equal(extractTrustDomain("Sign in to your account"), null);
});

test("chooseMfaMethodStep never falls back to other after selecting code", () => {
  // Verify your identity offers "Use a verification code" and "Other ways to sign in"
  assert.equal(
    chooseMfaMethodStep({ hasCodeOption: true, hasOtherOption: true }, { codeClicks: 0, otherClicks: 0 }),
    "code",
  );

  // While Enter code is transitioning after clicking "code", never fall back to "other"
  assert.equal(
    chooseMfaMethodStep({ hasCodeOption: false, hasOtherOption: true }, { codeClicks: 1, otherClicks: 0 }),
    null,
  );

  // If "code" is still offered (e.g. click didn't navigate), retry "code" up to max (3), never "other"
  assert.equal(
    chooseMfaMethodStep({ hasCodeOption: true, hasOtherOption: true }, { codeClicks: 1, otherClicks: 0 }),
    "code",
  );
  assert.equal(
    chooseMfaMethodStep({ hasCodeOption: true, hasOtherOption: true }, { codeClicks: 2, otherClicks: 0 }),
    "code",
  );
  assert.equal(
    chooseMfaMethodStep({ hasCodeOption: true, hasOtherOption: true }, { codeClicks: 3, otherClicks: 0 }),
    null,
  );

  // On Number Match where only "Sign in another way" is visible, allow "other" (up to 2), then "code"
  assert.equal(
    chooseMfaMethodStep({ hasCodeOption: false, hasOtherOption: true }, { codeClicks: 0, otherClicks: 0 }),
    "other",
  );
  assert.equal(
    chooseMfaMethodStep({ hasCodeOption: false, hasOtherOption: true }, { codeClicks: 0, otherClicks: 1 }),
    "other",
  );
  assert.equal(
    chooseMfaMethodStep({ hasCodeOption: false, hasOtherOption: true }, { codeClicks: 0, otherClicks: 2 }),
    null,
  );
  assert.equal(
    chooseMfaMethodStep({ hasCodeOption: true, hasOtherOption: true }, { codeClicks: 0, otherClicks: 1 }),
    "code",
  );

  // When neither option is visible, wait cleanly
  assert.equal(
    chooseMfaMethodStep({ hasCodeOption: false, hasOtherOption: false }, { codeClicks: 0, otherClicks: 0 }),
    null,
  );
});

test("currentTotpStep and needsFreshTotpStep prevent TOTP replay across logins", () => {
  const uri = "otpauth://totp/Test:replay?secret=JBSWY3DPEHPK3PXP&algorithm=SHA1&digits=6&period=30";
  assert.equal(currentTotpStep(uri, 0), 0);
  assert.equal(currentTotpStep(uri, 30_000), 1);
  assert.equal(currentTotpStep(uri, 59_999), 1);
  assert.equal(currentTotpStep(uri, 60_000), 2);

  assert.equal(needsFreshTotpStep(10, 10, 20, false), true);
  assert.equal(needsFreshTotpStep(11, 10, 20, true), true);
  assert.equal(needsFreshTotpStep(11, 10, 3, false), true);
  assert.equal(needsFreshTotpStep(11, 10, 15, false), false);
  assert.equal(needsFreshTotpStep(11, null, 15, false), false);
});

test("saveServiceSession persists encrypted Entra IdP cookies and filters expired ones", () => {
  const dir = makeTempDir();
  try {
    let fakeNow = 1_700_000_000_000;
    const nowSec = fakeNow / 1000;
    const idpCookies = [
      {
        name: "ESTSAUTHPERSISTENT",
        value: "secret-estsauth-persistent-value",
        domain: ".login.microsoftonline.com",
        path: "/",
        expires: nowSec + 3600,
        httpOnly: true,
        secure: true,
        sameSite: "None",
      },
      {
        name: "STALE_ENTRA",
        value: "expired-cookie",
        domain: ".login.microsoftonline.com",
        path: "/",
        expires: nowSec - 10,
      },
      {
        name: "SESSION_ENTRA",
        value: "session-cookie-val",
        domain: "login.microsoftonline.com",
        path: "/",
      },
    ];
    saveServiceSession(
      {
        service: "banner",
        cookieHeader: "JSESSIONID=abc",
        cookies: [{ name: "JSESSIONID", value: "abc", domain: "apps.mypurdue.purdue.edu", path: "/" }],
        origin: "https://apps.mypurdue.purdue.edu",
        capturedAt: new Date(fakeNow).toISOString(),
      },
      new Date((nowSec + 3600) * 1000).toISOString(),
      { dir, now: () => fakeNow },
      idpCookies,
    );

    const { storeFile } = getStorePaths({ dir });
    const rawCipher = readFileSync(storeFile, "utf8");
    assert.equal(rawCipher.includes("secret-estsauth-persistent-value"), false);

    const loaded = getEntraIdpCookies({ dir, now: () => fakeNow });
    assert.deepEqual(
      loaded.map((c) => c.name),
      ["ESTSAUTHPERSISTENT", "SESSION_ENTRA"],
    );
    assert.equal(loaded[0]?.sameSite, "None");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
