import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { browserFetch } from "../lib/browser.js";
import { getJSON, qs, stripHtml } from "../lib/http.js";
import { prettyDate, prettyStamp } from "../lib/time.js";
import { text, type ToolResult } from "../lib/result.js";

// purduesports.com is a Nuxt app backed by a public JSON API.
const SITE = "https://purduesports.com";
const BASE = `${SITE}/website-api`;

type Sport = {
  id: number;
  name: string;
  slug?: string;
  schedule_id: number | null;
  default_roster_id?: number | null;
};
type Schedule = { id: number; name: string; sport_id: number; season_id: number };
type RosterMeta = {
  id: number;
  name: string;
  sport_id: number;
  season_id: number;
  wmt_team_season_stats_iframe_url?: string | null;
};
type Event = {
  datetime: string;
  is_all_day: boolean;
  tba: boolean | string | null;
  tba_text: string | null;
  opponent_name: string | null;
  opponent_ranking: number | null;
  location: string | null;
  venue_type: string | null;
  neutral_event: boolean;
  is_conference: boolean;
  is_exhibition: boolean;
  status: string | null;
  result?: { status?: string; team_score?: number; opponent_score?: number } | null;
};

export type RosterPlayer = {
  fullName: string;
  jersey?: string | null;
  position?: string | null;
  classLevel?: string | null;
  height?: string | null;
  weight?: number | string | null;
  hometown?: string | null;
  highSchool?: string | null;
  previousSchool?: string | null;
  major?: string | null;
};

/** Parse event timestamp to epoch ms; unparseable/missing dates sort last. */
export function eventEpoch(e: Pick<Event, "datetime">): number {
  const t = Date.parse(e.datetime);
  return Number.isNaN(t) ? Number.MAX_SAFE_INTEGER : t;
}

/** True if an event has not yet been played (always keeping unplayed TBA games). */
export function isUpcomingEvent(
  e: Pick<Event, "datetime" | "tba" | "result">,
  now = Date.now(),
): boolean {
  if (e.result?.team_score !== undefined && e.result?.team_score !== null) return false;
  const t = Date.parse(e.datetime);
  if (e.tba) return Number.isNaN(t) || t >= now - 86_400_000;
  return !Number.isNaN(t) && t >= now;
}

/** Paginated — the default page size drops the women's teams and wrestling. */
async function sports(): Promise<Sport[]> {
  const { data } = await getJSON<{ data: Sport[] }>(`${BASE}/sports?per_page=200`, {
    ttlMs: 24 * 60 * 60_000,
  });
  return data ?? [];
}

/** Every schedule, newest first. The index is paginated 100 at a time. */
async function schedules(): Promise<Schedule[]> {
  const all: Schedule[] = [];
  for (let page = 1; page <= 8; page++) {
    const res = await getJSON<{ data: Schedule[]; meta: { last_page: number } }>(
      `${BASE}/schedules${qs({ per_page: 100, page })}`,
      { ttlMs: 12 * 60 * 60_000 },
    );
    all.push(...(res.data ?? []));
    if (page >= (res.meta?.last_page ?? 1)) break;
  }
  return all;
}

/** Newest schedule for each sport — the one a student means by "the schedule". */
async function currentSchedules(): Promise<Schedule[]> {
  const [sp, sc] = await Promise.all([sports(), schedules()]);
  const byId = new Map(sc.map((s) => [s.id, s]));
  // /sports names the current schedule for most teams; trust that first.
  const current = new Map<number, Schedule>();
  for (const s of sp) if (s.schedule_id && byId.has(s.schedule_id)) current.set(s.id, byId.get(s.schedule_id)!);

  // For the teams it doesn't tag (several women's teams, volleyball, …), fall back
  // to the newest season by the year in the schedule name — ids are not ordered by
  // year for older sports. Skip discontinued teams whose newest season is stale.
  const year = (s: Schedule) => Number(/(\d{4})/.exec(s.name)?.[1] ?? 0);
  const thisYear = new Date().getUTCFullYear();
  const tagged = new Set(current.keys());
  for (const s of sc) {
    if (tagged.has(s.sport_id) || year(s) < thisYear - 1) continue;
    const held = current.get(s.sport_id);
    if (!held || year(s) > year(held) || (year(s) === year(held) && s.id > held.id))
      current.set(s.sport_id, s);
  }
  return [...current.values()];
}

async function eventsFor(scheduleId: number): Promise<Event[]> {
  const { data } = await getJSON<{ data: Event[] }>(
    `${BASE}/schedule-events?filter%5Bschedule_id%5D=${scheduleId}&per_page=200`,
    { ttlMs: 30 * 60_000 },
  );
  return data ?? [];
}

/** Decode current roster players from purduesports.com SSR __NUXT_DATA__ payload. */
export function parseNuxtRosterPlayers(html: string): RosterPlayer[] {
  const match = /<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!match) return [];
  let arr: unknown[];
  try {
    arr = JSON.parse(match[1]) as unknown[];
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];

  const deref = (v: unknown, seen = new Set<number>()): unknown => {
    if (typeof v !== "number") return v;
    if (v < 0 || v >= arr.length || seen.has(v)) return null;
    seen.add(v);
    const val = arr[v];
    if (Array.isArray(val)) {
      if (
        val.length >= 2 &&
        (val[0] === "Reactive" || val[0] === "ShallowReactive" || val[0] === "Ref" || val[0] === "ShallowRef")
      ) {
        return deref(val[1], seen);
      }
      return val.map((item) => deref(item, new Set(seen)));
    }
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, kIdx] of Object.entries(val as Record<string, unknown>)) {
        out[k] = deref(kIdx, new Set(seen));
      }
      return out;
    }
    return val;
  };

  const out: RosterPlayer[] = [];
  const seenIds = new Set<number>();
  for (const item of arr) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (!("player_id" in rec && "roster_id" in rec)) continue;
    const decoded: Record<string, any> = {};
    for (const [k, kIdx] of Object.entries(rec)) {
      decoded[k] = deref(kIdx);
    }
    const player = (decoded.player ?? {}) as Record<string, any>;
    const id = Number(decoded.player_id ?? player.id);
    if (!Number.isNaN(id)) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    }
    const fullName =
      player.full_name ||
      [player.first_name, player.last_name].filter(Boolean).join(" ").trim();
    if (!fullName) continue;

    const hf = decoded.height_feet ?? player.height_feet;
    const hi = decoded.height_inches ?? player.height_inches;
    const height = hf ? `${hf}'${hi ?? 0}"` : null;
    out.push({
      fullName: String(fullName),
      jersey: (decoded.jersey_number_label ?? decoded.jersey_number ?? player.jersey_number_label ?? null) as string | null,
      position: (decoded.player_position?.abbreviation ?? decoded.player_position?.name ?? null) as string | null,
      classLevel: (decoded.class_level?.name ?? null) as string | null,
      height,
      weight: (decoded.weight ?? player.weight ?? null) as number | string | null,
      hometown: (player.hometown ?? null) as string | null,
      highSchool: (player.high_school ?? null) as string | null,
      previousSchool: (player.previous_school ?? null) as string | null,
      major: (player.major ?? null) as string | null,
    });
  }
  return out;
}

function fmt(e: Event, sportName?: string): string {
  let when: string;
  if (e.tba) {
    const datePart = e.datetime && !Number.isNaN(Date.parse(e.datetime)) ? prettyDate(e.datetime) : "";
    const tbaText = e.tba_text ?? "TBA";
    when = datePart && !tbaText.includes(datePart) ? `${datePart} (${tbaText})` : tbaText;
  } else {
    when = prettyStamp(e.datetime);
  }
  const vs = e.neutral_event ? "vs" : e.venue_type === "away" ? "at" : "vs";
  const opp = `${e.opponent_ranking ? `#${e.opponent_ranking} ` : ""}${e.opponent_name ?? "TBA"}`;
  const tags = [
    e.is_conference ? "Big Ten" : "",
    e.is_exhibition ? "exhibition" : "",
    e.venue_type === "home" ? "HOME" : "",
  ]
    .filter(Boolean)
    .join(", ");
  const score =
    e.result?.team_score !== undefined && e.result?.team_score !== null
      ? ` — ${e.result.status ?? ""} ${e.result.team_score}-${e.result.opponent_score}`
      : "";
  return (
    `${when}${sportName ? ` · ${sportName}` : ""}\n  ${vs} ${opp}${score}` +
    `${e.location ? `\n  ${e.location}` : ""}${tags ? `\n  [${tags}]` : ""}`
  );
}

export function registerAthletics(server: McpServer) {
  server.registerTool(
    "athletics_sports",
    {
      title: "List Purdue varsity sports",
      description:
        "Every Purdue varsity sport and its current schedule id. Source: purduesports.com (official athletics site API).",
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      const cur = await currentSchedules();
      const sp = await sports();
      const names = new Map(sp.map((s) => [s.id, s.name]));
      const rows = cur
        .map((s) => `${names.get(s.sport_id) ?? `sport ${s.sport_id}`} — ${s.name} (schedule ${s.id})`)
        .sort();
      return text(rows.join("\n"));
    },
  );

  server.registerTool(
    "athletics_schedule",
    {
      title: "Purdue team schedule",
      description:
        "Full season schedule for one Purdue team — dates, opponents, home/away, venue, and final scores where played. Source: purduesports.com (official athletics site API).",
      inputSchema: {
        sport: z
          .string()
          .describe("Sport name, e.g. 'Football', 'Men's Basketball', 'Volleyball', 'Softball'."),
        upcoming_only: z.boolean().optional().describe("Hide games already played."),
      },
    },
    async ({ sport, upcoming_only }): Promise<ToolResult> => {
      const [sp, cur] = await Promise.all([sports(), currentSchedules()]);
      const q = sport.trim().toLowerCase();
      const match =
        sp.find((s) => s.name.toLowerCase() === q) ?? sp.find((s) => s.name.toLowerCase().includes(q));
      if (!match)
        return text(
          `Unknown sport "${sport}". Known: ${sp.map((s) => s.name).join(", ")}`,
          true,
        );
      const sched = cur.find((s) => s.sport_id === match.id);
      if (!sched) return text(`No current schedule published for ${match.name}.`);

      let ev = await eventsFor(sched.id);
      if (upcoming_only) {
        const now = Date.now();
        ev = ev.filter((e) => isUpcomingEvent(e, now));
      }
      ev.sort((a, b) => eventEpoch(a) - eventEpoch(b));
      if (!ev.length) return text(`${sched.name} — no events${upcoming_only ? " upcoming" : ""}.`);
      return text(`${sched.name}\n\n${ev.map((e) => fmt(e)).join("\n\n")}`);
    },
  );

  server.registerTool(
    "athletics_upcoming",
    {
      title: "Next Purdue games across all sports",
      description:
        "The next Boilermaker games across every varsity sport, soonest first — what to go watch this week. Source: purduesports.com (official athletics site API).",
      inputSchema: {
        days: z.number().int().min(1).max(120).optional().describe("Window in days. Default 14."),
        home_only: z.boolean().optional().describe("Only home games."),
        limit: z.number().int().min(1).max(60).optional().describe("Default 20."),
      },
    },
    async ({ days, home_only, limit }): Promise<ToolResult> => {
      const [sp, cur] = await Promise.all([sports(), currentSchedules()]);
      const names = new Map(sp.map((s) => [s.id, s.name]));
      const now = Date.now();
      const until = now + (days ?? 14) * 86_400_000;

      const batches = await Promise.allSettled(
        cur.map(async (s) => ({ sport: names.get(s.sport_id) ?? s.name, events: await eventsFor(s.id) })),
      );

      const rows: { e: Event; sport: string }[] = [];
      for (const b of batches) {
        if (b.status !== "fulfilled") continue;
        for (const e of b.value.events) {
          const t = Date.parse(e.datetime);
          if (!(t >= now && t <= until)) continue;
          if (home_only && e.venue_type !== "home") continue;
          rows.push({ e, sport: b.value.sport });
        }
      }
      rows.sort((a, b) => eventEpoch(a.e) - eventEpoch(b.e));
      if (!rows.length)
        return text(`No Purdue games in the next ${days ?? 14} days${home_only ? " at home" : ""}.`);
      return text(
        `Next ${Math.min(rows.length, limit ?? 20)} Purdue games\n\n` +
          rows
            .slice(0, limit ?? 20)
            .map((r) => fmt(r.e, r.sport))
            .join("\n\n"),
      );
    },
  );

  server.registerTool(
    "athletics_roster",
    {
      title: "Purdue team roster",
      description:
        "Current varsity roster for a Purdue team — jersey numbers, positions, class years, height/weight, hometown, high school, and major. Source: purduesports.com (official athletics site).",
      inputSchema: {
        sport: z
          .string()
          .describe("Sport name, e.g. 'Football', 'Men's Basketball', 'Volleyball', 'Baseball'."),
        query: z
          .string()
          .optional()
          .describe("Optional filter by player name, position, class, or hometown."),
      },
    },
    async ({ sport, query }): Promise<ToolResult> => {
      const sp = await sports();
      const q = sport.trim().toLowerCase();
      const match =
        sp.find((s) => s.name.toLowerCase() === q) ?? sp.find((s) => s.name.toLowerCase().includes(q));
      if (!match) {
        return text(`Unknown sport "${sport}". Known: ${sp.map((s) => s.name).join(", ")}`, true);
      }

      const [rosterListRes, rosterPageRes] = await Promise.allSettled([
        getJSON<{ data: RosterMeta[] }>(`${BASE}/rosters?filter%5Bsport_id%5D=${match.id}&per_page=50`, {
          ttlMs: 12 * 60 * 60_000,
        }),
        match.slug
          ? browserFetch(`${SITE}/sports/${encodeURIComponent(match.slug)}/roster`, {
              headers: { "User-Agent": "purdue-mcp (+https://github.com/sharziki/purdue-mcp)" },
              timeoutMs: 20_000,
            }).then(async (r) => (r.ok ? r.text() : ""))
          : Promise.resolve(""),
      ]);

      const rosterMeta =
        rosterListRes.status === "fulfilled"
          ? rosterListRes.value.data?.find((r) => r.id === match.default_roster_id) ??
            rosterListRes.value.data?.[0]
          : undefined;

      let players =
        rosterPageRes.status === "fulfilled" && rosterPageRes.value
          ? parseNuxtRosterPlayers(rosterPageRes.value)
          : [];

      // Fallback to /website-api/players if the SSR page yielded nothing (note: upstream ignores filter[sport_id] on some sports, so only use when page unavailable).
      if (!players.length) {
        try {
          const fallback = await getJSON<{
            data: {
              full_name?: string;
              jersey_number_label?: string;
              height_feet?: number;
              height_inches?: number;
              weight?: number;
              hometown?: string;
              high_school?: string;
              major?: string;
              department_id?: number;
            }[];
          }>(`${BASE}/players?filter%5Bsport_id%5D=${match.id}&per_page=100`, { ttlMs: 12 * 60 * 60_000 });
          players = (fallback.data ?? [])
            .filter((p) => p.full_name)
            .map((p) => ({
              fullName: p.full_name!,
              jersey: p.jersey_number_label ?? null,
              height: p.height_feet ? `${p.height_feet}'${p.height_inches ?? 0}"` : null,
              weight: p.weight ?? null,
              hometown: p.hometown ?? null,
              highSchool: p.high_school ?? null,
              major: p.major ?? null,
            }));
        } catch {
          // handled below
        }
      }

      if (query) {
        const needle = query.trim().toLowerCase();
        players = players.filter((p) =>
          [p.fullName, p.position, p.classLevel, p.hometown, p.highSchool, p.major, p.jersey]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(needle)),
        );
      }

      if (!players.length) {
        return text(`No roster entries found for ${match.name}${query ? ` matching "${query}"` : ""}.`);
      }

      const title = rosterMeta?.name || `${match.name} Roster`;
      const lines = players.map((p) => {
        const num = p.jersey ? `#${p.jersey} ` : "";
        const bio = [p.position, p.classLevel, p.height, p.weight ? `${p.weight} lbs` : null]
          .filter(Boolean)
          .join(" · ");
        const origin = [p.hometown, p.highSchool, p.previousSchool ? `prev: ${p.previousSchool}` : null]
          .filter(Boolean)
          .join(" · ");
        const major = p.major ? ` · Major: ${stripHtml(p.major, 80)}` : "";
        return `${num}${p.fullName}${bio ? ` — ${bio}` : ""}${origin ? `\n  ${origin}${major}` : major ? `\n  ${major.slice(3)}` : ""}`;
      });
      const statsLink = rosterMeta?.wmt_team_season_stats_iframe_url
        ? `\n\nSeason stats: ${rosterMeta.wmt_team_season_stats_iframe_url}`
        : "";
      return text(`${title} (${players.length} players)\n\n${lines.join("\n")}${statsLink}`);
    },
  );
}
