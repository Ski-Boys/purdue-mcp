import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import test from "node:test";
import { handleHttpRequest } from "../dist/http.js";
import {
  clearHttpJsonCache,
  directFetch,
  getJSON,
  isWafOrChallengeResponse,
  PublicCookieJar,
  UpstreamError,
} from "../dist/lib/http.js";
import {
  setTelemetryClientForTest,
  SPAN_KIND_SERVER,
  TelemetryClient,
  withSpan,
} from "../dist/lib/telemetry.js";
import { TtlCache } from "../dist/lib/ttl-cache.js";
import { prewarmHttpMcpServerPool } from "../dist/server.js";
import {
  clearBannerPublicCaches,
  fetchBannerCourseSections,
  invalidateBannerAvailabilityCache,
} from "../dist/sources/banner.js";
import {
  clearCourseInsightsCaches,
  searchCourseInsightsByInstructor,
} from "../dist/sources/course-insights.js";
import {
  clearRmpCaches,
  fetchPurdueRmpProfessor,
} from "../dist/sources/ratemyprofessors.js";

test("TtlCache enforces bounded LRU eviction and singleflight coalescing", async () => {
  let now = 10_000;
  const cache = new TtlCache({ maxEntries: 2, now: () => now });

  cache.set("a", 1, 5_000);
  cache.set("b", 2, 5_000);
  // Touch "a" so "b" becomes least recently used.
  assert.deepEqual(cache.get("a"), { hit: true, value: 1 });
  cache.set("c", 3, 5_000);

  assert.deepEqual(cache.get("b"), { hit: false });
  assert.deepEqual(cache.get("a"), { hit: true, value: 1 });
  assert.deepEqual(cache.get("c"), { hit: true, value: 3 });

  // Singleflight coalesces concurrent identical loads into 1 upstream call.
  let loadCalls = 0;
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      cache.getOrLoad("sf", 5_000, async () => {
        loadCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { ok: true, seq: loadCalls };
      }),
    ),
  );
  assert.equal(loadCalls, 1);
  for (const r of results) {
    assert.deepEqual(r, { ok: true, seq: 1 });
  }

  // Subsequent read hits cache.
  const hitVal = await cache.getOrLoad("sf", 5_000, async () => {
    loadCalls += 1;
    return { ok: true, seq: 99 };
  });
  assert.equal(loadCalls, 1);
  assert.deepEqual(hitVal, { ok: true, seq: 1 });

  // Expiry evicts stale entry.
  now += 6_000;
  assert.deepEqual(cache.get("sf"), { hit: false });
});

test("TtlCache never caches rejected promises, shouldCache=false, or pre-invalidation inflight writes", async () => {
  const cache = new TtlCache({ maxEntries: 16 });
  let attempts = 0;

  await assert.rejects(
    () =>
      cache.getOrLoad("err", 60_000, async () => {
        attempts += 1;
        throw new Error("upstream 500");
      }),
    /upstream 500/,
  );
  assert.equal(cache.size, 0);

  const val = await cache.getOrLoad(
    "blocked",
    60_000,
    async () => ({ blocked: true }),
    { shouldCache: (v) => !v.blocked },
  );
  assert.deepEqual(val, { blocked: true });
  assert.equal(cache.size, 0);

  // In-flight load started before invalidatePrefix must NOT populate cache after invalidation.
  let releaseLoader;
  const gate = new Promise((r) => {
    releaseLoader = r;
  });
  const inflight = cache.getOrLoad("avail:202720:CS:18000", 45_000, async () => {
    await gate;
    return { seats: 5 };
  });
  cache.invalidatePrefix("avail:202720:");
  releaseLoader();
  const res = await inflight;
  assert.deepEqual(res, { seats: 5 });
  assert.deepEqual(cache.get("avail:202720:CS:18000"), { hit: false });
  assert.equal(attempts, 1);
});

test("directFetch isolates public cookies by host and falls back to browserFetch ONLY on 403/429/WAF challenge", async () => {
  const jar = new PublicCookieJar();
  const sentHeaders = [];
  let browserCalls = 0;

  // Redirect from host A -> host B must NOT leak host A cookies or Authorization to host B.
  const resRedirect = await directFetch("https://apps.mypurdue.purdue.edu/start", {
    cookieJar: jar,
    headers: { Authorization: "Bearer secret-public-should-strip" },
    fetchImpl: async (url, init) => {
      const h = new Headers(init?.headers);
      sentHeaders.push({ url: String(url), cookie: h.get("cookie"), auth: h.get("authorization") });
      if (String(url).startsWith("https://apps.mypurdue.purdue.edu/")) {
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://boilerclasses.com/landing",
            "set-cookie": "JSESSIONID=banner-only; Path=/",
          },
        });
      }
      return new Response('{"ok":true}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    browserFetchImpl: async () => {
      browserCalls += 1;
      return new Response("fallback");
    },
  });

  assert.equal(resRedirect.status, 200);
  assert.equal(browserCalls, 0);
  assert.equal(sentHeaders[1].url, "https://boilerclasses.com/landing");
  assert.equal(sentHeaders[1].cookie, null);
  assert.equal(sentHeaders[1].auth, null);
  assert.equal(jar.getCookieHeader("https://apps.mypurdue.purdue.edu/other"), "JSESSIONID=banner-only");
  assert.equal(jar.getCookieHeader("https://boilerclasses.com/other"), "");

  // 404 and 500 do NOT trigger browser fallback.
  for (const status of [404, 500]) {
    const r = await directFetch("https://example.test/api", {
      fetchImpl: async () => new Response("err", { status }),
      browserFetchImpl: async () => {
        browserCalls += 1;
        return new Response("should not run");
      },
    });
    assert.equal(r.status, status);
    assert.equal(browserCalls, 0);
  }

  // 403, 429, and Cloudflare HTML challenge DO trigger browserFetch fallback with isolatedContext when jar is set.
  let sawIsolated = false;
  const r403 = await directFetch("https://example.test/protected", {
    cookieJar: jar,
    fetchImpl: async () => new Response("Forbidden", { status: 403 }),
    browserFetchImpl: async (_url, init) => {
      browserCalls += 1;
      sawIsolated = Boolean(init?.isolatedContext);
      return new Response('{"ok":"via-browser"}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(r403.status, 200);
  assert.equal(await r403.text(), '{"ok":"via-browser"}');
  assert.equal(browserCalls, 1);
  assert.equal(sawIsolated, true);

  assert.equal(
    isWafOrChallengeResponse(
      200,
      new Headers({ "content-type": "text/html" }),
      "<html><head><title>Just a moment...</title></head></html>",
    ),
    true,
  );
  assert.equal(
    isWafOrChallengeResponse(200, new Headers({ "content-type": "text/html" }), "<html><body>Normal page</body></html>"),
    false,
  );
});

test("getJSON never caches 4xx/5xx/non-JSON and records cache.hit and transport.mode on spans", async () => {
  clearHttpJsonCache();
  const origFetch = globalThis.fetch;
  const spans = [];
  const telemetry = new TelemetryClient({
    endpoint: "https://otel.example.test",
    serviceName: "purdue-mcp-test",
    flushIntervalMs: 60_000,
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(String(init?.body));
      for (const rs of payload.resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) {
          for (const sp of ss.spans ?? []) spans.push(sp);
        }
      }
      return new Response("{}", { status: 200 });
    },
  });
  setTelemetryClientForTest(telemetry);

  let mode = "fail500";
  let upstreamHits = 0;
  globalThis.fetch = async (url) => {
    upstreamHits += 1;
    if (String(url).includes("otel.example.test")) {
      return new Response("{}", { status: 200 });
    }
    if (mode === "fail500") {
      return new Response("server error", { status: 500 });
    }
    if (mode === "badjson") {
      return new Response("<html>not json</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    return new Response(JSON.stringify({ value: 42 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    await assert.rejects(
      () => getJSON("https://public.purdue.test/item", { ttlMs: 60_000 }),
      (e) => e instanceof UpstreamError && e.status === 500,
    );
    mode = "badjson";
    await assert.rejects(
      () => getJSON("https://public.purdue.test/item", { ttlMs: 60_000 }),
      (e) => e instanceof UpstreamError,
    );

    mode = "ok";
    // Cold call -> cache.hit = false, transport.mode = direct
    await withSpan("mcp.tool", { attributes: { "mcp.tool.name": "test_cold" } }, async () => {
      const d = await getJSON("https://public.purdue.test/item", { ttlMs: 60_000 });
      assert.equal(d.value, 42);
    });
    const hitsAfterCold = upstreamHits;

    // Warm call -> cache.hit = true, zero upstream fetch
    await withSpan("mcp.tool", { attributes: { "mcp.tool.name": "test_warm" } }, async () => {
      const d = await getJSON("https://public.purdue.test/item", { ttlMs: 60_000 });
      assert.equal(d.value, 42);
    });
    assert.equal(upstreamHits, hitsAfterCold);

    await telemetry.flush();
    const attrMap = (sp) =>
      Object.fromEntries(
        (sp.attributes ?? []).map((a) => [
          a.key,
          a.value.boolValue ?? a.value.stringValue ?? a.value.intValue,
        ]),
      );
    const coldSpan = spans.find((s) => attrMap(s)["mcp.tool.name"] === "test_cold");
    const warmSpan = spans.find((s) => attrMap(s)["mcp.tool.name"] === "test_warm");
    assert.ok(coldSpan);
    assert.ok(warmSpan);
    assert.equal(attrMap(coldSpan)["cache.hit"], false);
    assert.equal(attrMap(coldSpan)["transport.mode"], "direct");
    assert.equal(attrMap(warmSpan)["cache.hit"], true);
  } finally {
    globalThis.fetch = origFetch;
    clearHttpJsonCache();
    await telemetry.shutdown();
    setTelemetryClientForTest(TelemetryClient.fromEnv({}));
  }
});

test("Banner partitions public jars per termCode, runs concurrently, and invalidates availability on UniTime write", async () => {
  clearBannerPublicCaches();
  clearHttpJsonCache();
  const origFetch = globalThis.fetch;

  let selectCalls = 0;
  let searchCalls = 0;
  let seatsSpring = 12;
  const seenCookiesByTerm = new Map();

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const hdrs = new Headers(init?.headers);
    const bodyStr = typeof init?.body === "string" ? init.body : "";

    if (u.includes("classSearch/getTerms")) {
      return new Response(
        JSON.stringify([
          { code: "202720", description: "Spring 2027" },
          { code: "202710", description: "Fall 2026 (View Only)" },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("term/search")) {
      selectCalls += 1;
      const term = new URLSearchParams(bodyStr).get("term");
      return new Response("{}", {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": `JSESSIONID=jar-${term}; Path=/`,
        },
      });
    }
    if (u.includes("classSearch/resetDataForm")) {
      return new Response("{}", { status: 200 });
    }
    if (u.includes("searchResults/searchResults")) {
      searchCalls += 1;
      const parsed = new URL(u);
      const term = parsed.searchParams.get("txt_term");
      seenCookiesByTerm.set(term, hdrs.get("cookie"));
      const seats = term === "202720" ? seatsSpring : 99;
      return new Response(
        JSON.stringify({
          success: true,
          totalCount: 1,
          data: [
            {
              term,
              courseReferenceNumber: term === "202720" ? "35051" : "13610",
              subject: "CS",
              courseNumber: "18000",
              seatsAvailable: seats,
              maximumEnrollment: 100,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`Unexpected fetch in banner test: ${u}`);
  };

  try {
    // Run 6 concurrent calls for Spring 2027 (202720) + 4 concurrent calls for Fall 2026 (202710).
    const springCalls = Array.from({ length: 6 }, () => fetchBannerCourseSections("CS", "180", "202720"));
    const fallCalls = Array.from({ length: 4 }, () => fetchBannerCourseSections("CS", "180", "202710"));
    const all = await Promise.all([...springCalls, ...fallCalls]);

    assert.equal(selectCalls, 2, "only 1 selectSearchTerm per distinct termCode");
    assert.equal(searchCalls, 2, "coalesced into 1 searchResults per termCode");
    assert.equal(seenCookiesByTerm.get("202720"), "JSESSIONID=jar-202720");
    assert.equal(seenCookiesByTerm.get("202710"), "JSESSIONID=jar-202710");
    assert.equal(all[0].sections[0].seatsAvailable, 12);
    assert.equal(all[6].sections[0].seatsAvailable, 99);

    // Warm jar reuse for a different course in 202720 does NOT re-call selectSearchTerm.
    await fetchBannerCourseSections("MA", "261", "202720");
    assert.equal(selectCalls, 2);
    assert.equal(searchCalls, 3);

    // UniTime write invalidation clears 202720 availability cache while preserving 202710.
    seatsSpring = 11;
    invalidateBannerAvailabilityCache("Spring2027PWL");

    const refreshedSpring = await fetchBannerCourseSections("CS", "180", "202720");
    const cachedFall = await fetchBannerCourseSections("CS", "180", "202710");
    assert.equal(refreshedSpring.sections[0].seatsAvailable, 11);
    assert.equal(cachedFall.sections[0].seatsAvailable, 99);
    assert.equal(searchCalls, 4, "202720 re-fetched, 202710 remained cached");
  } finally {
    globalThis.fetch = origFetch;
    clearBannerPublicCaches();
    clearHttpJsonCache();
  }
});

test("Concurrent >= 12 HTTP POST requests share zero McpServer/Transport state and emit clean responses", async () => {
  clearHttpJsonCache();
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://127.0.0.1:")) {
      return origFetch(url, init);
    }
    if (u.includes("api.purdue.io/odata/Buildings")) {
      return new Response(
        JSON.stringify({
          value: [
            { ShortCode: "WALC", Name: "Wilmeth Active Learning Center" },
            { ShortCode: "LWSN", Name: "Lawson Computer Science Building" },
            { ShortCode: "BHEE", Name: "Electrical Engineering Building" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`Unexpected external fetch in HTTP test: ${u}`);
  };

  prewarmHttpMcpServerPool(4);
  const httpServer = createHttpServer((req, res) => {
    handleHttpRequest(req, res).catch((err) => {
      if (!res.headersSent) res.writeHead(500).end(String(err));
    });
  });

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const addr = httpServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

  try {
    const postMcp = async (payload) => {
      const res = await origFetch(baseUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(payload),
      });
      const body = await res.text();
      return { status: res.status, contentType: res.headers.get("content-type") ?? "", body };
    };

    const parseMcpBody = (raw) => {
      const trimmed = raw.trim();
      if (trimmed.startsWith("{")) return JSON.parse(trimmed);
      const dataLines = trimmed
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .filter(Boolean);
      return JSON.parse(dataLines[dataLines.length - 1]);
    };

    const queries = ["WALC", "LWSN", "BHEE", "WALC", "LWSN", "BHEE", "WALC", "LWSN", "BHEE", "WALC"];
    const requests = [
      postMcp({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
      postMcp({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      ...queries.map((q, idx) =>
        postMcp({
          jsonrpc: "2.0",
          id: idx + 10,
          method: "tools/call",
          params: { name: "find_building", arguments: { query: q } },
        }),
      ),
    ];

    const responses = await Promise.all(requests);
    assert.equal(responses.length, 12);
    for (const r of responses) {
      assert.equal(r.status, 200, r.body);
    }

    const initMsg = parseMcpBody(responses[0].body);
    assert.equal(initMsg.id, 1);
    assert.equal(initMsg.result.serverInfo.name, "purdue-mcp");

    const listMsg = parseMcpBody(responses[1].body);
    assert.equal(listMsg.id, 2);
    assert.equal(listMsg.result.tools.length, 70);

    for (let i = 0; i < queries.length; i++) {
      const msg = parseMcpBody(responses[i + 2].body);
      assert.equal(msg.id, i + 10);
      const txt = msg.result?.content?.[0]?.text ?? "";
      assert.match(txt, new RegExp(queries[i]), `Response ${i} leaked wrong building: ${txt}`);
    }
  } finally {
    globalThis.fetch = origFetch;
    clearHttpJsonCache();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test("RMP never caches transient 5xx/network errors or failed BoilerClasses fallback, while caching genuine 200 empty results", async () => {
  clearRmpCaches();
  const origFetch = globalThis.fetch;

  let rmpMode = "err500";
  let bcMode = "err500";
  let rmpCalls = 0;
  let bcCalls = 0;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("ratemyprofessors.com/graphql")) {
      rmpCalls += 1;
      if (rmpMode === "err500") return new Response("bad gateway", { status: 502 });
      if (rmpMode === "err429") return new Response("rate limited", { status: 429 });
      if (rmpMode === "empty") {
        return new Response(JSON.stringify({ data: { newSearch: { teachers: { edges: [] } } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          data: {
            newSearch: {
              teachers: {
                edges: [
                  {
                    node: {
                      id: "VGVhY2hlci0x",
                      legacyId: 12345,
                      firstName: "Paul",
                      lastName: "Valiant",
                      department: "Computer Science",
                      avgRating: 4.5,
                      avgDifficulty: 3.8,
                      numRatings: 20,
                      wouldTakeAgainPercent: 85,
                      teacherRatingTags: [],
                    },
                  },
                ],
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("boilerclasses.com/api/ratings")) {
      bcCalls += 1;
      if (bcMode === "err500") return new Response("upstream down", { status: 500 });
      return new Response(
        JSON.stringify({
          prof: [
            {
              id: "bc-1",
              legacyId: 54321,
              firstName: "Jane",
              lastName: "Fallback",
              department: "Math",
              avgRating: 4.0,
              avgDifficulty: 3.0,
              numRatings: 10,
              wouldTakeAgainPercent: 80,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`Unexpected fetch in RMP test: ${u}`);
  };

  try {
    // 1. Transient 502 must return null gracefully AND NOT cache null.
    const first = await fetchPurdueRmpProfessor("Paul Valiant");
    assert.equal(first, null);
    assert.equal(rmpCalls, 1);

    rmpMode = "ok";
    const second = await fetchPurdueRmpProfessor("Paul Valiant");
    assert.equal(second?.legacyId, 12345);
    assert.equal(rmpCalls, 2, "must retry upstream after transient 502");

    // 2. 429 + failed BoilerClasses fallback (500) must NOT cache empty result.
    rmpMode = "err429";
    bcMode = "err500";
    const fbFail = await fetchPurdueRmpProfessor("Jane Fallback");
    assert.equal(fbFail, null);
    assert.equal(bcCalls, 1);

    bcMode = "ok";
    const fbOk = await fetchPurdueRmpProfessor("Jane Fallback");
    assert.equal(fbOk?.legacyId, 54321);
    assert.equal(bcCalls, 2, "must retry BoilerClasses fallback after transient 500");

    // 3. Genuine 200 OK empty result IS cached.
    rmpMode = "empty";
    const callsBeforeEmpty = rmpCalls;
    assert.equal(await fetchPurdueRmpProfessor("Nobody"), null);
    assert.equal(await fetchPurdueRmpProfessor("Nobody"), null);
    assert.equal(rmpCalls, callsBeforeEmpty + 1);
  } finally {
    globalThis.fetch = origFetch;
    clearRmpCaches();
  }
});

test("Course Insights suggestInstructor never caches transient 5xx/non-JSON errors, while caching genuine 200 empty suggestions", async () => {
  clearCourseInsightsCaches();
  const origFetch = globalThis.fetch;

  let suggestMode = "err500";
  let suggestCalls = 0;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/CourseInsights/")) {
      return new Response("<html>ok</html>", {
        status: 200,
        headers: {
          "content-type": "text/html",
          "set-cookie": "JSESSIONID=ci-test-jar; Path=/",
        },
      });
    }
    if (u.includes("/CourseInsights/courseDocument/suggestInstructor")) {
      suggestCalls += 1;
      if (suggestMode === "err500") return new Response("error", { status: 503 });
      if (suggestMode === "nonjson") {
        return new Response("<html>Maintenance</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response("[]", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch in Course Insights test: ${u}`);
  };

  try {
    await assert.rejects(
      () => searchCourseInsightsByInstructor("Glubokov", "PWL"),
      /HTTP 503/,
    );
    assert.equal(suggestCalls, 1);

    suggestMode = "nonjson";
    await assert.rejects(
      () => searchCourseInsightsByInstructor("Glubokov", "PWL"),
      /non-JSON/,
    );
    assert.equal(suggestCalls, 2);

    // Genuine 200 OK empty array IS cached.
    suggestMode = "empty";
    const res1 = await searchCourseInsightsByInstructor("Glubokov", "PWL");
    const res2 = await searchCourseInsightsByInstructor("Glubokov", "PWL");
    assert.deepEqual(res1.docs, []);
    assert.deepEqual(res2.docs, []);
    assert.equal(suggestCalls, 3, "only 1 upstream call for cached genuine 200 []");
  } finally {
    globalThis.fetch = origFetch;
    clearCourseInsightsCaches();
  }
});
