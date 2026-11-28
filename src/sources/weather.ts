import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getJSON } from "../lib/http.js";
import { campusNowLabel, prettyStamp } from "../lib/time.js";
import { text, type ToolResult } from "../lib/result.js";

// Purdue Memorial Mall, West Lafayette IN. NWS API is public and unauthenticated.
const CAMPUS = "40.4237,-86.9212";
const NWS = "https://api.weather.gov";
const OPEN_METEO_AQ =
  "https://air-quality-api.open-meteo.com/v1/air-quality?latitude=40.4237&longitude=-86.9212&current=us_aqi,pm2_5,pm10,ozone,nitrogen_dioxide,uv_index&forecast_days=1";
const AWC = "https://aviationweather.gov/api/data";

type Points = {
  properties: {
    forecast: string;
    forecastHourly: string;
    observationStations: string;
    relativeLocation: { properties: { city: string; state: string } };
  };
};

type AirQualityResponse = {
  current?: {
    time?: string;
    us_aqi?: number | null;
    pm2_5?: number | null;
    pm10?: number | null;
    ozone?: number | null;
    nitrogen_dioxide?: number | null;
    uv_index?: number | null;
  };
};

type MetarReport = {
  icaoId?: string;
  name?: string;
  reportTime?: string;
  temp?: number | null;
  dewp?: number | null;
  wdir?: number | string | null;
  wspd?: number | null;
  wgst?: number | null;
  visib?: number | string | null;
  altim?: number | null;
  fltCat?: string | null;
  cover?: string | null;
  clouds?: { cover?: string; base?: number }[];
  rawOb?: string;
};

type TafForecast = {
  timeFrom?: number;
  timeTo?: number;
  fcstChange?: string | null;
  probability?: number | null;
  wdir?: number | string | null;
  wspd?: number | null;
  wgst?: number | null;
  visib?: number | string | null;
  wxString?: string | null;
  clouds?: { cover?: string; base?: number }[];
};

type TafReport = {
  icaoId?: string;
  name?: string;
  issueTime?: string;
  rawTAF?: string;
  fcsts?: TafForecast[];
};

async function points(): Promise<Points["properties"]> {
  const d = await getJSON<Points>(`${NWS}/points/${CAMPUS}`, { ttlMs: 24 * 60 * 60_000 });
  return d.properties;
}

const c2f = (c: number | null | undefined) =>
  c === null || c === undefined ? null : Math.round((c * 9) / 5 + 32);

function aqiCategory(aqi: number): string {
  if (aqi <= 50) return "Good";
  if (aqi <= 100) return "Moderate";
  if (aqi <= 150) return "Unhealthy for Sensitive Groups";
  if (aqi <= 200) return "Unhealthy";
  if (aqi <= 300) return "Very Unhealthy";
  return "Hazardous";
}

function uvCategory(uv: number): string {
  if (uv < 3) return "Low";
  if (uv < 6) return "Moderate";
  if (uv < 8) return "High";
  if (uv < 11) return "Very High";
  return "Extreme";
}

function fmtWind(dir: number | string | null | undefined, spd: number | null | undefined, gst?: number | null): string {
  if (spd === null || spd === undefined) return "calm";
  if (spd === 0) return "calm";
  const d = dir === "VRB" ? "VRB" : dir !== null && dir !== undefined ? `${String(dir).padStart(3, "0")}°` : "";
  return `${d ? `${d} ` : ""}at ${spd} kt${gst ? ` (gusts ${gst} kt)` : ""}`;
}

export function registerWeather(server: McpServer) {
  server.registerTool(
    "campus_weather",
    {
      title: "Purdue campus weather",
      description:
        "Current conditions, US Air Quality Index (AQI/PM2.5/UV), and forecast for the Purdue West Lafayette campus, plus any active severe-weather alerts. Source: NOAA/NWS api.weather.gov + Open-Meteo Air Quality (live).",
      inputSchema: {
        hourly: z
          .boolean()
          .optional()
          .describe("Return hour-by-hour instead of day/night periods."),
        periods: z.number().int().min(1).max(24).optional().describe("How many periods. Default 4."),
      },
    },
    async ({ hourly, periods }): Promise<ToolResult> => {
      const p = await points();
      const n = periods ?? 4;

      const [obsRes, fcRes, alertRes, aqRes] = await Promise.allSettled([
        (async () => {
          const stations = await getJSON<{ features: { properties: { stationIdentifier: string } }[] }>(
            p.observationStations,
            { ttlMs: 24 * 60 * 60_000 },
          );
          const id = stations.features?.[0]?.properties?.stationIdentifier;
          if (!id) return null;
          return getJSON<{
            properties: {
              timestamp: string;
              textDescription: string;
              temperature: { value: number | null };
              windSpeed: { value: number | null };
              relativeHumidity: { value: number | null };
            };
          }>(`${NWS}/stations/${id}/observations/latest`, { ttlMs: 5 * 60_000 });
        })(),
        getJSON<{
          properties: {
            periods: {
              name: string;
              startTime: string;
              temperature: number;
              temperatureUnit: string;
              windSpeed: string;
              shortForecast: string;
              detailedForecast: string;
              probabilityOfPrecipitation?: { value: number | null };
            }[];
          };
        }>(hourly ? p.forecastHourly : p.forecast, { ttlMs: 15 * 60_000 }),
        getJSON<{ features: { properties: { event: string; headline: string; ends: string | null } }[] }>(
          `${NWS}/alerts/active?point=${CAMPUS}`,
          { ttlMs: 5 * 60_000 },
        ),
        getJSON<AirQualityResponse>(OPEN_METEO_AQ, { ttlMs: 15 * 60_000 }),
      ]);

      const out: string[] = [`West Lafayette / Purdue campus — ${campusNowLabel()}`];

      if (obsRes.status === "fulfilled" && obsRes.value) {
        const o = obsRes.value.properties;
        const t = c2f(o.temperature.value);
        const wind = o.windSpeed.value === null ? null : Math.round(o.windSpeed.value * 0.621371);
        out.push(
          `\nNow: ${o.textDescription || "—"}${t !== null ? `, ${t}°F` : ""}` +
            `${o.relativeHumidity?.value ? `, ${Math.round(o.relativeHumidity.value)}% humidity` : ""}` +
            `${wind !== null ? `, wind ${wind} mph` : ""}` +
            ` (observed ${prettyStamp(o.timestamp)})`,
        );
      }

      if (aqRes.status === "fulfilled" && aqRes.value?.current) {
        const c = aqRes.value.current;
        const bits: string[] = [];
        if (typeof c.us_aqi === "number") bits.push(`US AQI ${c.us_aqi} (${aqiCategory(c.us_aqi)})`);
        if (typeof c.uv_index === "number") bits.push(`UV ${c.uv_index} (${uvCategory(c.uv_index)})`);
        if (typeof c.pm2_5 === "number") bits.push(`PM2.5 ${c.pm2_5} µg/m³`);
        if (typeof c.pm10 === "number") bits.push(`PM10 ${c.pm10} µg/m³`);
        if (typeof c.ozone === "number") bits.push(`O₃ ${c.ozone} µg/m³`);
        if (typeof c.nitrogen_dioxide === "number") bits.push(`NO₂ ${c.nitrogen_dioxide} µg/m³`);
        if (bits.length) out.push(`Air & UV: ${bits.join(" · ")}`);
      }

      if (alertRes.status === "fulfilled" && alertRes.value.features?.length) {
        out.push("\nACTIVE ALERTS:");
        for (const f of alertRes.value.features)
          out.push(
            `  ⚠ ${f.properties.event} — ${f.properties.headline}${f.properties.ends ? ` (until ${prettyStamp(f.properties.ends)})` : ""}`,
          );
      }

      if (fcRes.status === "fulfilled") {
        out.push("\nForecast:");
        for (const per of fcRes.value.properties.periods.slice(0, n)) {
          const pop = per.probabilityOfPrecipitation?.value;
          out.push(
            `  ${hourly ? prettyStamp(per.startTime) : per.name}: ${per.temperature}°${per.temperatureUnit}, ` +
              `${per.shortForecast}, wind ${per.windSpeed}${pop ? `, ${pop}% precip` : ""}`,
          );
        }
      } else {
        out.push("\nForecast unavailable from NWS right now.");
      }

      return text(out.join("\n"));
    },
  );

  server.registerTool(
    "airport_weather",
    {
      title: "Purdue Airport (KLAF) METAR & TAF",
      description:
        "Live aviation weather observation (METAR) and terminal aerodrome forecast (TAF) for Purdue University Airport (KLAF) — flight category (VFR/MVFR/IFR/LIFR), wind, visibility, ceilings, altimeter, and raw METAR/TAF strings. Source: NOAA Aviation Weather Center (live).",
      inputSchema: {
        station: z
          .string()
          .optional()
          .describe("ICAO airport code. Defaults to 'KLAF' (Purdue University Airport)."),
      },
    },
    async ({ station }): Promise<ToolResult> => {
      const icao = (station ?? "KLAF").trim().toUpperCase();
      if (!/^[A-Z0-9]{3,4}$/.test(icao)) {
        return text(`Invalid ICAO station code "${station}". Expected 3–4 alphanumeric characters like KLAF.`, true);
      }

      const [metarRes, tafRes] = await Promise.allSettled([
        getJSON<MetarReport[]>(`${AWC}/metar?ids=${encodeURIComponent(icao)}&format=json`, { ttlMs: 2 * 60_000 }),
        getJSON<TafReport[]>(`${AWC}/taf?ids=${encodeURIComponent(icao)}&format=json`, { ttlMs: 5 * 60_000 }),
      ]);

      const metar = metarRes.status === "fulfilled" ? metarRes.value?.[0] : undefined;
      const taf = tafRes.status === "fulfilled" ? tafRes.value?.[0] : undefined;
      if (!metar && !taf) {
        return text(`No METAR or TAF data available for ${icao} right now.`, true);
      }

      const out: string[] = [`${metar?.name || taf?.name || icao} (${icao}) — ${campusNowLabel()}`];

      if (metar) {
        const tempF = c2f(metar.temp);
        const dewpF = c2f(metar.dewp);
        const clouds = metar.clouds?.length
          ? metar.clouds.map((c) => `${c.cover ?? ""}${c.base !== undefined ? `@${c.base}ft` : ""}`).join(", ")
          : metar.cover || "CLR";
        const altInHg = typeof metar.altim === "number" ? (metar.altim * 0.02953).toFixed(2) : null;
        out.push(
          `\nMETAR (${metar.fltCat ?? "—"}) — ${metar.reportTime ? prettyStamp(metar.reportTime) : "latest"}:` +
            `\n  Temp/Dewpoint: ${metar.temp ?? "—"}°C (${tempF ?? "—"}°F) / ${metar.dewp ?? "—"}°C (${dewpF ?? "—"}°F)` +
            `\n  Wind: ${fmtWind(metar.wdir, metar.wspd, metar.wgst)}` +
            `\n  Visibility: ${metar.visib ?? "—"} SM · Sky: ${clouds}` +
            `${altInHg ? ` · Altimeter: ${altInHg} inHg (${metar.altim} hPa)` : ""}` +
            `${metar.rawOb ? `\n  Raw: ${metar.rawOb}` : ""}`,
        );
      } else {
        out.push("\nMETAR unavailable.");
      }

      if (taf) {
        out.push(
          `\nTAF${taf.issueTime ? ` (issued ${prettyStamp(taf.issueTime)})` : ""}:` +
            `${taf.rawTAF ? `\n  ${taf.rawTAF}` : ""}`,
        );
        for (const f of (taf.fcsts ?? []).slice(0, 6)) {
          const from = f.timeFrom ? prettyStamp(new Date(f.timeFrom * 1000).toISOString()) : "";
          const to = f.timeTo ? prettyStamp(new Date(f.timeTo * 1000).toISOString()) : "";
          const clouds = f.clouds?.length
            ? f.clouds.map((c) => `${c.cover ?? ""}${c.base !== undefined ? `@${c.base}ft` : ""}`).join(", ")
            : "CLR";
          out.push(
            `  ${f.fcstChange ? `${f.fcstChange} ` : ""}${from} → ${to}: ` +
              `wind ${fmtWind(f.wdir, f.wspd, f.wgst)}, vis ${f.visib ?? "—"} SM, ${clouds}` +
              `${f.wxString ? `, ${f.wxString}` : ""}`,
          );
        }
      } else {
        out.push("\nTAF unavailable.");
      }

      return text(out.join("\n"));
    },
  );
}
