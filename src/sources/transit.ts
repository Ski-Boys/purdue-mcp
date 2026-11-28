import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { stripHtml } from "../lib/http.js";
import { CAMPUS_TZ, campusNowLabel, campusToday, parseCampusDate, prettyStamp, prettyTime } from "../lib/time.js";
import { parseCsv, unzip } from "../lib/zip.js";
import { text, type ToolResult } from "../lib/result.js";

// CityBus (Greater Lafayette) serves the Purdue campus.
// Both the static GTFS zip and the live MyRide web API are public and unauthenticated.
const BASE = "https://bus.gocitybus.com";
const FEED = `${BASE}/GTFSRT/citybus-lafayette-in-us.zip`;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

type Feed = {
  loadedAt: number;
  stops: Record<string, string>[];
  routes: Record<string, string>[];
  trips: Record<string, string>[];
  stopTimes: Record<string, string>[];
  calendar: Record<string, string>[];
  calendarDates: Record<string, string>[];
  info: Record<string, string>[];
};

type MyRideSession = {
  obtainedAt: number;
  cookie: string;
  token: string;
};

export type MyRideStop = {
  stopName: string;
  stopCode: string;
  longitude: number;
  latitude: number;
};

type MyRideRoute = {
  key: string;
  name: string;
  shortName: string;
  directionList?: { direction?: { key?: string; name?: string }; destination?: string }[];
  serviceInterruptionKeys?: string[];
  upcomingServiceInterruptionKeys?: string[];
};

type MyRideBaseData = {
  routes?: MyRideRoute[];
  serviceInterruptions?: Record<string, any>[] | Record<string, any>;
  upcomingServiceInterruptions?: Record<string, any>[] | Record<string, any>;
};

type MyRideEstimateStopTime = {
  tripPointId?: string;
  isLastPoint?: boolean | null;
  isCancelled?: boolean;
  scheduledDepartTimeUtc?: string | null;
  estimatedDepartTimeUtc?: string | null;
  isRealtime?: boolean;
  isOffRoute?: boolean;
};

type MyRideStopEstimateResponse = {
  routeStopSchedules?: {
    routeName?: string;
    routeNumber?: string;
    directionName?: string;
    stopTimes?: MyRideEstimateStopTime[];
  }[];
};

type MyRideNextDepartResponse = {
  stopCode?: string;
  routeDirectionTimes?: {
    routeKey?: string;
    directionKey?: string;
    nextDeparts?: {
      patternKey?: string;
      estimatedDepartTimeUtc?: string | null;
      scheduledDepartTimeUtc?: string | null;
      isOffRoute?: boolean;
    }[];
  }[];
};

type MyRideVehicle = {
  key?: string;
  name?: string;
  location?: {
    lastGpsDate?: string;
    latitude?: number;
    longitude?: number;
    speed?: number;
    heading?: number;
  };
  directionKey?: string;
  directionName?: string;
  routeKey?: string;
  passengerCapacity?: number;
  passengersOnboard?: number;
  amenities?: { name?: string; iconName?: string }[];
};

type MyRideNewsItem = {
  newsId?: number;
  title?: string;
  friendlyUrl?: string;
  summary?: string | null;
  routes?: string[] | null;
  affectsAllRoutes?: boolean;
  publishDateUtc?: string;
};

let cached: Feed | null = null;
let loading: Promise<Feed> | null = null;

async function feed(): Promise<Feed> {
  if (cached && Date.now() - cached.loadedAt < 12 * 60 * 60_000) return cached;
  if (loading) return loading;
  loading = (async () => {
    try {
      const res = await fetch(FEED, {
        headers: { "User-Agent": "purdue-mcp/0.6 (+https://github.com/sharziki/purdue-mcp)" },
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`CityBus GTFS feed returned ${res.status}`);
      const files = unzip(Buffer.from(await res.arrayBuffer()));
      const get = (n: string) => parseCsv(files.get(n)?.toString("utf8") ?? "");
      cached = {
        loadedAt: Date.now(),
        stops: get("stops.txt"),
        routes: get("routes.txt"),
        trips: get("trips.txt"),
        stopTimes: get("stop_times.txt"),
        calendar: get("calendar.txt"),
        calendarDates: get("calendar_dates.txt"),
        info: get("feed_info.txt"),
      };
      return cached;
    } finally {
      loading = null;
    }
  })();
  return loading;
}

/**
 * Extract and base64-decode the anti-forgery RequestVerificationToken embedded
 * in CityBus MyRide's homepage inline script.
 */
export function extractMyRideToken(html: string): string | null {
  const candidates = [
    /HomeViewModel\([^,]+,\s*["'][^"']*["']\s*,\s*[A-Za-z0-9_$]+\s*,\s*["']([A-Za-z0-9+/=_-]{20,})["']/i,
    /RequestVerificationToken[^;\n]{0,120}?atob\(\s*["']([A-Za-z0-9+/=_-]{20,})["']\s*\)/i,
    /atob\(\s*["']([A-Za-z0-9+/=_-]{40,})["']\s*\)/i,
  ];
  for (const re of candidates) {
    const m = re.exec(html);
    if (!m?.[1]) continue;
    try {
      const decoded = Buffer.from(m[1], "base64").toString("utf8").trim();
      if (decoded.includes(":") && /^[\x21-\x7e]+$/.test(decoded)) {
        return decoded;
      }
    } catch {
      // try next pattern
    }
  }
  return null;
}

let sessionCache: MyRideSession | null = null;
let sessionLoading: Promise<MyRideSession> | null = null;

async function getMyRideSession(forceRefresh = false): Promise<MyRideSession> {
  if (!forceRefresh && sessionCache && Date.now() - sessionCache.obtainedAt < 15 * 60_000) {
    return sessionCache;
  }
  if (!forceRefresh && sessionLoading) return sessionLoading;
  sessionLoading = (async () => {
    try {
      const res = await fetch(`${BASE}/`, {
        headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml" },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`MyRide home returned ${res.status}`);
      const setCookies =
        typeof res.headers.getSetCookie === "function"
          ? res.headers.getSetCookie()
          : [res.headers.get("set-cookie") ?? ""].filter(Boolean);
      const cookie = setCookies.map((c) => c.split(";")[0].trim()).filter(Boolean).join("; ");
      const html = await res.text();
      const token = extractMyRideToken(html);
      if (!cookie || !token) {
        throw new Error("Could not extract MyRide session cookie or RequestVerificationToken");
      }
      sessionCache = { obtainedAt: Date.now(), cookie, token };
      return sessionCache;
    } finally {
      sessionLoading = null;
    }
  })();
  return sessionLoading;
}

async function myRideFetch<T>(
  path: string,
  opts: {
    method?: "GET" | "POST";
    json?: unknown;
    form?: Record<string, string> | URLSearchParams;
  } = {},
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const session = await getMyRideSession(attempt > 0);
    const headers: Record<string, string> = {
      "User-Agent": UA,
      Accept: "application/json, text/javascript, */*; q=0.01",
      Cookie: session.cookie,
      RequestVerificationToken: session.token,
      "X-Requested-With": "XMLHttpRequest",
      Origin: BASE,
      Referer: `${BASE}/`,
    };
    let body: string | undefined;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    } else if (opts.form !== undefined) {
      headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
      body =
        opts.form instanceof URLSearchParams
          ? opts.form.toString()
          : new URLSearchParams(opts.form).toString();
    }
    const res = await fetch(`${BASE}${path}`, {
      method: opts.method ?? (body !== undefined ? "POST" : "GET"),
      headers,
      body,
      signal: AbortSignal.timeout(20_000),
    });
    if ((res.status === 401 || res.status === 403 || res.status === 500) && attempt === 0) {
      sessionCache = null;
      continue;
    }
    if (!res.ok) throw new Error(`MyRide ${path} returned ${res.status}`);
    return (await res.json()) as T;
  }
  throw new Error(`MyRide ${path} failed after session refresh`);
}

const mrCache = new Map<string, { at: number; value: unknown }>();
async function myRideCached<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
  const hit = mrCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
  const value = await loader();
  mrCache.set(key, { at: Date.now(), value });
  return value;
}

const myRideStops = () =>
  myRideCached("stops", 6 * 60 * 60_000, () => myRideFetch<MyRideStop[]>("/Home/GetAllBusStops"));
const myRideBaseData = () =>
  myRideCached("baseData", 15 * 60_000, () =>
    myRideFetch<MyRideBaseData>("/RouteMap/GetBaseData/", { method: "POST" }),
  );
const myRideActiveRoutes = () =>
  myRideCached("activeRoutes", 2 * 60_000, () =>
    myRideFetch<string[]>("/Home/GetActiveRoutes", { method: "POST" }),
  );
const myRideNews = () =>
  myRideCached("news", 5 * 60_000, () => myRideFetch<MyRideNewsItem[]>("/News/GetAllNews"));

/** GTFS service_ids running on a YYYY-MM-DD, honoring calendar_dates exceptions. */
function servicesOn(f: Feed, date: string): Set<string> {
  const ymd = date.replace(/-/g, "");
  const dow = [
    "sunday",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
  ][new Date(`${date}T12:00:00Z`).getUTCDay()];

  const active = new Set<string>();
  for (const c of f.calendar) {
    if (c.start_date <= ymd && ymd <= c.end_date && c[dow] === "1") active.add(c.service_id);
  }
  for (const e of f.calendarDates) {
    if (e.date !== ymd) continue;
    if (e.exception_type === "1") active.add(e.service_id);
    if (e.exception_type === "2") active.delete(e.service_id);
  }
  return active;
}

/** Seconds since midnight on campus right now. GTFS times can exceed 24h. */
function nowSeconds(): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: CAMPUS_TZ,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const g = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return (g("hour") % 24) * 3600 + g("minute") * 60 + g("second");
}

const toSeconds = (hms: string) => {
  const [h, m, s] = hms.split(":").map(Number);
  return h * 3600 + m * 60 + (s || 0);
};

/** Format a GTFS static departure row; preserves "(in N min)" when showMinutes is true even at midnight (afterSeconds === 0). */
export function formatGtfsDepartureLine(opts: {
  departureTime: string;
  route: string;
  headsign?: string;
  secs: number;
  afterSeconds: number;
  showMinutes: boolean;
}): string {
  const mins = Math.max(0, Math.round((opts.secs - opts.afterSeconds) / 60));
  const head = opts.headsign ? ` ${opts.headsign}` : "";
  const eta = opts.showMinutes ? ` (in ${mins} min)` : "";
  return `${prettyTime(opts.departureTime.slice(0, 8))}  Route ${opts.route}${head}${eta}`;
}

/** Validate an optional transit date (YYYY-MM-DD) or default to campusToday(). */
export function resolveTransitDate(date?: string): string | null {
  if (date === undefined) return campusToday();
  return parseCampusDate(date);
}

function formatCampusClock(isoUtc: string): string {
  const d = new Date(isoUtc);
  if (Number.isNaN(d.getTime())) return isoUtc;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: CAMPUS_TZ,
    hour: "numeric",
    minute: "2-digit",
  }).format(d);
}

export function registerTransit(server: McpServer) {
  server.registerTool(
    "bus_routes",
    {
      title: "List CityBus routes",
      description:
        "Every CityBus route serving Purdue and Greater Lafayette, noting which routes are currently active in MyRide. Source: CityBus GTFS feed + MyRide live API.",
      inputSchema: { query: z.string().optional().describe("Filter by route number or name.") },
    },
    async ({ query }): Promise<ToolResult> => {
      const [f, activeRes] = await Promise.all([
        feed(),
        myRideActiveRoutes().catch(() => null),
      ]);
      const activeSet = activeRes ? new Set(activeRes.map((r) => r.toUpperCase())) : null;
      let rs = f.routes;
      if (query) {
        const q = query.toLowerCase();
        rs = rs.filter(
          (r) =>
            r.route_short_name?.toLowerCase().includes(q) ||
            r.route_long_name?.toLowerCase().includes(q),
        );
      }
      if (!rs.length) return text(`No CityBus route matches "${query}".`);
      rs.sort((a, b) => a.route_short_name.localeCompare(b.route_short_name, undefined, { numeric: true }));
      const v = f.info[0];
      return text(
        `CityBus routes${v ? ` (feed ${v.feed_version}, valid ${v.feed_start_date}–${v.feed_end_date})` : ""}\n\n` +
          rs
            .map((r) => {
              const badge = activeSet?.has(r.route_short_name.toUpperCase()) ? " [ACTIVE NOW]" : "";
              return `${r.route_short_name} — ${r.route_long_name}${badge}`;
            })
            .join("\n"),
      );
    },
  );

  server.registerTool(
    "bus_stops",
    {
      title: "Find CityBus stops",
      description:
        "Search CityBus stops by name, or find the stops nearest a latitude/longitude on campus. Source: CityBus GTFS feed.",
      inputSchema: {
        query: z.string().optional().describe("Stop name keyword, e.g. 'Purdue Memorial Union', 'State St'."),
        lat: z.number().optional().describe("Latitude, to find nearby stops instead."),
        lon: z.number().optional().describe("Longitude."),
        limit: z.number().int().min(1).max(50).optional().describe("Default 15."),
      },
    },
    async ({ query, lat, lon, limit }): Promise<ToolResult> => {
      const f = await feed();
      const cap = limit ?? 15;

      if ((lat !== undefined) !== (lon !== undefined)) {
        return text("Provide both lat and lon together, or omit both and pass query.", true);
      }

      if (lat !== undefined && lon !== undefined) {
        const near = f.stops
          .map((s) => {
            const dLat = (Number(s.stop_lat) - lat) * 69;
            const dLon = (Number(s.stop_lon) - lon) * 53;
            return { s, mi: Math.sqrt(dLat * dLat + dLon * dLon) };
          })
          .sort((a, b) => a.mi - b.mi)
          .slice(0, cap);
        return text(
          `Stops nearest ${lat}, ${lon}\n\n` +
            near
              .map(({ s, mi }) => `${s.stop_name} (id ${s.stop_id}) — ${mi.toFixed(2)} mi`)
              .join("\n"),
        );
      }

      if (!query) return text("Give either a query, or both lat and lon.", true);
      const q = query.toLowerCase();
      const hits = f.stops.filter((s) => s.stop_name.toLowerCase().includes(q)).slice(0, cap);
      if (!hits.length) return text(`No CityBus stop matches "${query}".`);
      return text(
        hits.map((s) => `${s.stop_name} (id ${s.stop_id}) — ${s.stop_lat}, ${s.stop_lon}`).join("\n"),
      );
    },
  );

  server.registerTool(
    "bus_next_departures",
    {
      title: "Next CityBus departures from a stop (live + scheduled)",
      description:
        "Next CityBus departures from a stop, preferring real-time MyRide GPS ETAs (including cancelled/off-route flags) with automatic fallback to static GTFS timetables. Source: CityBus MyRide live API + GTFS.",
      inputSchema: {
        stop: z.string().describe("Stop id (e.g. 'BUS271'), or part of a stop name, e.g. 'Purdue Memorial Union'."),
        date: z.string().optional().describe("YYYY-MM-DD. Defaults to today on campus."),
        limit: z.number().int().min(1).max(30).optional().describe("Default 10."),
      },
    },
    async ({ stop, date, limit }): Promise<ToolResult> => {
      const day = resolveTransitDate(date);
      if (!day) {
        return text(`Invalid date "${date}". Use YYYY-MM-DD (a real calendar date).`, true);
      }
      const cap = limit ?? 10;
      const isToday = day === campusToday();

      // Resolve matching stops via GTFS first, falling back to MyRide stops if GTFS fails.
      let f: Feed | null = null;
      let matches: { stop_id: string; stop_name: string }[] = [];
      try {
        f = await feed();
        const byId = f.stops.find((s) => s.stop_id.toLowerCase() === stop.trim().toLowerCase());
        const found = byId
          ? [byId]
          : f.stops.filter(
              (s) =>
                s.stop_name.toLowerCase().includes(stop.toLowerCase()) ||
                s.stop_code?.toLowerCase() === stop.trim().toLowerCase(),
            );
        matches = found.map((s) => ({ stop_id: s.stop_id, stop_name: s.stop_name }));
      } catch {
        const mr = await myRideStops();
        const byCode = mr.find((s) => s.stopCode.toLowerCase() === stop.trim().toLowerCase());
        const found = byCode
          ? [byCode]
          : mr.filter((s) => s.stopName.toLowerCase().includes(stop.toLowerCase()));
        matches = found.map((s) => ({ stop_id: s.stopCode, stop_name: s.stopName }));
      }

      if (!matches.length) return text(`No CityBus stop matches "${stop}".`);
      if (matches.length > 8) {
        return text(
          `"${stop}" matches ${matches.length} stops — narrow it down:\n` +
            matches.slice(0, 20).map((s) => `  ${s.stop_name} (id ${s.stop_id})`).join("\n"),
        );
      }

      const header = `${matches.map((s) => s.stop_name).join(" / ")} — ${day} (${campusNowLabel()})`;

      // Prefer live MyRide stop estimates (+ GetNextDepartTimes fallback) first.
      let myRideFailed = false;
      try {
        const nowMs = Date.now();
        const estBatches = await Promise.all(
          matches.slice(0, 4).map((m) =>
            myRideFetch<MyRideStopEstimateResponse>("/Schedule/GetStopEstimates", {
              method: "POST",
              json: { stopCode: m.stop_id, date: day },
            }),
          ),
        );

        type LiveRow = {
          ts: number;
          clock: string;
          route: string;
          direction: string;
          isRealtime: boolean;
          isCancelled: boolean;
          isOffRoute: boolean;
          stopName: string;
        };
        const liveRows: LiveRow[] = [];
        estBatches.forEach((est, idx) => {
          const stopName = matches[idx].stop_name;
          for (const sched of est.routeStopSchedules ?? []) {
            const route = [sched.routeNumber, sched.routeName].filter(Boolean).join(" ").trim();
            const direction = sched.directionName ?? "";
            for (const st of sched.stopTimes ?? []) {
              const iso = st.estimatedDepartTimeUtc || st.scheduledDepartTimeUtc;
              if (!iso) continue;
              const ts = Date.parse(iso);
              if (Number.isNaN(ts)) continue;
              if (isToday && ts < nowMs - 60_000) continue;
              liveRows.push({
                ts,
                clock: formatCampusClock(iso),
                route,
                direction,
                isRealtime: Boolean(st.isRealtime),
                isCancelled: Boolean(st.isCancelled),
                isOffRoute: Boolean(st.isOffRoute),
                stopName,
              });
            }
          }
        });

        // If GetStopEstimates returned nothing for today, try /RouteMap/GetNextDepartTimes/.
        if (!liveRows.length && isToday) {
          const [baseData, nextBatches] = await Promise.all([
            myRideBaseData(),
            Promise.all(
              matches.slice(0, 4).map((m) =>
                myRideFetch<MyRideNextDepartResponse>("/RouteMap/GetNextDepartTimes/", {
                  method: "POST",
                  form: { stopCode: m.stop_id },
                }),
              ),
            ),
          ]);
          const routeMap = new Map((baseData.routes ?? []).map((r) => [r.key, r]));
          nextBatches.forEach((nd, idx) => {
            const stopName = matches[idx].stop_name;
            for (const rdt of nd.routeDirectionTimes ?? []) {
              const r = rdt.routeKey ? routeMap.get(rdt.routeKey) : undefined;
              const dir = r?.directionList?.find((d) => d.direction?.key === rdt.directionKey);
              const routeLabel = r ? `${r.shortName} ${r.name}` : rdt.routeKey ?? "";
              const dirLabel = dir?.destination || dir?.direction?.name || "";
              for (const dep of rdt.nextDeparts ?? []) {
                const iso = dep.estimatedDepartTimeUtc || dep.scheduledDepartTimeUtc;
                if (!iso) continue;
                const ts = Date.parse(iso);
                if (Number.isNaN(ts) || ts < nowMs - 60_000) continue;
                liveRows.push({
                  ts,
                  clock: formatCampusClock(iso),
                  route: routeLabel,
                  direction: dirLabel,
                  isRealtime: Boolean(dep.estimatedDepartTimeUtc),
                  isCancelled: false,
                  isOffRoute: Boolean(dep.isOffRoute),
                  stopName,
                });
              }
            }
          });
        }

        if (liveRows.length) {
          liveRows.sort((a, b) => a.ts - b.ts);
          const shown = liveRows.slice(0, cap);
          const hasLive = shown.some((r) => r.isRealtime);
          const lines = shown.map((r) => {
            const mins = Math.max(0, Math.round((r.ts - nowMs) / 60_000));
            const flags = [
              r.isCancelled ? "CANCELLED" : "",
              r.isOffRoute ? "OFF-ROUTE" : "",
              !r.isCancelled ? (r.isRealtime ? "LIVE" : "scheduled") : "",
            ]
              .filter(Boolean)
              .join(", ");
            const where = matches.length > 1 ? ` @ ${r.stopName}` : "";
            return (
              `${r.clock}  Route ${r.route}${r.direction ? ` ${r.direction}` : ""}` +
              `${isToday ? ` (in ${mins} min)` : ""} [${flags}]${where}`
            );
          });
          return text(
            `${header}\n\n${lines.join("\n")}\n\n` +
              `Source: CityBus MyRide (${hasLive ? "includes real-time GPS estimates" : "scheduled estimates"}).`,
          );
        }
      } catch {
        myRideFailed = true;
      }

      // Fallback to static GTFS timetable.
      if (!f) f = await feed();
      const ids = new Set(matches.map((s) => s.stop_id));
      const active = servicesOn(f, day);
      const tripInfo = new Map(
        f.trips
          .filter((t) => active.has(t.service_id))
          .map((t) => [t.trip_id, t] as const),
      );
      const routeName = new Map(f.routes.map((r) => [r.route_id, r.route_short_name] as const));
      const after = isToday ? nowSeconds() : 0;

      const rows = f.stopTimes
        .filter((st) => ids.has(st.stop_id) && tripInfo.has(st.trip_id))
        .map((st) => ({ st, secs: toSeconds(st.departure_time), trip: tripInfo.get(st.trip_id)! }))
        .filter((r) => r.secs >= after)
        .sort((a, b) => a.secs - b.secs)
        .slice(0, cap);

      if (!rows.length) {
        return text(
          `No further departures from ${matches[0].stop_name} on ${day}${
            active.size ? "" : " (no CityBus service is scheduled for that date in the current feed)"
          }.`,
        );
      }

      return text(
        `${header}\n\n` +
          rows
            .map((r) =>
              formatGtfsDepartureLine({
                departureTime: r.st.departure_time,
                route: routeName.get(r.trip.route_id) ?? r.trip.route_id,
                headsign: r.st.stop_headsign || r.trip.trip_headsign || "",
                secs: r.secs,
                afterSeconds: after,
                showMinutes: isToday,
              }),
            )
            .join("\n") +
          `\n\nScheduled GTFS fallback${myRideFailed ? " (MyRide real-time unavailable)" : " (no live MyRide estimates for this query)"}.`,
      );
    },
  );

  server.registerTool(
    "bus_live_vehicles",
    {
      title: "Live CityBus GPS vehicles & occupancy",
      description:
        "Real-time GPS positions, speed, heading, passenger fullness (passengersOnboard / passengerCapacity), and amenities for active CityBus vehicles. Source: CityBus MyRide live API.",
      inputSchema: {
        route: z
          .string()
          .optional()
          .describe("Filter by route number or name, e.g. '21', '4B', 'Silver Loop'. Omit for all active routes."),
      },
    },
    async ({ route }): Promise<ToolResult> => {
      const [baseData, active] = await Promise.all([myRideBaseData(), myRideActiveRoutes()]);
      const allRoutes = baseData.routes ?? [];
      const activeSet = new Set(active.map((s) => s.toUpperCase()));

      let targets = allRoutes.filter((r) => activeSet.has(r.shortName.toUpperCase()));
      if (!targets.length) targets = allRoutes;

      if (route) {
        const q = route.trim().toLowerCase();
        const filtered = allRoutes.filter(
          (r) => r.shortName.toLowerCase() === q || r.name.toLowerCase().includes(q),
        );
        if (!filtered.length) return text(`No CityBus route matches "${route}".`);
        targets = filtered;
      }

      const params = new URLSearchParams();
      for (const r of targets) {
        if (r.key) params.append("routeKeys[]", r.key);
      }
      if (![...params].length) return text("No matching route keys found.");

      const vehicles = await myRideFetch<MyRideVehicle[]>("/RouteMap/GetVehicles/", {
        method: "POST",
        form: params,
      });

      if (!vehicles?.length) {
        return text(
          `No active CityBus vehicles reporting GPS right now${route ? ` for "${route}"` : ""} (${campusNowLabel()}).`,
        );
      }

      const routeByKey = new Map(allRoutes.map((r) => [r.key, r]));
      const lines = vehicles.map((v) => {
        const r = v.routeKey ? routeByKey.get(v.routeKey) : undefined;
        const routeLabel = r ? `Route ${r.shortName} (${r.name})` : "Unknown route";
        const loc = v.location;
        const gps =
          loc?.latitude !== undefined && loc?.longitude !== undefined
            ? `${loc.latitude.toFixed(5)}, ${loc.longitude.toFixed(5)}`
            : "unknown";
        const spd = typeof loc?.speed === "number" ? `${Math.round(loc.speed)} mph` : "—";
        const hdg = typeof loc?.heading === "number" ? `${Math.round(loc.heading)}°` : "—";
        const occ =
          typeof v.passengersOnboard === "number" && typeof v.passengerCapacity === "number"
            ? `${v.passengersOnboard}/${v.passengerCapacity} passengers`
            : "occupancy n/a";
        const amenities = (v.amenities ?? []).map((a) => a.name).filter(Boolean).join(", ");
        return (
          `Bus ${v.name || v.key} — ${routeLabel}${v.directionName ? ` (${v.directionName})` : ""}\n` +
          `  GPS: ${gps} · speed ${spd} · heading ${hdg} · ${occ}` +
          `${loc?.lastGpsDate ? ` · updated ${loc.lastGpsDate}` : ""}` +
          `${amenities ? `\n  Amenities: ${amenities}` : ""}`
        );
      });

      return text(`CityBus live vehicles (${vehicles.length}) — ${campusNowLabel()}\n\n${lines.join("\n\n")}`);
    },
  );

  server.registerTool(
    "bus_service_alerts",
    {
      title: "CityBus service alerts & detours",
      description:
        "CityBus service notices, holiday schedules, and active/upcoming route interruptions. Source: CityBus MyRide live API.",
      inputSchema: {
        route: z.string().optional().describe("Optional route number or name to filter alerts."),
      },
    },
    async ({ route }): Promise<ToolResult> => {
      const [news, baseData] = await Promise.all([
        myRideNews(),
        myRideBaseData().catch(() => ({} as MyRideBaseData)),
      ]);
      const q = route?.trim().toLowerCase();

      const items = (news ?? []).filter((n) => {
        if (!q) return true;
        if (n.affectsAllRoutes) return true;
        const textBlob = `${n.title ?? ""} ${n.summary ?? ""} ${(n.routes ?? []).join(" ")}`.toLowerCase();
        return textBlob.includes(q);
      });

      const rawInt = [
        ...(Array.isArray(baseData.serviceInterruptions) ? baseData.serviceInterruptions : []),
        ...(Array.isArray(baseData.upcomingServiceInterruptions)
          ? baseData.upcomingServiceInterruptions
          : []),
      ];

      if (!items.length && !rawInt.length) {
        return text(`No active CityBus service alerts${route ? ` for "${route}"` : ""}.`);
      }

      const sections: string[] = [];
      if (items.length) {
        sections.push(
          items
            .map((n) => {
              const scope = n.affectsAllRoutes
                ? "All routes"
                : n.routes?.length
                  ? `Routes: ${n.routes.join(", ")}`
                  : "";
              const when = n.publishDateUtc ? prettyStamp(n.publishDateUtc) : "";
              const sum = stripHtml(n.summary, 350);
              return (
                `${n.title || "Service Notice"}${when ? ` (${when})` : ""}` +
                `${scope ? `\n  Scope: ${scope}` : ""}` +
                `${sum ? `\n  ${sum}` : ""}` +
                `${n.friendlyUrl ? `\n  ${BASE}/News/View/${n.friendlyUrl}` : ""}`
              );
            })
            .join("\n\n"),
        );
      }

      if (rawInt.length) {
        sections.push(
          "Route interruptions:\n" +
            rawInt
              .slice(0, 15)
              .map((i) => `  ${i.title || i.name || i.description || JSON.stringify(i)}`)
              .join("\n"),
        );
      }

      return text(`CityBus service alerts — ${campusNowLabel()}\n\n${sections.join("\n\n")}`);
    },
  );
}
