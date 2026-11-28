#!/usr/bin/env node
/**
 * `purdue-mcp-auth` — inspect, log in to, or clear cached Purdue Microsoft
 * Entra SSO sessions used by authenticated Banner 9 and Simple Syllabus tools.
 */
import {
  clearEntraSession,
  DEFAULT_ENTRA_SERVICES,
  ensureServiceSession,
  EntraAuthRequiredError,
  getEntraStatus,
  type EntraServiceId,
} from "./lib/entra-auth.js";
import { clearMfaCooldown } from "./lib/entra-store.js";

function usage(): string {
  return [
    "purdue-mcp-auth — manage Purdue Microsoft Entra SSO sessions for purdue-mcp",
    "",
    "Usage:",
    "  purdue-mcp-auth status [--json]",
    "  purdue-mcp-auth login [--service banner|syllabus|unitime|selfservice|all] [--headed]",
    "  purdue-mcp-auth logout [--service banner|syllabus|unitime|selfservice]",
    "  purdue-mcp-auth --help",
    "",
    "Environment variables:",
    "  PURDUE_ENTRA_USERNAME      Purdue username or email (optional for --headed)",
    "  PURDUE_ENTRA_PASSWORD      Purdue password (optional for --headed)",
    "  PURDUE_ENTRA_TOTP_SECRET   Base32 secret or otpauth://totp/... URI (optional)",
    "  PURDUE_ENTRA_REMEMBER_MFA  \"true\" (default) or \"false\"",
    "  PURDUE_ENTRA_HEADLESS      \"true\" (default with username+password+TOTP) or \"false\"",
    "  PURDUE_ENTRA_KEY           Optional AES-256-GCM key override for session store",
  ].join("\n");
}

function getFlagValue(args: string[], name: string): string | undefined {
  const eqPrefix = `--${name}=`;
  const eqMatch = args.find((a) => a.startsWith(eqPrefix));
  if (eqMatch) return eqMatch.slice(eqPrefix.length);

  const idx = args.indexOf(`--${name}`);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("-")) {
    return args[idx + 1];
  }
  return undefined;
}

const VALID_SERVICES: readonly EntraServiceId[] = ["banner", "syllabus", "unitime", "selfservice"];

function parseServicesArg(raw: string | undefined): EntraServiceId[] {
  if (!raw || raw === "all") return [...VALID_SERVICES];
  if ((VALID_SERVICES as readonly string[]).includes(raw)) return [raw as EntraServiceId];
  throw new Error(`Invalid --service "${raw}". Expected banner, syllabus, unitime, selfservice, or all.`);
}

async function runStatus(args: string[]): Promise<void> {
  const status = await getEntraStatus();
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return;
  }

  const lines = [
    "Purdue Entra Auth Status:",
    `  username configured: ${status.usernameConfigured ? "yes" : "no"}`,
    `  password configured: ${status.passwordConfigured ? "yes" : "no"}`,
    `  TOTP configured:     ${status.totpConfigured ? "yes" : "no"}`,
    `  persistent SSO exp:  ${status.entraPersistentExpires ?? "none"}`,
    "  cached services:",
  ];
  const entries = Object.entries(status.services);
  if (entries.length === 0) {
    lines.push("    (none)");
  } else {
    for (const [svc, info] of entries) {
      lines.push(`    - ${svc}: ${info.cookieCount} cookies (captured ${info.capturedAt})`);
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function runLogin(args: string[]): Promise<void> {
  const services = parseServicesArg(getFlagValue(args, "service"));
  const headed = args.includes("--headed");
  // Explicit user login resets any automated MFA cooldown.
  clearMfaCooldown();

  for (const service of services) {
    const config = DEFAULT_ENTRA_SERVICES[service];
    const session = await ensureServiceSession(config, {
      forceRefresh: true,
      ...(headed ? { headless: false } : {}),
      onStatus: (msg) => console.log(msg),
    });
    console.log(
      `[ok] ${session.service}: ${session.cookies.length} cookies captured for ${session.origin} at ${session.capturedAt}`,
    );
  }
}

async function runLogout(args: string[]): Promise<void> {
  const rawService = getFlagValue(args, "service");
  if (rawService !== undefined && !(VALID_SERVICES as readonly string[]).includes(rawService)) {
    throw new Error(`Invalid --service "${rawService}". Expected banner, syllabus, unitime, or selfservice.`);
  }
  const service = rawService as EntraServiceId | undefined;
  await clearEntraSession(service);
  console.log(service ? `Cleared cached Entra session for ${service}.` : "Cleared all cached Entra sessions.");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.log(usage());
    return;
  }

  const command = args[0];
  if (command === "status") {
    await runStatus(args.slice(1));
    return;
  }
  if (command === "login") {
    await runLogin(args.slice(1));
    return;
  }
  if (command === "logout") {
    await runLogout(args.slice(1));
    return;
  }

  throw new Error(`Unknown command "${command}". Run \`purdue-mcp-auth --help\` for usage.`);
}

main().catch((err) => {
  if (err instanceof EntraAuthRequiredError) {
    console.error(`purdue-mcp-auth [${err.code}]: ${err.message}`);
  } else {
    console.error(`purdue-mcp-auth: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exitCode = 1;
});
