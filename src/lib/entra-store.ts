import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";

export type StoredServiceId = "banner" | "syllabus" | "unitime" | "selfservice";

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface StoredServiceSession {
  service: StoredServiceId;
  cookieHeader: string;
  cookies: StoredCookie[];
  origin: string;
  capturedAt: string;
}

export interface EntraStoreData {
  version: 1;
  services: Partial<Record<StoredServiceId, StoredServiceSession>>;
  cooldownUntil: string | null;
  cooldownReason: string | null;
  entraPersistentExpires: string | null;
  entraCookies?: StoredCookie[];
}

export interface EntraStoreOptions {
  dir?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface LockOptions extends EntraStoreOptions {
  staleMs?: number;
  waitTimeoutMs?: number;
  pollMs?: number;
  wait?: boolean;
}

interface EncryptedEnvelope {
  version: 1;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
}

interface LockFilePayload {
  pid: number;
  token: string;
  createdAt: string;
  host: string;
}

export const MFA_COOLDOWN_MS = 5 * 60 * 1000;
const STORE_AAD = Buffer.from("purdue-mcp-entra-store-v1", "utf8");
const DEFAULT_STALE_LOCK_MS = 180_000;
const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_MS = 150;

const inProcessQueues = new Map<string, Promise<unknown>>();

export function defaultEntraCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.PURDUE_MCP_SESSION_DIR?.trim();
  if (custom) return custom;
  return join(homedir(), ".cache", "purdue-mcp");
}

export function getStorePaths(opts: EntraStoreOptions = {}) {
  const dir = opts.dir ?? defaultEntraCacheDir(opts.env);
  return {
    dir,
    storeFile: join(dir, "entra-session.enc.json"),
    keyFile: join(dir, "session.key"),
    lockFile: join(dir, "auth.lock"),
    profileDir: join(dir, "entra-profile"),
  };
}

function emptyStore(): EntraStoreData {
  return {
    version: 1,
    services: {},
    cooldownUntil: null,
    cooldownReason: null,
    entraPersistentExpires: null,
  };
}

function bestEffortChmod(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // Best-effort on filesystems/platforms with restricted POSIX permission support.
  }
}

export function ensureCacheDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  bestEffortChmod(dir, 0o700);
}

/** Write a file atomically via a temporary sibling file + rename. */
export function atomicWriteFile(filePath: string, content: string | Buffer, mode = 0o600): void {
  ensureCacheDir(dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmpPath, content, { mode });
    bestEffortChmod(tmpPath, mode);
    renameSync(tmpPath, filePath);
    bestEffortChmod(filePath, mode);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error.
    }
    throw err;
  }
}

function parseKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Entra encryption key is empty");
  }
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const b64 = Buffer.from(trimmed, "base64");
  if (b64.length === 32 && b64.toString("base64").replace(/=+$/, "") === trimmed.replace(/=+$/, "")) {
    return b64;
  }
  return createHash("sha256").update(trimmed, "utf8").digest();
}

/** Resolve the 32-byte AES-256-GCM key from `PURDUE_ENTRA_KEY` or `session.key`. */
export function resolveEncryptionKey(opts: EntraStoreOptions = {}): Buffer {
  const env = opts.env ?? process.env;
  const envKey = env.PURDUE_ENTRA_KEY?.trim();
  if (envKey) {
    return parseKeyMaterial(envKey);
  }

  const { dir, keyFile } = getStorePaths(opts);
  ensureCacheDir(dir);

  if (existsSync(keyFile)) {
    const existing = readFileSync(keyFile, "utf8");
    bestEffortChmod(keyFile, 0o600);
    return parseKeyMaterial(existing);
  }

  const generated = randomBytes(32).toString("hex");
  try {
    const fd = openSync(keyFile, "wx", 0o600);
    try {
      writeFileSync(fd, `${generated}\n`, { encoding: "utf8" });
    } finally {
      closeSync(fd);
    }
    bestEffortChmod(keyFile, 0o600);
    return Buffer.from(generated, "hex");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      const existing = readFileSync(keyFile, "utf8");
      return parseKeyMaterial(existing);
    }
    throw err;
  }
}

export function encryptStorePayload(data: EntraStoreData, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(STORE_AAD);
  const plaintext = Buffer.from(JSON.stringify(data), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const envelope: EncryptedEnvelope = {
    version: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
  return `${JSON.stringify(envelope, null, 2)}\n`;
}

export function decryptStorePayload(raw: string, key: Buffer): EntraStoreData {
  let envelope: Partial<EncryptedEnvelope>;
  try {
    envelope = JSON.parse(raw) as Partial<EncryptedEnvelope>;
  } catch {
    throw new Error("Encrypted Entra session store is not valid JSON");
  }

  if (
    envelope.version !== 1 ||
    envelope.alg !== "aes-256-gcm" ||
    typeof envelope.iv !== "string" ||
    typeof envelope.tag !== "string" ||
    typeof envelope.ciphertext !== "string"
  ) {
    throw new Error("Encrypted Entra session store has invalid envelope metadata");
  }

  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Encrypted Entra session store has invalid IV or auth tag length");
  }

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(STORE_AAD);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  const parsed = JSON.parse(plaintext) as Partial<EntraStoreData>;

  return {
    version: 1,
    services: parsed.services && typeof parsed.services === "object" ? parsed.services : {},
    cooldownUntil: typeof parsed.cooldownUntil === "string" ? parsed.cooldownUntil : null,
    cooldownReason: typeof parsed.cooldownReason === "string" ? parsed.cooldownReason : null,
    entraPersistentExpires:
      typeof parsed.entraPersistentExpires === "string" ? parsed.entraPersistentExpires : null,
    ...(Array.isArray(parsed.entraCookies) && parsed.entraCookies.length > 0
      ? { entraCookies: parsed.entraCookies }
      : {}),
  };
}

export function readEntraStore(opts: EntraStoreOptions = {}): EntraStoreData {
  const { storeFile } = getStorePaths(opts);
  if (!existsSync(storeFile)) {
    return emptyStore();
  }
  const key = resolveEncryptionKey(opts);
  const raw = readFileSync(storeFile, "utf8");
  return decryptStorePayload(raw, key);
}

export function writeEntraStore(data: EntraStoreData, opts: EntraStoreOptions = {}): void {
  const { storeFile } = getStorePaths(opts);
  const key = resolveEncryptionKey(opts);
  const serialized = encryptStorePayload(data, key);
  atomicWriteFile(storeFile, serialized, 0o600);
}

export function updateEntraStore(
  mutator: (current: EntraStoreData) => EntraStoreData,
  opts: EntraStoreOptions = {},
): EntraStoreData {
  const current = readEntraStore(opts);
  const next = mutator(current);
  writeEntraStore(next, opts);
  return next;
}

export function getServiceSession(
  service: StoredServiceId,
  opts: EntraStoreOptions = {},
): StoredServiceSession | null {
  const store = readEntraStore(opts);
  return store.services[service] ?? null;
}

export function getEntraIdpCookies(opts: EntraStoreOptions = {}): StoredCookie[] {
  const nowSec = (opts.now ?? Date.now)() / 1000;
  const cookies = readEntraStore(opts).entraCookies ?? [];
  return cookies.filter(
    (c) => typeof c.expires !== "number" || c.expires <= 0 || c.expires > nowSec,
  );
}

export function saveServiceSession(
  session: StoredServiceSession,
  entraPersistentExpires?: string | null,
  opts: EntraStoreOptions = {},
  entraCookies?: StoredCookie[],
): EntraStoreData {
  return updateEntraStore(
    (store) => ({
      ...store,
      services: {
        ...store.services,
        [session.service]: session,
      },
      cooldownUntil: null,
      cooldownReason: null,
      ...(entraPersistentExpires !== undefined ? { entraPersistentExpires } : {}),
      ...(entraCookies !== undefined ? { entraCookies } : {}),
    }),
    opts,
  );
}

export function clearServiceSessions(
  service?: StoredServiceId,
  opts: EntraStoreOptions = {},
): void {
  const { storeFile, profileDir } = getStorePaths(opts);
  if (service === undefined) {
    try {
      if (existsSync(storeFile)) unlinkSync(storeFile);
    } catch {
      // Ignore missing store file.
    }
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // Ignore profile cleanup errors (e.g. locked files on Windows).
    }
    return;
  }

  if (!existsSync(storeFile)) return;
  updateEntraStore((store) => {
    const services = { ...store.services };
    delete services[service];
    return {
      ...store,
      services,
    };
  }, opts);
}

export function getMfaCooldown(opts: EntraStoreOptions = {}): {
  active: boolean;
  until: string | null;
  remainingMs: number;
  reason: string | null;
} {
  const now = (opts.now ?? Date.now)();
  const store = readEntraStore(opts);
  if (!store.cooldownUntil) {
    return { active: false, until: null, remainingMs: 0, reason: null };
  }
  const untilMs = Date.parse(store.cooldownUntil);
  if (!Number.isFinite(untilMs) || untilMs <= now) {
    return { active: false, until: null, remainingMs: 0, reason: null };
  }
  return {
    active: true,
    until: store.cooldownUntil,
    remainingMs: untilMs - now,
    reason: store.cooldownReason,
  };
}

export function setMfaCooldown(
  reason: string,
  opts: EntraStoreOptions & { durationMs?: number } = {},
): string {
  const now = (opts.now ?? Date.now)();
  const duration = opts.durationMs ?? MFA_COOLDOWN_MS;
  const until = new Date(now + duration).toISOString();
  updateEntraStore(
    (store) => ({
      ...store,
      cooldownUntil: until,
      cooldownReason: reason,
    }),
    opts,
  );
  return until;
}

export function clearMfaCooldown(opts: EntraStoreOptions = {}): void {
  const { storeFile } = getStorePaths(opts);
  if (!existsSync(storeFile)) return;
  updateEntraStore(
    (store) => ({
      ...store,
      cooldownUntil: null,
      cooldownReason: null,
    }),
    opts,
  );
}

/** Extract `ESTSAUTHPERSISTENT` expiration as an ISO timestamp if present. */
export function extractEntraPersistentExpires(
  cookies: ReadonlyArray<{ name: string; expires?: number }>,
): string | null {
  const match = cookies.find((c) => c.name.toUpperCase() === "ESTSAUTHPERSISTENT");
  if (!match || typeof match.expires !== "number" || !Number.isFinite(match.expires) || match.expires <= 0) {
    return null;
  }
  const ms = match.expires > 1e12 ? match.expires : match.expires * 1000;
  return new Date(ms).toISOString();
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function isLockStale(lockFile: string, staleMs: number, now: number): boolean {
  try {
    const raw = readFileSync(lockFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
    if (typeof parsed.pid !== "number" || typeof parsed.createdAt !== "string") {
      return true;
    }
    const createdMs = Date.parse(parsed.createdAt);
    if (!Number.isFinite(createdMs) || now - createdMs > staleMs) {
      return true;
    }
    // Only check local PID liveness if created on the same host.
    if ((!parsed.host || parsed.host === hostname()) && !isPidAlive(parsed.pid)) {
      return true;
    }
    return false;
  } catch {
    try {
      const st = statSync(lockFile);
      return now - st.mtimeMs > Math.min(staleMs, 5_000);
    } catch {
      return true;
    }
  }
}

export class EntraLockBusyError extends Error {
  constructor(lockFile: string) {
    super(`Entra authentication lock is busy (${lockFile})`);
    this.name = "EntraLockBusyError";
  }
}

/**
 * Acquire the file-based single-flight `auth.lock` (plus an in-process queue
 * so concurrent callers in the same PID serialize cleanly).
 */
export async function withAuthLock<T>(
  fn: () => Promise<T>,
  opts: LockOptions = {},
): Promise<T> {
  const { dir, lockFile } = getStorePaths(opts);
  const nowFn = opts.now ?? Date.now;
  const staleMs = opts.staleMs ?? DEFAULT_STALE_LOCK_MS;
  const waitTimeoutMs = opts.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const shouldWait = opts.wait ?? true;

  const runWithFileLock = async (): Promise<T> => {
    ensureCacheDir(dir);
    const token = randomBytes(8).toString("hex");
    const deadline = nowFn() + waitTimeoutMs;

    while (true) {
      const payload: LockFilePayload = {
        pid: process.pid,
        token,
        createdAt: new Date(nowFn()).toISOString(),
        host: hostname(),
      };

      try {
        const fd = openSync(lockFile, "wx", 0o600);
        try {
          writeFileSync(fd, `${JSON.stringify(payload)}\n`, "utf8");
        } finally {
          closeSync(fd);
        }
        bestEffortChmod(lockFile, 0o600);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw err;

        if (isLockStale(lockFile, staleMs, nowFn())) {
          try {
            unlinkSync(lockFile);
          } catch {
            // Another waiter may have unlinked it first.
          }
          continue;
        }

        if (!shouldWait || nowFn() >= deadline) {
          throw new EntraLockBusyError(lockFile);
        }

        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    }

    try {
      return await fn();
    } finally {
      try {
        if (existsSync(lockFile)) {
          const current = JSON.parse(readFileSync(lockFile, "utf8")) as Partial<LockFilePayload>;
          if (current.pid === process.pid && current.token === token) {
            unlinkSync(lockFile);
          }
        }
      } catch {
        // Ignore lock cleanup errors.
      }
    }
  };

  if (!shouldWait) {
    return runWithFileLock();
  }

  const prev = inProcessQueues.get(lockFile) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(runWithFileLock);
  inProcessQueues.set(lockFile, next);
  try {
    return await next;
  } finally {
    if (inProcessQueues.get(lockFile) === next) {
      inProcessQueues.delete(lockFile);
    }
  }
}
