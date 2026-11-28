import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getJSON, stripHtml } from "../lib/http.js";
import { campusNowLabel, campusToday } from "../lib/time.js";
import { text, type ToolResult } from "../lib/result.js";

// Purdue Libraries run Springshare LibCal; the hours and calendar endpoints are public.
const BASE = "https://calendar.lib.purdue.edu";

type Loc = {
  lid: number;
  name: string;
  category: string;
  desc: string | null;
  url: string | null;
  times: { status: string; text?: string; currently_open?: boolean; hours?: { from: string; to: string }[] };
  weeks?: Record<string, { date: string; times: any }>[];
};

type LibEvent = {
  id: number;
  title: string;
  description?: string;
  shortdesc?: string;
  fromTime?: string;
  toTime?: string;
  startdt?: string;
  enddt?: string;
  location?: string;
  calendar?: string;
  presenter?: string;
  url?: string;
  online_event?: boolean;
  registration_enabled?: boolean;
  seats?: number;
  seatsleft?: number;
  seatsleft_text?: string;
  waitlist?: string;
};

/** Common Purdue library acronyms that do not appear verbatim in LibCal's full location titles. */
const LIBRARY_ACRONYMS: Record<string, string[]> = {
  hsse: ["humanities, social sciences and education"],
  walc: ["wilmeth active learning center", "library of engineering and science"],
  hiks: ["hicks undergraduate"],
  hicks: ["hicks undergraduate"],
  math: ["mathematical sciences"],
  vetm: ["veterinary medical"],
  parr: ["parrish"],
  parrish: ["parrish"],
  bcc: ["black cultural center"],
  avtech: ["aviation and transportation technology"],
  loes: ["library of engineering and science"],
};

export function matchesLibraryQuery(name: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const lower = name.toLowerCase();
  if (lower.includes(q)) return true;
  const aliases = LIBRARY_ACRONYMS[q];
  return aliases ? aliases.some((a) => lower.includes(a)) : false;
}

function hoursText(t: Loc["times"]): string {
  if (!t) return "unknown";
  if (t.status === "closed") return "closed";
  if (t.status === "24hours") return "open 24 hours";
  if (t.hours?.length) return t.hours.map((h) => `${h.from}–${h.to}`).join(", ");
  return stripHtml(t.text, 120) || t.status;
}

export function registerLibraries(server: McpServer) {
  server.registerTool(
    "library_hours",
    {
      title: "Purdue library hours",
      description:
        "Today's hours and open/closed status for every Purdue library and study space (WALC, Hicks/HIKS, HSSE, MATH, VETM, Parrish, Archives, …), or a full week's grid. Source: Purdue Libraries LibCal (live).",
      inputSchema: {
        query: z.string().optional().describe("Filter by library name or acronym, e.g. 'WALC', 'HSSE', 'HIKS', 'MATH', 'VETM'."),
        week: z.boolean().optional().describe("Return the whole week instead of just today."),
        open_now: z.boolean().optional().describe("Only libraries currently open."),
      },
    },
    async ({ query, week, open_now }): Promise<ToolResult> => {
      const url = week
        ? `${BASE}/widget/hours/grid?iid=1&lid=0&format=json`
        : `${BASE}/api_hours_today.php?iid=1&lid=0&format=json`;
      const data = await getJSON<{ locations: Loc[] }>(url, { ttlMs: 15 * 60_000 });

      let locs = data.locations ?? [];
      if (query) {
        locs = locs.filter((l) => matchesLibraryQuery(l.name, query));
      }
      if (open_now) locs = locs.filter((l) => l.times?.currently_open);
      if (!locs.length) return text(`No library matches${query ? ` "${query}"` : ""}.`);

      if (week) {
        const out = locs.map((l) => {
          const days = Object.values(l.weeks?.[0] ?? {})
            .map((d: any) => `    ${d.date}: ${hoursText(d.times)}`)
            .join("\n");
          return `${l.name}\n${days}`;
        });
        return text(`Purdue library hours — week of ${campusToday()}\n\n${out.join("\n\n")}`);
      }

      const out = locs.map((l) => {
        const open = l.times?.currently_open ? "OPEN NOW" : "closed now";
        return `${l.name} — ${open}\n  today: ${hoursText(l.times)}${l.url ? `\n  ${l.url}` : ""}`;
      });
      return text(`Purdue library hours — ${campusNowLabel()}\n\n${out.join("\n\n")}`);
    },
  );

  server.registerTool(
    "library_events",
    {
      title: "Purdue Libraries workshops and events",
      description:
        "Upcoming workshops, Knowledge Lab sessions, GIS/data talks, and events hosted by Purdue Libraries, with location, presenter, and remaining registration seats. Source: Purdue Libraries LibCal calendar (live).",
      inputSchema: {
        query: z.string().optional().describe("Filter by keyword in title, location, or description."),
        open_seats_only: z.boolean().optional().describe("Only show events with open seats or no registration cap."),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum events to return (default 20)."),
      },
    },
    async ({ query, open_seats_only, limit }): Promise<ToolResult> => {
      const perPage = Math.min(50, Math.max(20, limit ?? 20));
      const data = await getJSON<{ results?: LibEvent[] }>(
        `${BASE}/ajax/calendar/list?c=-1&date=0000-00-00&perpage=${perPage}&page=1`,
        { ttlMs: 10 * 60_000 },
      );
      let events = data.results ?? [];
      if (query) {
        const q = query.trim().toLowerCase();
        events = events.filter((e) =>
          [e.title, e.location, e.calendar, e.shortdesc, e.description, e.presenter]
            .filter(Boolean)
            .some((field) => field!.toLowerCase().includes(q)),
        );
      }
      if (open_seats_only) {
        events = events.filter((e) => !e.registration_enabled || (e.seatsleft ?? 0) > 0);
      }
      events = events.slice(0, limit ?? 20);
      if (!events.length) {
        return text(`No upcoming Purdue Libraries events match${query ? ` "${query}"` : ""}.`);
      }

      const lines = events.map((e) => {
        const when = e.fromTime
          ? `${e.fromTime}${e.toTime && e.toTime !== e.fromTime ? ` – ${e.toTime}` : ""}`
          : (e.startdt ?? "TBA");
        const where = e.online_event ? `${e.location || "Online"} (online)` : e.location || e.calendar || "TBA";
        const seats = e.registration_enabled
          ? ` · ${e.seatsleft_text ?? `${e.seatsleft ?? 0}/${e.seats ?? 0} seats`}${e.waitlist ? ` (${e.waitlist})` : ""}`
          : "";
        const desc = stripHtml(e.shortdesc || e.description, 200);
        return (
          `${e.title}\n  ${when}\n  ${where}${e.presenter ? ` · ${e.presenter}` : ""}${seats}` +
          `${desc ? `\n  ${desc}` : ""}${e.url ? `\n  ${e.url}` : ""}`
        );
      });
      return text(`Purdue Libraries events — ${campusNowLabel()}\n\n${lines.join("\n\n")}`);
    },
  );
}
