import { createHmac } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_MAP = new Map<string, number>(
  [...BASE32_ALPHABET].map((ch, idx) => [ch, idx]),
);

export type TotpAlgorithm = "SHA1" | "SHA256" | "SHA512";

export interface ParsedTotpUri {
  secret: string;
  secretBytes: Buffer;
  algorithm: TotpAlgorithm;
  digits: number;
  period: number;
  issuer?: string;
  label: string;
}

/** Decode an RFC 4648 base32 string into raw bytes without echoing secrets on error. */
export function decodeBase32(input: string): Buffer {
  const cleaned = input.replace(/[\s-]+/g, "").toUpperCase();
  if (!cleaned) {
    throw new Error("TOTP secret is empty");
  }
  const unpadded = cleaned.replace(/=+$/, "");
  if (!unpadded || !/^[A-Z2-7]+$/.test(unpadded)) {
    throw new Error("Invalid base32 TOTP secret");
  }

  let bits = 0;
  let value = 0;
  const out: number[] = [];

  for (const ch of unpadded) {
    const idx = BASE32_MAP.get(ch);
    if (idx === undefined) {
      throw new Error("Invalid base32 TOTP secret");
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  if (out.length === 0) {
    throw new Error("TOTP secret decoded to zero bytes");
  }
  return Buffer.from(out);
}

function normalizeAlgorithm(raw: string | null): TotpAlgorithm {
  const upper = (raw ?? "SHA1").trim().toUpperCase();
  if (upper === "SHA1" || upper === "SHA256" || upper === "SHA512") {
    return upper;
  }
  throw new Error(`Unsupported TOTP algorithm: ${upper}`);
}

function normalizeDigits(raw: string | null): number {
  if (!raw) return 6;
  const n = Number(raw);
  if (!Number.isInteger(n) || (n !== 6 && n !== 8)) {
    throw new Error(`Unsupported TOTP digits: ${raw}`);
  }
  return n;
}

function normalizePeriod(raw: string | null): number {
  if (!raw) return 30;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > 300) {
    throw new Error(`Invalid TOTP period: ${raw}`);
  }
  return n;
}

/**
 * Normalize either a bare base32 secret or an `otpauth://totp/...` URI
 * into a canonical `otpauth://totp/...` URI.
 */
export function normalizeTotpEnrollment(input: string, username?: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("TOTP enrollment value is empty");
  }

  if (/^otpauth:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error("Invalid otpauth:// TOTP URI");
    }
    if (url.protocol.toLowerCase() !== "otpauth:" || url.hostname.toLowerCase() !== "totp") {
      throw new Error("Only otpauth://totp/ URIs are supported");
    }

    const rawSecret = url.searchParams.get("secret");
    if (!rawSecret) {
      throw new Error("otpauth:// URI is missing required secret parameter");
    }
    // Validate and canonicalize base32 secret.
    decodeBase32(rawSecret);
    const cleanSecret = rawSecret.replace(/[\s-]+/g, "").replace(/=+$/, "").toUpperCase();

    const algorithm = normalizeAlgorithm(url.searchParams.get("algorithm"));
    const digits = normalizeDigits(url.searchParams.get("digits"));
    const period = normalizePeriod(url.searchParams.get("period"));
    const issuer = url.searchParams.get("issuer")?.trim();

    const rawLabel = decodeURIComponent(url.pathname.replace(/^\/+/, "")).trim();
    const account = username?.trim() || "user";
    const label = rawLabel || (issuer ? `${issuer}:${account}` : `Purdue:${account}`);

    const params = new URLSearchParams({
      secret: cleanSecret,
      ...(issuer ? { issuer } : {}),
      algorithm,
      digits: String(digits),
      period: String(period),
    });
    return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`;
  }

  // Bare base32 secret
  decodeBase32(trimmed);
  const cleanSecret = trimmed.replace(/[\s-]+/g, "").replace(/=+$/, "").toUpperCase();
  const account = username?.trim() || "user";
  const label = `Purdue:${account}`;
  const params = new URLSearchParams({
    secret: cleanSecret,
    issuer: "Purdue",
    algorithm: "SHA1",
    digits: "6",
    period: "30",
  });
  return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`;
}

/** Parse a normalized `otpauth://totp/...` URI (or bare base32 secret) into parameters. */
export function parseTotpUri(uriOrSecret: string): ParsedTotpUri {
  const canonical = /^otpauth:\/\//i.test(uriOrSecret.trim())
    ? normalizeTotpEnrollment(uriOrSecret)
    : normalizeTotpEnrollment(uriOrSecret);
  const url = new URL(canonical);
  const secret = url.searchParams.get("secret")!;
  const secretBytes = decodeBase32(secret);
  const algorithm = normalizeAlgorithm(url.searchParams.get("algorithm"));
  const digits = normalizeDigits(url.searchParams.get("digits"));
  const period = normalizePeriod(url.searchParams.get("period"));
  const issuer = url.searchParams.get("issuer") ?? undefined;
  const label = decodeURIComponent(url.pathname.replace(/^\/+/, ""));

  return { secret, secretBytes, algorithm, digits, period, issuer, label };
}

/** Return the current RFC 6238 TOTP time-step counter for `uri` at `now` ms. */
export function currentTotpStep(uri: string, now: number = Date.now()): number {
  const { period } = parseTotpUri(uri);
  return Math.floor(now / 1000 / period);
}

/**
 * Seconds remaining in the current TOTP time step before a fresh code is generated.
 * `now` is Unix epoch time in milliseconds (defaults to `Date.now()`).
 */
export function secondsUntilFreshCode(uri: string, now: number = Date.now()): number {
  const { period } = parseTotpUri(uri);
  const sec = now / 1000;
  const mod = ((sec % period) + period) % period;
  const remaining = period - mod;
  return remaining === 0 ? period : remaining;
}

/**
 * Generate an RFC 6238 TOTP code using `node:crypto` HMAC.
 * `now` is Unix epoch time in milliseconds (defaults to `Date.now()`).
 */
export function generateTotp(uri: string, now: number = Date.now()): string {
  const { secretBytes, algorithm, digits, period } = parseTotpUri(uri);
  const counter = BigInt(Math.floor(now / 1000 / period));
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter);

  const nodeAlg = algorithm.toLowerCase();
  const hmac = createHmac(nodeAlg, secretBytes).update(counterBuf).digest();

  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binCode =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);

  const mod = 10 ** digits;
  return String(binCode % mod).padStart(digits, "0");
}
