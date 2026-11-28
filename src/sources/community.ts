import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { browserFetch } from "../lib/browser.js";
import { stripHtml } from "../lib/http.js";
import { prettyStamp } from "../lib/time.js";
import { text, type ToolResult } from "../lib/result.js";

// Unofficial student-voice sources: the campus subreddit and the independent
// student newspaper. Both publish public feeds.
const REDDIT = "https://www.reddit.com/r/Purdue";
const EXPONENT = "https://www.purdueexponent.org/search/";
const STALE_FEED_DAYS = 30;

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

type Entry = { at: number; body: string };
const cache = new Map<string, Entry>();

export class FeedBlockedError extends Error {
  constructor(
    public url: string,
    public status: number,
  ) {
    super(`${url} returned ${status}`);
  }
}

async function feed(url: string, ttlMs = 5 * 60_000): Promise<string> {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return hit.body;
  const res = await browserFetch(url, {
    headers: { "User-Agent": UA, Accept: "application/rss+xml, application/atom+xml, */*" },
    timeoutMs: 20_000,
  });
  if (!res.ok) {
    if (res.status === 429 || res.status === 404 || res.status === 403) {
      throw new FeedBlockedError(url, res.status);
    }
    throw new Error(`${url} returned ${res.status}`);
  }
  const body = await res.text();
  cache.set(url, { at: Date.now(), body });
  return body;
}

const tag = (xml: string, name: string): string => {
  const m = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(xml);
  return stripHtml((m?.[1] ?? "").replace(/<!\[CDATA\[|\]\]>/g, ""), 400);
};

const attr = (xml: string, name: string, a: string): string =>
  new RegExp(`<${name}[^>]*${a}="([^"]+)"`, "i").exec(xml)?.[1] ?? "";

export type StaleCheck = {
  stale: boolean;
  newestMs: number | null;
  newestLabel: string | null;
  ageDays: number | null;
};

/** Inspect RSS/Atom item dates and flag feeds whose newest item is older than maxAgeDays. */
export function assessFeedFreshness(
  dates: string[],
  maxAgeDays = STALE_FEED_DAYS,
  nowMs = Date.now(),
): StaleCheck {
  let newestMs: number | null = null;
  for (const raw of dates) {
    const t = Date.parse(raw);
    if (!Number.isNaN(t) && (newestMs === null || t > newestMs)) newestMs = t;
  }
  if (newestMs === null) {
    return { stale: false, newestMs: null, newestLabel: null, ageDays: null };
  }
  const ageDays = Math.floor((nowMs - newestMs) / 86_400_000);
  return {
    stale: ageDays > maxAgeDays,
    newestMs,
    newestLabel: prettyStamp(new Date(newestMs).toISOString()),
    ageDays,
  };
}

export function formatExponentRss(
  xml: string,
  section: string,
  limit = 10,
  nowMs = Date.now(),
): string {
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, limit);
  if (!items.length) return `No Exponent articles in "${section}".`;

  const freshness = assessFeedFreshness(
    items.map((i) => tag(i[1], "pubDate")),
    STALE_FEED_DAYS,
    nowMs,
  );
  const warning = freshness.stale
    ? `[STATUS NOTE: Purdue Exponent RSS feed for "${section}" is stale — newest item is from ${freshness.newestLabel} (${freshness.ageDays} days old). Do NOT present these archived items as current news.]\n\n`
    : "";

  return (
    `Purdue Exponent — ${section}\n\n` +
    warning +
    items
      .map((i) => {
        const x = i[1];
        const desc = tag(x, "description").slice(0, 280);
        return `${tag(x, "title")}\n  ${prettyStamp(tag(x, "pubDate"))}\n  ${tag(x, "link")}${desc ? `\n  ${desc}` : ""}`;
      })
      .join("\n\n")
  );
}

export function formatBlockedMessage(source: string, status: number, url: string): string {
  const reason =
    status === 429
      ? "rate-limiting automated requests (HTTP 429 Too Many Requests)"
      : status === 404
        ? "returning HTTP 404 (endpoint blocked or unavailable)"
        : `blocking unauthenticated requests (HTTP ${status})`;
  return `${source} is currently unavailable: upstream is ${reason}.\nReference URL: ${url}`;
}

export function registerCommunity(server: McpServer) {
  server.registerTool(
    "reddit_purdue",
    {
      title: "What Purdue students are talking about",
      description:
        "Current posts from r/Purdue — the unofficial student pulse: housing and sublease chatter, campus gripes, events, advice threads, what is actually happening this week. Unofficial and unmoderated by the university; treat as opinion, not fact. Source: reddit.com/r/Purdue public feed.",
      inputSchema: {
        sort: z
          .enum(["hot", "new", "top", "rising"])
          .optional()
          .describe("Feed to read. Default 'hot'."),
        limit: z.number().int().min(1).max(50).optional().describe("Default 15."),
      },
    },
    async ({ sort, limit }): Promise<ToolResult> => {
      const mode = sort ?? "hot";
      const feedUrl = `${REDDIT}/${mode}/.rss?limit=${limit ?? 15}`;
      let xml: string;
      try {
        xml = await feed(feedUrl);
      } catch (err) {
        if (err instanceof FeedBlockedError) {
          return text(formatBlockedMessage(`r/Purdue (${mode})`, err.status, `${REDDIT}/${mode}/`));
        }
        throw err;
      }
      const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(0, limit ?? 15);
      if (!entries.length) return text("No r/Purdue posts returned.");
      return text(
        `r/Purdue — ${mode}\n\n` +
          entries
            .map((e) => {
              const x = e[1];
              const author = tag(x, "name");
              const body = tag(x, "content").slice(0, 260);
              return `${tag(x, "title")}\n  ${author} · ${prettyStamp(tag(x, "updated"))}\n  ${attr(x, "link", "href")}${body ? `\n  ${body}` : ""}`;
            })
            .join("\n\n"),
      );
    },
  );

  server.registerTool(
    "purdue_exponent",
    {
      title: "Purdue Exponent student newspaper",
      description:
        "Articles from the Purdue Exponent, the independent student newspaper — campus reporting, student government, local news, sports coverage. Editorially independent of the university. Source: purdueexponent.org public feed.",
      inputSchema: {
        section: z
          .enum(["news", "sports", "features", "opinions"])
          .optional()
          .describe("Section to read. Default 'news'."),
        limit: z.number().int().min(1).max(30).optional().describe("Default 10."),
      },
    },
    async ({ section, limit }): Promise<ToolResult> => {
      const sec = section ?? "news";
      const n = limit ?? 10;
      const url = `${EXPONENT}?f=rss&t=article&l=${n}&s=start_time&sd=desc&c=${sec}`;
      let xml: string;
      try {
        xml = await feed(url);
      } catch (err) {
        if (err instanceof FeedBlockedError) {
          return text(
            formatBlockedMessage(`Purdue Exponent (${sec})`, err.status, `https://www.purdueexponent.org/${sec}/`),
          );
        }
        throw err;
      }
      return text(formatExponentRss(xml, sec, n));
    },
  );
}
