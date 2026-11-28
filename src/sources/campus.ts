import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getJSON, qs, stripHtml } from "../lib/http.js";
import { prettyStamp } from "../lib/time.js";
import { text, type ToolResult } from "../lib/result.js";
import { BUILDINGS } from "../data/buildings.js";

const OPS_WP = "https://www.purdue.edu/operations/wp-json/wp/v2";
const PARKING_WP = "https://www.purdue.edu/operations/parking/wp-json/wp/v2";
const PMU_WP = "https://www.purdue.edu/operations/pmu/wp-json/wp/v2";
const SURPLUS_WP = "https://www.purdue.edu/operations/surplus/wp-json/wp/v2";
const EMERGENCY_WP = "https://www.purdue.edu/emergency/wp-json/wp/v2";

const ARCGIS_BASE =
  "https://services1.arcgis.com/mLNdQKiKsj5Z5YMN/arcgis/rest/services";

export type WpPost = {
  id: number;
  date: string;
  modified?: string;
  slug?: string;
  link: string;
  title: { rendered: string };
  excerpt?: { rendered: string };
  content?: { rendered: string };
};

export type ArcGisFeature<A = Record<string, unknown>> = {
  attributes: A;
  geometry?: { x?: number; y?: number; rings?: number[][][] };
};

type SurfaceLotAttrs = {
  LotName?: string;
  LotDesc?: string;
  LOT_PERM?: string;
  ReportDesc?: string;
  PTYPE?: string;
  SnowRoute?: string;
};

type MeterAttrs = {
  Lot_Abbr?: string;
  Lot_Numb?: number | string | null;
  Layer?: string;
  Garage_LVL?: string | null;
};

type AdaSpaceAttrs = {
  LOT_NAME?: string;
  LOT_NUMB?: number | string | null;
  PLACARD?: string;
  Lot_Type?: string;
  SpOpen?: string;
  ENFRC24?: string;
};

type AccessibleEntryAttrs = {
  Join_?: string;
};

function arcgisUrl(service: string): string {
  return `${ARCGIS_BASE}/${service}/FeatureServer/0/query${qs({
    where: "1=1",
    outFields: "*",
    outSR: 4326,
    f: "json",
  })}`;
}

/**
 * Strip WordPress HTML blocks while turning table cells/rows into readable
 * single-line records (e.g. PMU/STEW/KRACH hours tables).
 */
export function stripWpHtml(html: string | null | undefined, max = 3000): string {
  if (!html) return "";
  const formatted = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(style|script|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/t[dh]>\s*<t[dh][^>]*>/gi, "  ")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<\/(h[1-6]|li|p|div)>/gi, "\n");
  const cleaned = stripHtml(formatted, 50_000)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

function buildingCodeFromJoin(joinCode: string | undefined): string {
  if (!joinCode) return "";
  const m = /^([A-Za-z]+)/.exec(joinCode.trim());
  return m ? m[1].toUpperCase() : joinCode.trim().toUpperCase();
}

function resolveBuildingQuery(query: string): {
  code: string | null;
  name: string | null;
  lat?: number;
  lon?: number;
} {
  const q = query.trim();
  const upper = q.toUpperCase();
  if (BUILDINGS[upper]) {
    return { code: upper, name: BUILDINGS[upper].name, lat: BUILDINGS[upper].lat, lon: BUILDINGS[upper].lon };
  }
  const qLower = q.toLowerCase();
  for (const [code, b] of Object.entries(BUILDINGS)) {
    if (b.name.toLowerCase().includes(qLower)) {
      return { code, name: b.name, lat: b.lat, lon: b.lon };
    }
  }
  return { code: null, name: null };
}

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function formatClosures(
  posts: Array<WpPost & { categoryLabel: string }>,
  opts: { query?: string; limit?: number } = {},
): string {
  const q = opts.query?.trim().toLowerCase() ?? "";
  let filtered = posts;
  if (q) {
    filtered = posts.filter((p) => {
      const hay = `${stripWpHtml(p.title.rendered, 300)} ${stripWpHtml(p.content?.rendered ?? p.excerpt?.rendered, 1500)}`.toLowerCase();
      return hay.includes(q);
    });
  }
  const items = filtered.slice(0, opts.limit ?? 10);
  if (!items.length) {
    return `No campus construction or winter weather notices match${opts.query ? ` "${opts.query}"` : ""}.`;
  }
  return (
    `Purdue campus closures & weather notices (${items.length}):\n\n` +
    items
      .map((p) => {
        const title = stripWpHtml(p.title.rendered, 200);
        const body = stripWpHtml(p.excerpt?.rendered || p.content?.rendered, 450);
        return `[${p.categoryLabel}] ${title}\n  ${prettyStamp(p.date)}\n  ${body}\n  ${p.link}`;
      })
      .join("\n\n")
  );
}

export function formatParkingData(opts: {
  lots: ArcGisFeature<SurfaceLotAttrs>[];
  meters: ArcGisFeature<MeterAttrs>[];
  ada: ArcGisFeature<AdaSpaceAttrs>[];
  notices: WpPost[];
  guides: WpPost[];
  query?: string;
  permit?: string;
  type?: "all" | "lots" | "meters" | "ada" | "notices" | "guides";
  limit?: number;
}): string {
  const q = opts.query?.trim().toLowerCase() ?? "";
  const pFilter = opts.permit?.trim().toUpperCase() ?? "";
  const kind = opts.type ?? "all";
  const max = opts.limit ?? 15;
  const sections: string[] = [];

  if (kind === "all" || kind === "lots") {
    let lots = opts.lots.map((f) => f.attributes);
    if (pFilter) lots = lots.filter((l) => (l.LOT_PERM ?? "").trim().toUpperCase() === pFilter);
    if (q) {
      lots = lots.filter((l) =>
        `${l.LotName ?? ""} ${l.LotDesc ?? ""} ${l.ReportDesc ?? ""} ${l.LOT_PERM ?? ""} ${l.SnowRoute ?? ""}`
          .toLowerCase()
          .includes(q),
      );
    }
    const permCounts = new Map<string, number>();
    for (const l of lots) {
      const code = (l.LOT_PERM ?? "").trim() || "Unassigned";
      permCounts.set(code, (permCounts.get(code) ?? 0) + 1);
    }
    const summary = [...permCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([k, v]) => `${k}:${v}`)
      .join(", ");
    const lines = lots.slice(0, max).map(
      (l) =>
        `  ${(l.LotName ?? l.LotDesc ?? "Lot").trim()} [Permit ${(l.LOT_PERM ?? "?").trim() || "—"}] — ${(l.ReportDesc ?? l.LotDesc ?? "").trim()} (${l.PTYPE ?? "Surface"}${l.SnowRoute ? `, Snow: ${l.SnowRoute}` : ""})`,
    );
    sections.push(
      `Surface Parking Lots (${lots.length} matching${summary ? `; permits: ${summary}` : ""}):\n` +
        (lines.length ? lines.join("\n") : "  None matching."),
    );
  }

  if (kind === "all" || kind === "meters") {
    let meters = opts.meters;
    if (q) {
      meters = meters.filter((m) =>
        `${m.attributes.Lot_Abbr ?? ""} ${m.attributes.Layer ?? ""} ${m.attributes.Lot_Numb ?? ""}`
          .toLowerCase()
          .includes(q),
      );
    }
    const lines = meters.slice(0, max).map((m) => {
      const a = m.attributes;
      const coords =
        m.geometry?.y !== undefined && m.geometry?.x !== undefined
          ? ` (${m.geometry.y.toFixed(5)}, ${m.geometry.x.toFixed(5)})`
          : "";
      return `  ${a.Lot_Abbr ?? "Meter"} #${a.Lot_Numb ?? "?"} — ${a.Layer ?? "Metered"}${a.Garage_LVL ? ` (${a.Garage_LVL})` : ""}${coords}`;
    });
    sections.push(
      `Metered / ParkMobile Spots (${meters.length} matching):\n` +
        (lines.length ? lines.join("\n") : "  None matching."),
    );
  }

  if (kind === "all" || kind === "ada") {
    let ada = opts.ada;
    if (pFilter) {
      ada = ada.filter((s) => (s.attributes.PLACARD ?? "").toUpperCase().includes(pFilter));
    }
    if (q) {
      ada = ada.filter((s) =>
        `${s.attributes.LOT_NAME ?? ""} ${s.attributes.PLACARD ?? ""} ${s.attributes.Lot_Type ?? ""}`
          .toLowerCase()
          .includes(q),
      );
    }
    const lines = ada.slice(0, max).map((s) => {
      const a = s.attributes;
      return `  ${a.LOT_NAME ?? "Lot"} #${a.LOT_NUMB ?? "?"} — ${a.PLACARD ?? "ADA"} (${a.Lot_Type ?? "Surface"}, open: ${a.SpOpen ?? "?"})`;
    });
    sections.push(
      `ADA / Handicap Spaces (${ada.length} matching):\n` +
        (lines.length ? lines.join("\n") : "  None matching."),
    );
  }

  if (kind === "all" || kind === "notices") {
    let notices = opts.notices;
    if (q) {
      notices = notices.filter((n) =>
        `${stripWpHtml(n.title.rendered, 200)} ${stripWpHtml(n.excerpt?.rendered ?? n.content?.rendered, 600)}`
          .toLowerCase()
          .includes(q),
      );
    }
    const lines = notices.slice(0, Math.min(max, 8)).map(
      (n) =>
        `  ${stripWpHtml(n.title.rendered, 180)} (${prettyStamp(n.date)})\n    ${stripWpHtml(n.excerpt?.rendered, 260)}\n    ${n.link}`,
    );
    sections.push(
      `Parking Notices (${notices.length} matching):\n` +
        (lines.length ? lines.join("\n") : "  None matching."),
    );
  }

  if (kind === "all" || kind === "guides") {
    let guides = opts.guides;
    if (q) {
      guides = guides.filter((g) =>
        `${g.slug ?? ""} ${stripWpHtml(g.title.rendered, 200)} ${stripWpHtml(g.content?.rendered, 2000)}`
          .toLowerCase()
          .includes(q),
      );
    }
    const lines = guides.map(
      (g) =>
        `  ${stripWpHtml(g.title.rendered, 180)} (${g.link})\n    ${stripWpHtml(g.content?.rendered, kind === "guides" ? 1200 : 350)}`,
    );
    sections.push(
      `Parking Guides (Visitors, EV, Students, Snow Routes):\n` +
        (lines.length ? lines.join("\n") : "  None matching."),
    );
  }

  return `Purdue campus parking\n\n${sections.join("\n\n")}`;
}

export function formatAccessibility(opts: {
  entries: ArcGisFeature<AccessibleEntryAttrs>[];
  adaSpaces: ArcGisFeature<AdaSpaceAttrs>[];
  building?: string;
  limit?: number;
}): string {
  const max = opts.limit ?? 25;
  const q = opts.building?.trim() ?? "";
  const qLower = q.toLowerCase();
  const resolved = q ? resolveBuildingQuery(q) : { code: null, name: null };

  let entries = opts.entries;
  let ada = opts.adaSpaces;

  if (q) {
    const codeTarget = resolved.code ?? q.toUpperCase();
    entries = entries.filter((e) => {
      const j = (e.attributes.Join_ ?? "").trim();
      const bCode = buildingCodeFromJoin(j);
      return bCode === codeTarget || j.toLowerCase().includes(qLower);
    });

    const directAda = ada.filter((s) => {
      const a = s.attributes;
      return (
        (resolved.code && (a.LOT_NAME ?? "").toUpperCase().includes(resolved.code)) ||
        `${a.LOT_NAME ?? ""} ${a.PLACARD ?? ""}`.toLowerCase().includes(qLower)
      );
    });

    if (directAda.length) {
      ada = directAda;
    } else if (resolved.lat !== undefined && resolved.lon !== undefined) {
      ada = ada
        .filter((s) => s.geometry?.y !== undefined && s.geometry?.x !== undefined)
        .map((s) => ({
          feature: s,
          dist: haversineMeters(resolved.lat!, resolved.lon!, s.geometry!.y!, s.geometry!.x!),
        }))
        .filter((x) => x.dist <= 350)
        .sort((a, b) => a.dist - b.dist)
        .map((x) => x.feature);
    } else {
      ada = [];
    }
  }

  if (!entries.length && !ada.length) {
    return `No accessible entrances or ADA parking spaces match${q ? ` "${q}"` : ""}.`;
  }

  const label = resolved.code
    ? `${resolved.code} — ${resolved.name}`
    : q || "All Purdue campus";

  const entryLines = entries.slice(0, max).map((e) => {
    const j = e.attributes.Join_ ?? "Unknown";
    const bCode = buildingCodeFromJoin(j);
    const bName = BUILDINGS[bCode]?.name;
    const coords =
      e.geometry?.y !== undefined && e.geometry?.x !== undefined
        ? ` (${e.geometry.y.toFixed(5)}, ${e.geometry.x.toFixed(5)})`
        : "";
    return `  ${j}${bName ? ` [${bName}]` : ""}${coords}`;
  });

  const adaLines = ada.slice(0, max).map((s) => {
    const a = s.attributes;
    const dist =
      resolved.lat !== undefined &&
      resolved.lon !== undefined &&
      s.geometry?.y !== undefined &&
      s.geometry?.x !== undefined
        ? ` · ${Math.round(haversineMeters(resolved.lat, resolved.lon, s.geometry.y, s.geometry.x))}m away`
        : "";
    return `  ${a.LOT_NAME ?? "Lot"} #${a.LOT_NUMB ?? "?"} — ${a.PLACARD ?? "ADA"} (${a.Lot_Type ?? "Surface"}, open: ${a.SpOpen ?? "?"})${dist}`;
  });

  return (
    `Purdue accessibility — ${label}\n\n` +
    `Accessible Building Entrances (${entries.length}):\n${entryLines.length ? entryLines.join("\n") : "  None matching."}\n\n` +
    `ADA / Handicap Vehicle Spaces (${ada.length}):\n${adaLines.length ? adaLines.join("\n") : "  None matching."}`
  );
}

export function formatEmergencyStatus(page: WpPost | undefined): string {
  if (!page) return "Purdue emergency status page returned empty content.";
  const body = stripWpHtml(page.content?.rendered, 2500);
  const updated = page.modified ?? page.date;
  return (
    `Purdue Campus Emergency Status\n` +
    `Updated: ${prettyStamp(updated)}\n` +
    `URL: ${page.link}\n\n${body}`
  );
}

export function formatUnionAndSurplusPages(
  pages: WpPost[],
  building: "all" | "pmu" | "stew" | "krach" | "surplus" = "all",
): string {
  const keepSlugs: Record<string, string[]> = {
    pmu: ["hours"],
    stew: ["stew-hours"],
    krach: ["krach-hours"],
    surplus: ["shopping", "surplus", "lost-found"],
  };
  const filtered =
    building === "all"
      ? pages
      : pages.filter((p) => keepSlugs[building]?.includes(p.slug ?? ""));

  if (!filtered.length) return `No hours/info pages found for "${building}".`;

  return (
    `Purdue Union, Student Centers & Surplus Info\n\n` +
    filtered
      .map((p) => {
        const title = stripWpHtml(p.title.rendered, 200);
        const body = stripWpHtml(p.content?.rendered, 1800);
        return `=== ${title} ===\n${p.link}\n${body}`;
      })
      .join("\n\n")
  );
}

async function getWpJSON<T>(url: string, ttlMs: number): Promise<T> {
  try {
    return await getJSON<T>(url, { ttlMs });
  } catch {
    return await getJSON<T>(url, { ttlMs: 0 });
  }
}

export function registerCampus(server: McpServer) {
  const readOnlyAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  };

  server.registerTool(
    "campus_closures",
    {
      title: "Purdue construction & weather closures",
      description:
        "Active Purdue West Lafayette road, sidewalk, and bike-lane construction closures plus winter weather / snow route alerts. Source: purdue.edu/operations WordPress REST API.",
      annotations: readOnlyAnnotations,
      inputSchema: {
        category: z
          .enum(["all", "construction", "winter"])
          .optional()
          .describe("Filter by 'construction', 'winter', or 'all' (default)."),
        query: z.string().optional().describe("Keyword filter, e.g. 'MacArthur', 'bike', 'snow'."),
        limit: z.number().int().min(1).max(30).optional().describe("Max notices to return. Default 10."),
      },
    },
    async ({ category, query, limit }): Promise<ToolResult> => {
      const cat = category ?? "all";
      const perPage = Math.max(limit ?? 10, 15);
      const [constPosts, winterPosts] = await Promise.all([
        cat === "all" || cat === "construction"
          ? getWpJSON<WpPost[]>(`${OPS_WP}/posts?categories=44&per_page=${perPage}`, 10 * 60_000)
          : Promise.resolve([]),
        cat === "all" || cat === "winter"
          ? getWpJSON<WpPost[]>(`${OPS_WP}/posts?categories=46&per_page=${perPage}`, 10 * 60_000)
          : Promise.resolve([]),
      ]);

      const merged = new Map<number, WpPost & { categoryLabel: string }>();
      for (const p of constPosts) merged.set(p.id, { ...p, categoryLabel: "Construction" });
      for (const p of winterPosts) {
        const prev = merged.get(p.id);
        merged.set(p.id, {
          ...p,
          categoryLabel: prev ? `${prev.categoryLabel}/Winter` : "Winter Weather",
        });
      }
      const sorted = [...merged.values()].sort((a, b) => b.date.localeCompare(a.date));
      return text(formatClosures(sorted, { query, limit }));
    },
  );

  server.registerTool(
    "campus_parking",
    {
      title: "Purdue parking lots, meters & rules",
      description:
        "Purdue surface parking lots (with A/B/C/R/UV permit types and snow routes), ParkMobile metered spots, ADA spaces, active parking notices, and visitor/EV/student/snow-route guides. Source: Purdue ArcGIS + Operations Parking WP.",
      annotations: readOnlyAnnotations,
      inputSchema: {
        query: z.string().optional().describe("Keyword filter, e.g. 'Harrison', 'EV', 'visitor', 'Grant'."),
        permit: z.string().optional().describe("Permit type filter, e.g. 'A', 'B', 'C', 'AB', 'ABC', 'R', 'UV'."),
        type: z
          .enum(["all", "lots", "meters", "ada", "notices", "guides"])
          .optional()
          .describe("Dataset to return. Default 'all'."),
        limit: z.number().int().min(1).max(50).optional().describe("Max rows per dataset. Default 15."),
      },
    },
    async ({ query, permit, type, limit }): Promise<ToolResult> => {
      const kind = type ?? "all";
      const ttl = 60 * 60_000;
      const [lotsRes, metersRes, adaRes, noticesRes, guidesRes] = await Promise.all([
        kind === "all" || kind === "lots"
          ? getJSON<{ features?: ArcGisFeature<SurfaceLotAttrs>[] }>(arcgisUrl("SurfaceParkingLots"), { ttlMs: ttl })
          : Promise.resolve({ features: [] }),
        kind === "all" || kind === "meters"
          ? getJSON<{ features?: ArcGisFeature<MeterAttrs>[] }>(arcgisUrl("Metered_Parking_Spots"), { ttlMs: ttl })
          : Promise.resolve({ features: [] }),
        kind === "all" || kind === "ada"
          ? getJSON<{ features?: ArcGisFeature<AdaSpaceAttrs>[] }>(arcgisUrl("HandicapVehicleSpaces"), { ttlMs: ttl })
          : Promise.resolve({ features: [] }),
        kind === "all" || kind === "notices"
          ? getWpJSON<WpPost[]>(`${OPS_WP}/posts?categories=47&per_page=15`, 10 * 60_000)
          : Promise.resolve([]),
        kind === "all" || kind === "guides"
          ? getWpJSON<WpPost[]>(`${PARKING_WP}/pages?slug=visitors,electric-vehicles,students,snow-routes`, ttl)
          : Promise.resolve([]),
      ]);

      return text(
        formatParkingData({
          lots: lotsRes.features ?? [],
          meters: metersRes.features ?? [],
          ada: adaRes.features ?? [],
          notices: noticesRes,
          guides: guidesRes,
          query,
          permit,
          type: kind,
          limit,
        }),
      );
    },
  );

  server.registerTool(
    "campus_accessibility",
    {
      title: "Purdue accessible entrances & ADA parking",
      description:
        "Accessible building entrances and nearby ADA/handicap parking spaces across Purdue West Lafayette, filterable by building code or name (e.g. 'WALC', 'Stewart Center'). Source: Purdue ArcGIS.",
      annotations: readOnlyAnnotations,
      inputSchema: {
        building: z
          .string()
          .optional()
          .describe("Building code or name, e.g. 'WALC', 'Stewart', 'ARMS'."),
        limit: z.number().int().min(1).max(50).optional().describe("Max entries/spaces per section. Default 25."),
      },
    },
    async ({ building, limit }): Promise<ToolResult> => {
      const ttl = 60 * 60_000;
      const [entriesRes, adaRes] = await Promise.all([
        getJSON<{ features?: ArcGisFeature<AccessibleEntryAttrs>[] }>(
          arcgisUrl("BldgAccessibleEntry_view"),
          { ttlMs: ttl },
        ),
        getJSON<{ features?: ArcGisFeature<AdaSpaceAttrs>[] }>(
          arcgisUrl("HandicapVehicleSpaces"),
          { ttlMs: ttl },
        ),
      ]);

      return text(
        formatAccessibility({
          entries: entriesRes.features ?? [],
          adaSpaces: adaRes.features ?? [],
          building,
          limit,
        }),
      );
    },
  );

  server.registerTool(
    "campus_emergency_status",
    {
      title: "Purdue campus emergency status",
      description:
        "Official Purdue University West Lafayette and Indianapolis operational / emergency status banner. Source: purdue.edu/emergency.",
      annotations: readOnlyAnnotations,
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      const pages = await getWpJSON<WpPost[]>(`${EMERGENCY_WP}/pages?slug=home`, 60_000);
      return text(formatEmergencyStatus(pages[0]));
    },
  );

  server.registerTool(
    "union_building_hours",
    {
      title: "PMU, STEW, KRACH hours & Surplus Store",
      description:
        "Operating hours for Purdue Memorial Union (PMU), Stewart Center (STEW), and Krach Leadership Center (KRACH), plus Purdue Surplus Store hours, shopping links, and Central Lost and Found. Source: purdue.edu/operations/{pmu,surplus}.",
      annotations: readOnlyAnnotations,
      inputSchema: {
        building: z
          .enum(["all", "pmu", "stew", "krach", "surplus"])
          .optional()
          .describe("Specific building or 'surplus', or 'all' (default)."),
      },
    },
    async ({ building }): Promise<ToolResult> => {
      const b = building ?? "all";
      const ttl = 30 * 60_000;
      const [pmuPages, surplusPages] = await Promise.all([
        b === "all" || b === "pmu" || b === "stew" || b === "krach"
          ? getWpJSON<WpPost[]>(`${PMU_WP}/pages?slug=hours,stew-hours,krach-hours`, ttl)
          : Promise.resolve([]),
        b === "all" || b === "surplus"
          ? getWpJSON<WpPost[]>(`${SURPLUS_WP}/pages?slug=shopping,surplus,lost-found`, ttl)
          : Promise.resolve([]),
      ]);
      return text(formatUnionAndSurplusPages([...pmuPages, ...surplusPages], b));
    },
  );
}
