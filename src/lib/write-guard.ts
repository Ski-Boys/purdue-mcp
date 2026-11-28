import { createHash, randomBytes } from "node:crypto";

export type ConfirmTokenKind = "crf_update" | "schedule_change";

export interface ConfirmRecord<T = unknown> {
  token: string;
  kind: ConfirmTokenKind;
  termCode: string;
  baselineHash: string;
  plan: T;
  summary: string;
  createdAt: number;
  expiresAt: number;
  used: boolean;
}

const DEFAULT_TTL_MS = 3 * 60 * 1000;
const MAX_TOKENS = 64;

/** Return true only when PURDUE_MCP_ALLOW_WRITES is explicitly set to "true" or "1". */
export function isUnitimeWritesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PURDUE_MCP_ALLOW_WRITES?.trim().toLowerCase() ?? "";
  return raw === "true" || raw === "1";
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalize(v);
      }
    }
    return out;
  }
  return value;
}

/** Deterministic SHA-256 hex digest over canonically sorted JSON. */
export function hashState(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(value)))
    .digest("hex");
}

/**
 * Extract normalized `"SUBJ NNNNN"` course code if the text names a course
 * (returns `null` for Free Time strings or blanks).
 */
export function extractCourseCode(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /^free\b/i.test(trimmed)) return null;
  const m = /^([A-Za-z&]{2,6})\s*-?\s*(\d{1,5})([A-Za-z]?)\b/.exec(trimmed);
  if (!m) return null;
  const subject = m[1].toUpperCase();
  const digits = m[2].length < 5 ? m[2].padEnd(5, "0") : m[2];
  const suffix = m[3] ? m[3].toUpperCase() : "";
  return `${subject} ${digits}${suffix}`;
}

/** Normalize a course code (e.g. `"cs 381"` -> `"CS 38100"`) or uppercased label. */
export function normalizeCourseKey(raw: string): string {
  return extractCourseCode(raw) ?? raw.trim().replace(/\s+/g, " ").toUpperCase();
}

/**
 * Verify zero existing courses were dropped between `beforeCourses` and `afterCourses`.
 * Free Time entries are ignored by course-code normalization.
 */
export function assertNoCourseDropped(
  beforeCourses: readonly string[],
  afterCourses: readonly string[],
): { ok: true } | { ok: false; dropped: string[] } {
  const afterSet = new Set(
    afterCourses
      .map(extractCourseCode)
      .filter((c): c is string => Boolean(c)),
  );
  const droppedSet = new Set<string>();
  for (const raw of beforeCourses) {
    const code = extractCourseCode(raw);
    if (code && !afterSet.has(code)) {
      droppedSet.add(code);
    }
  }
  if (droppedSet.size > 0) {
    return { ok: false, dropped: [...droppedSet] };
  }
  return { ok: true };
}

/**
 * Short-lived single-use confirmation token store tying each previewed plan
 * to the exact live state hash observed during preview (anti-drift + anti-replay).
 */
export class ConfirmTokenStore {
  private readonly records = new Map<string, ConfirmRecord<unknown>>();
  private readonly nowFn: () => number;

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn;
  }

  private pruneExpired(): void {
    const now = this.nowFn();
    for (const [k, rec] of this.records.entries()) {
      if (rec.expiresAt <= now) {
        this.records.delete(k);
      }
    }
  }

  issue<T>(opts: {
    kind: ConfirmTokenKind;
    termCode: string;
    baselineHash: string;
    plan: T;
    summary: string;
    ttlMs?: number;
  }): { token: string; expiresAt: number } {
    this.pruneExpired();
    if (this.records.size >= MAX_TOKENS) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey) this.records.delete(oldestKey);
    }

    const now = this.nowFn();
    const token = `ut_${randomBytes(12).toString("hex")}`;
    const expiresAt = now + (opts.ttlMs ?? DEFAULT_TTL_MS);
    this.records.set(token, {
      token,
      kind: opts.kind,
      termCode: opts.termCode,
      baselineHash: opts.baselineHash,
      plan: opts.plan,
      summary: opts.summary,
      createdAt: now,
      expiresAt,
      used: false,
    });
    return { token, expiresAt };
  }

  peek<T>(token: string): ConfirmRecord<T> | null {
    const rec = this.records.get(token.trim());
    if (!rec) return null;
    if (rec.expiresAt <= this.nowFn()) {
      this.records.delete(rec.token);
      return null;
    }
    return rec as ConfirmRecord<T>;
  }

  consume<T>(opts: {
    token: string;
    kind: ConfirmTokenKind;
    termCode?: string;
    currentBaselineHash: string;
  }): { ok: true; record: ConfirmRecord<T> } | { ok: false; reason: string } {
    const clean = opts.token.trim();
    const rec = this.records.get(clean);
    if (!rec) {
      return { ok: false, reason: "Unknown or expired confirm_token. Run preview_* again." };
    }
    if (rec.used) {
      return {
        ok: false,
        reason: "confirm_token was already used (single-use). Run preview_* again if needed.",
      };
    }
    if (rec.expiresAt <= this.nowFn()) {
      this.records.delete(clean);
      return { ok: false, reason: "confirm_token expired. Run preview_* again for a fresh preview." };
    }
    if (rec.kind !== opts.kind) {
      return {
        ok: false,
        reason: `confirm_token is for ${rec.kind}, not ${opts.kind}.`,
      };
    }
    if (opts.termCode && rec.termCode !== opts.termCode) {
      return {
        ok: false,
        reason: `confirm_token is bound to term ${rec.termCode}, not ${opts.termCode}.`,
      };
    }
    if (rec.baselineHash !== opts.currentBaselineHash) {
      return {
        ok: false,
        reason:
          "Live UniTime state changed since preview_*, so this confirm_token was aborted to prevent overwriting newer state. Re-run preview_*.",
      };
    }
    rec.used = true;
    return { ok: true, record: rec as ConfirmRecord<T> };
  }
}

export const confirmTokenStore = new ConfirmTokenStore();
