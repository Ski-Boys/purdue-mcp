import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getJSON } from "../lib/http.js";
import { campusNowLabel } from "../lib/time.js";
import { text, type ToolResult } from "../lib/result.js";

const WAITZ_URL = "https://waitz.io/live/purdue";

const SPACE_ALIASES: Record<string, string[]> = {
  walc: ["wilmeth active learning center", "walc"],
  hsse: ["hsse library", "humanities"],
  hicks: ["hicks library", "hik"],
  hiks: ["hicks library"],
  avtech: ["avtech library", "aviation"],
  vetmed: ["vetmed library", "veterinary"],
  parrish: ["parrish library", "krannert"],
  math: ["math library"],
  dining: ["dining", "earhart", "ford", "hillenbrand", "wiley", "windsor"],
};

export type WaitzRawZone = {
  id?: number;
  name?: string;
  abbreviation?: string;
  people?: number;
  capacity?: number;
  percentage?: number;
  busyness?: number;
  isAvailable?: boolean;
  isOpen?: boolean;
  hourSummary?: string;
  subLocs?: WaitzRawZone[] | boolean | null;
};

export type WaitzZone = {
  id: number;
  name: string;
  people: number;
  capacity: number;
  percent: number;
  isOpen: boolean;
  hourSummary: string;
};

export type WaitzLocation = WaitzZone & {
  zones: WaitzZone[];
};

/**
 * Waitz reports `percentage` as a 0..1 ratio (e.g. `0.02` for 2%). Compute the
 * integer 0..100+ percentage from people/capacity when capacity is positive,
 * falling back to scaling `rawPercentage` when needed.
 */
export function computeWaitzPercent(
  people: number | undefined,
  capacity: number | undefined,
  rawPercentage: number | undefined,
): number {
  const cap = Number(capacity ?? 0);
  const ppl = Number(people ?? 0);
  if (cap > 0) return Math.round((ppl / cap) * 100);
  const raw = Number(rawPercentage ?? 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return raw <= 1 ? Math.round(raw * 100) : Math.round(raw);
}

function normalizeZone(raw: WaitzRawZone): WaitzZone {
  const people = Number(raw.people ?? 0);
  const capacity = Number(raw.capacity ?? 0);
  return {
    id: Number(raw.id ?? 0),
    name: (raw.name ?? "Unknown").trim(),
    people,
    capacity,
    percent: computeWaitzPercent(people, capacity, raw.percentage),
    isOpen: Boolean(raw.isOpen),
    hourSummary: (raw.hourSummary ?? (raw.isOpen ? "open" : "closed")).trim(),
  };
}

/**
 * Normalize Waitz locations, safely handling venues whose `subLocs` field is
 * `false` (e.g. AvTech Library, Hicks Library) instead of an array.
 */
export function normalizeWaitzLocations(rawList: WaitzRawZone[] | null | undefined): WaitzLocation[] {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((loc) => loc && loc.name)
    .map((loc) => ({
      ...normalizeZone(loc),
      zones: Array.isArray(loc.subLocs)
        ? loc.subLocs.filter((z) => z && z.name).map(normalizeZone)
        : [],
    }));
}

function bar(p: number): string {
  const filled = Math.max(0, Math.min(10, Math.round(p / 10)));
  return "█".repeat(filled) + "░".repeat(10 - filled);
}

function matchesSpaceQuery(name: string, queryLower: string): boolean {
  const lower = name.toLowerCase();
  if (lower.includes(queryLower)) return true;
  const aliases = SPACE_ALIASES[queryLower];
  return aliases ? aliases.some((a) => lower.includes(a)) : false;
}

export function formatWaitzLocations(
  locations: WaitzLocation[],
  opts: { query?: string; openOnly?: boolean } = {},
): string {
  const q = opts.query?.trim().toLowerCase() ?? "";
  const openOnly = opts.openOnly === true;

  const filtered: WaitzLocation[] = [];
  for (const loc of locations) {
    const locMatches = !q || matchesSpaceQuery(loc.name, q);
    let zones = loc.zones;

    if (q && !locMatches) {
      zones = zones.filter((z) => matchesSpaceQuery(z.name, q));
      if (!zones.length) continue;
    }

    if (openOnly) {
      if (loc.zones.length) {
        zones = zones.filter((z) => z.isOpen);
        if (!zones.length && !loc.isOpen) continue;
      } else if (!loc.isOpen) {
        continue;
      }
    }

    filtered.push({ ...loc, zones });
  }

  if (!filtered.length) {
    return `No Waitz spaces match${opts.query ? ` "${opts.query}"` : ""}${openOnly ? " (open only)" : ""}.`;
  }

  const blocks = filtered.map((loc) => {
    const status = loc.isOpen ? loc.hourSummary : loc.hourSummary || "closed";
    const header = `${bar(loc.percent)} ${String(loc.percent).padStart(3)}%  ${loc.name} — ${loc.people}/${loc.capacity} (${status})`;
    if (!loc.zones.length) return header;
    const subLines = loc.zones.map((z) => {
      const zStatus = z.isOpen ? "open" : z.hourSummary || "closed";
      return `    ${bar(z.percent)} ${String(z.percent).padStart(3)}%  ${z.name} — ${z.people}/${z.capacity} (${zStatus})`;
    });
    return `${header}\n${subLines.join("\n")}`;
  });

  return `Purdue live space occupancy (Waitz) — ${campusNowLabel()}\n\n${blocks.join("\n\n")}`;
}

export function registerSpaces(server: McpServer) {
  server.registerTool(
    "space_occupancy",
    {
      title: "Live library & dining crowding",
      description:
        "Live floor-by-floor occupancy and headcount for Purdue libraries (WALC including 2nd Floor Open Computers, HSSE, Hicks, Parrish, Math, VetMed, AvTech) and dining courts (Earhart, Ford, Hillenbrand, Wiley, Windsor). Source: Waitz / Purdue OpenSeat.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Filter by building or zone, e.g. 'WALC', 'Open Computers', 'HSSE', 'Wiley'."),
        open_only: z
          .boolean()
          .optional()
          .describe("Only show currently open buildings and zones. Default false."),
      },
    },
    async ({ query, open_only }): Promise<ToolResult> => {
      const payload = await getJSON<{ data?: WaitzRawZone[] }>(WAITZ_URL, { ttlMs: 30_000 });
      const locations = normalizeWaitzLocations(payload.data);
      return text(formatWaitzLocations(locations, { query, openOnly: open_only }));
    },
  );
}
