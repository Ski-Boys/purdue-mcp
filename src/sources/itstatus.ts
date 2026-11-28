import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { browserFetch } from "../lib/browser.js";
import { stripHtml, UpstreamError } from "../lib/http.js";
import { campusNowLabel, prettyStamp } from "../lib/time.js";
import { text, type ToolResult } from "../lib/result.js";

const GQL_URL = "https://one.purdue.edu/api/graphql";
const RCAC_OUTAGES_URL = "https://www.rcac.purdue.edu/news/rss/Outages";
const RCAC_MAINTENANCE_URL = "https://www.rcac.purdue.edu/news/rss/Maintenance";

const UA =
  "purdue-mcp/0.1 (+https://github.com/sharziki/purdue-mcp) open-source MCP server";

const GQL_QUERY = `{
  getStatusMessage { title body }
  getServiceStatuses {
    id
    name
    services {
      id
      name
      status
      statusLastUpdate
      messageTitle
      messageBody
    }
  }
}`;

export type ItService = {
  id: number;
  name: string;
  status: string;
  statusLastUpdate: string | null;
  messageTitle: string | null;
  messageBody: string | null;
};

export type ItServiceCategory = {
  id: number;
  name: string;
  services: ItService[];
};

export type ItStatusMessage = {
  title: string | null;
  body: string | null;
};

export type RcacItem = {
  kind: "Outage" | "Maintenance";
  title: string;
  link: string;
  pubDate: string;
  description: string;
};

type CacheEntry<T> = { at: number; value: T };
const statusCache = new Map<string, CacheEntry<unknown>>();

async function cachedFetch<T>(
  key: string,
  ttlMs: number,
  loader: () => Promise<T>,
): Promise<T> {
  const hit = statusCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
  const value = await loader();
  statusCache.set(key, { at: Date.now(), value });
  return value;
}

async function fetchOnePurdueStatus(): Promise<{
  getStatusMessage?: ItStatusMessage | null;
  getServiceStatuses?: Array<{
    id?: number;
    name?: string | null;
    services?: Array<ItService | null> | null;
  } | null> | null;
}> {
  return cachedFetch("onepurdue:graphql", 60_000, async () => {
    const res = await browserFetch(GQL_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": UA,
      },
      body: JSON.stringify({ query: GQL_QUERY }),
      timeoutMs: 20_000,
    });
    const body = await res.text();
    if (!res.ok) throw new UpstreamError(GQL_URL, res.status, body);
    const parsed = JSON.parse(body) as {
      data?: {
        getStatusMessage?: ItStatusMessage | null;
        getServiceStatuses?: Array<{
          id?: number;
          name?: string | null;
          services?: Array<ItService | null> | null;
        } | null> | null;
      };
      errors?: Array<{ message?: string }>;
    };
    if (parsed.errors?.length && !parsed.data) {
      throw new Error(`OnePurdue GraphQL error: ${parsed.errors.map((e) => e.message).join("; ")}`);
    }
    return parsed.data ?? {};
  });
}

async function fetchRssText(url: string): Promise<string> {
  return cachedFetch(`rss:${url}`, 5 * 60_000, async () => {
    const res = await browserFetch(url, {
      headers: {
        Accept: "application/rss+xml, application/xml, text/xml, */*",
        "User-Agent": UA,
      },
      timeoutMs: 20_000,
    });
    const body = await res.text();
    if (!res.ok) throw new UpstreamError(url, res.status, body);
    return body;
  });
}

/**
 * Filter null categories and null service entries from OnePurdue's
 * `getServiceStatuses` payload, normalizing text fields.
 */
export function parseItServiceStatuses(
  rawCategories:
    | Array<{
        id?: number | null;
        name?: string | null;
        services?: Array<Partial<ItService> | null> | null;
      } | null>
    | null
    | undefined,
): ItServiceCategory[] {
  if (!Array.isArray(rawCategories)) return [];
  const out: ItServiceCategory[] = [];
  for (const cat of rawCategories) {
    if (!cat || !cat.name) continue;
    const services: ItService[] = [];
    for (const svc of cat.services ?? []) {
      if (!svc || !svc.name) continue;
      services.push({
        id: Number(svc.id ?? 0),
        name: svc.name.trim(),
        status: (svc.status ?? "Unknown").trim(),
        statusLastUpdate: svc.statusLastUpdate ?? null,
        messageTitle: svc.messageTitle ? stripHtml(svc.messageTitle, 200) : null,
        messageBody: svc.messageBody ? stripHtml(svc.messageBody, 500) : null,
      });
    }
    if (services.length) {
      out.push({
        id: Number(cat.id ?? 0),
        name: cat.name.trim(),
        services,
      });
    }
  }
  return out;
}

function xmlTag(block: string, name: string): string {
  const m = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(block);
  if (!m) return "";
  return m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
}

/** Parse `<item>` blocks from an RCAC RSS feed. */
export function parseRcacRss(xml: string, kind: "Outage" | "Maintenance"): RcacItem[] {
  const items: RcacItem[] = [];
  for (const match of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = match[1];
    const title = stripHtml(xmlTag(block, "title"), 200);
    if (!title) continue;
    items.push({
      kind,
      title,
      link: stripHtml(xmlTag(block, "link"), 300),
      pubDate: xmlTag(block, "pubDate"),
      description: stripHtml(xmlTag(block, "description"), 350),
    });
  }
  return items;
}

export function formatItServiceStatus(opts: {
  banner?: ItStatusMessage | null;
  categories: ItServiceCategory[];
  rcacItems?: RcacItem[];
  rcacErrors?: string[];
  query?: string;
  includeRcac?: boolean;
}): string {
  const q = opts.query?.trim().toLowerCase() ?? "";
  const matches = (s: string | null | undefined) => (s ? s.toLowerCase().includes(q) : false);

  const lines: string[] = [`Purdue IT service status — ${campusNowLabel()}`];

  if (opts.banner?.title || opts.banner?.body) {
    const title = stripHtml(opts.banner.title, 200);
    const body = stripHtml(opts.banner.body, 400);
    lines.push(`Overall: ${[title, body].filter(Boolean).join(" — ")}`);
  }

  const filteredCats: ItServiceCategory[] = [];
  for (const cat of opts.categories) {
    if (!q || matches(cat.name)) {
      filteredCats.push(cat);
      continue;
    }
    const matchingServices = cat.services.filter(
      (s) =>
        matches(s.name) ||
        matches(s.status) ||
        matches(s.messageTitle) ||
        matches(s.messageBody),
    );
    if (matchingServices.length) {
      filteredCats.push({ ...cat, services: matchingServices });
    }
  }

  const nonUp = filteredCats.flatMap((c) =>
    c.services
      .filter((s) => s.status.toLowerCase() !== "up")
      .map((s) => ({ category: c.name, service: s })),
  );

  if (nonUp.length) {
    lines.push("");
    lines.push(`Active service issues (${nonUp.length}):`);
    for (const { category, service } of nonUp) {
      const updated = service.statusLastUpdate ? prettyStamp(service.statusLastUpdate) : "";
      lines.push(
        `  [${service.status.toUpperCase()}] ${service.name} (${category})${updated ? ` · ${updated}` : ""}`,
      );
      if (service.messageTitle || service.messageBody) {
        lines.push(`    ${[service.messageTitle, service.messageBody].filter(Boolean).join(": ")}`);
      }
    }
  }

  if (filteredCats.length) {
    lines.push("");
    for (const cat of filteredCats) {
      lines.push(`${cat.name}:`);
      for (const s of cat.services) {
        const note =
          s.status.toLowerCase() !== "up" && s.messageTitle
            ? ` — ${s.messageTitle}`
            : "";
        lines.push(`  [${s.status}] ${s.name}${note}`);
      }
    }
  } else if (q) {
    lines.push(`\nNo Purdue IT services match "${opts.query}".`);
  }

  if (opts.includeRcac !== false) {
    const rcac = (opts.rcacItems ?? []).filter(
      (item) => !q || matches(item.title) || matches(item.description) || matches(item.kind),
    );
    lines.push("");
    lines.push("RCAC HPC Outages & Maintenance:");
    if (rcac.length) {
      for (const item of rcac.slice(0, 12)) {
        const when = item.pubDate ? ` · ${prettyStamp(item.pubDate)}` : "";
        lines.push(`  [${item.kind}] ${item.title}${when}`);
        if (item.description) lines.push(`    ${item.description}`);
        if (item.link) lines.push(`    ${item.link}`);
      }
    } else if (opts.rcacErrors?.length) {
      lines.push(`  RCAC feed unavailable: ${opts.rcacErrors.join("; ")}`);
    } else {
      lines.push(
        q
          ? `  No RCAC outage or maintenance notices match "${opts.query}".`
          : "  No recent RCAC outage or maintenance notices.",
      );
    }
  }

  return lines.join("\n");
}

export function registerItStatus(server: McpServer) {
  server.registerTool(
    "it_service_status",
    {
      title: "Purdue IT & RCAC service status",
      description:
        "Live operational status for Purdue IT services (Brightspace, myPurdue, BoilerKey/Authentication, PAL3.0/eduroam Wi-Fi, BoilerConnect, VPN, printing) plus RCAC research/course HPC cluster outages and maintenance (Scholar, Anvil, Bell, Gilbreth, Data Depot). Source: one.purdue.edu GraphQL + rcac.purdue.edu RSS.",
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
          .describe("Filter services or HPC notices by keyword, e.g. 'Brightspace', 'Wi-Fi', 'Scholar'."),
        include_rcac: z
          .boolean()
          .optional()
          .describe("Include RCAC HPC outages and maintenance notices. Default true."),
      },
    },
    async ({ query, include_rcac }): Promise<ToolResult> => {
      const wantRcac = include_rcac !== false;
      const [gqlRes, outagesRes, maintRes] = await Promise.allSettled([
        fetchOnePurdueStatus(),
        wantRcac ? fetchRssText(RCAC_OUTAGES_URL) : Promise.resolve(""),
        wantRcac ? fetchRssText(RCAC_MAINTENANCE_URL) : Promise.resolve(""),
      ]);

      if (gqlRes.status === "rejected" && (!wantRcac || (outagesRes.status === "rejected" && maintRes.status === "rejected"))) {
        throw gqlRes.reason;
      }

      const categories =
        gqlRes.status === "fulfilled"
          ? parseItServiceStatuses(gqlRes.value.getServiceStatuses)
          : [];
      const banner = gqlRes.status === "fulfilled" ? gqlRes.value.getStatusMessage : null;

      const rcacItems: RcacItem[] = [];
      const rcacErrors: string[] = [];
      if (wantRcac) {
        if (outagesRes.status === "fulfilled") {
          rcacItems.push(...parseRcacRss(outagesRes.value, "Outage"));
        } else {
          rcacErrors.push(`Outages: ${String(outagesRes.reason)}`);
        }
        if (maintRes.status === "fulfilled") {
          rcacItems.push(...parseRcacRss(maintRes.value, "Maintenance"));
        } else {
          rcacErrors.push(`Maintenance: ${String(maintRes.reason)}`);
        }
      }

      const notes: string[] = [];
      if (gqlRes.status === "rejected") {
        notes.push(`Note: OnePurdue IT status unavailable (${String(gqlRes.reason)}).`);
      }

      const body = formatItServiceStatus({
        banner,
        categories,
        rcacItems,
        rcacErrors,
        query,
        includeRcac: wantRcac,
      });

      return text(notes.length ? `${notes.join("\n")}\n\n${body}` : body);
    },
  );
}
