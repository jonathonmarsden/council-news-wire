// Edge service for the council news bot.
//
// Serves, from Cloudflare's edge, two read-only views of the posts the bot
// has already published:
//   - Bluesky custom feeds (a feed generator): one feed per group of councils
//     in config/feeds.json.
//   - RSS: every region feed, every council, every state, and all of Australia.
//
// The bot pushes newly posted stories to POST /ingest every few minutes. The
// edge keeps its own copy (D1), so feeds and RSS keep serving if the host
// running the bot is down; they simply stop gaining new items.
import data from "./data.json";
import { SCHEMA, INBOX_SCHEMA } from "./schema";
import {
  type Feed, type Post, STATES, STATE_NAMES, clampLimit, cleanPost, decodeCursor,
  didDocument, encodeCursor, feedIdFromUri, feedUri, renderOpml, renderRss, wantsFeedPage, renderFeedPage, renderManifest, PAGE_CSS,
  classifyClient, hashId, viewerDid, cacheKey, buildAreas, type BlueskyOption,
  feedPath, pagePath, type Parts, NOT_COVERED, THEME_JS, pageHeader, renderNotFound, parseFollow, parseVisit, classifySource, storedHost, viaTag, countable, canonicalFeedPath,
  INBOX_MAX_BYTES, readCapped, toBase64, fromDomain, cleanDomain,
  DIGEST_WEEKS, weekStart, weekFromKey, digestCouncilIds, buildDigests, renderDigestRss, renderDigestTile, editionOf,
} from "./lib";
import { legacyRedirect } from "./lib";
import { ICON_180_PNG, ICON_192_PNG, ICON_512_PNG } from "./icons";

type Council = { id: string; name: string; state: string; news_url: string };
type Env = {
  DB: D1Database;
  // The Bluesky feed service lives at did:web:FEED_HOST forever: the 89 feed
  // records point there, so it must never change. PUBLIC_HOST is where people
  // read the site and RSS; when it differs, FEED_HOST redirects everything
  // except the feed service, the bot's /ingest and /edge to PUBLIC_HOST.
  FEED_HOST: string; // the old host, kept working while anything still calls it
  PUBLIC_HOST: string; // e.g. councilnewswire.au
  PUBLISHER_DID: string; // DID of the account that publishes the feed records
  INGEST_TOKEN: string; // shared with the bot; secret
  USAGE?: AnalyticsEngineDataset; // anonymous usage counts (see recordUsage)
  COUNT_LIMIT?: RateLimit; // per-address limit on the counts pages send (/edge/visit, /edge/follow)
  MAILBOX_TOKEN?: string; // read-only token for /edge/inbox; secret
  FORWARD_TO?: string; // a verified address that also gets a copy of mailbox mail; empty for none
};

const FEEDS: Feed[] = (data as any).feeds;
const COUNCILS: Record<string, Council> = (data as any).councils;
const FEED_BY_ID = new Map(FEEDS.map((f) => [f.id, f]));
const AREAS = buildAreas(FEEDS, Object.values(COUNCILS));
const REGIONS_OF = new Map(AREAS.councils.map((c) => [c.id, c.regions]));
const PAGE_ITEMS = 50;
// A feed has to hold everything that arrives between two visits by a reader,
// and some readers come only every few hours (Outlook only while it is open).
// The busiest day so far brought 415 stories across all councils and 114 in
// one state, so 50 covered barely an hour of the all-councils feed.
const RSS_ITEMS = 200;
const RSS_ITEMS_ALL = 500;
const SKELETON_WINDOW_DAYS = 14;
const PRUNE_MAX_ROWS = 5000; // per daily prune: ~20k D1 row writes with the indexes
// Share keys of the per-state Bluesky starter packs. They never change
// (scripts/feeds/publish_starter_packs.py derives them).
const STARTER_PACKS: Record<string, string> = {
  nsw: "3mzm37lic2224", vic: "3mzm37lic2324", qld: "3mzm37lic2424", wa: "3mzm37lic2524",
  sa: "3mzm37lic2624", tas: "3mzm37lic2724", nt: "3mzm37lic2a24", act: "3mzm37lic2b24",
};
const KEEP_PER_COUNCIL = 20; // stories kept per council however old (see ingest pruning)
const RSS_MAX_AGE = 600; // seconds
const SKELETON_MAX_AGE = 60; // seconds, for the Bluesky feed answers

// Headers for the HTML pages (the RSS index and readable feed pages). They are
// static and escaped, so this is hardening: no framing, no MIME sniffing, and no
// scripts beyond the page's own small inline one.
const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: https:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json; charset=utf-8", ...extra },
  });
const xrpcError = (error: string, message: string, status = 400) => json({ error, message }, status);

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      const moved = legacyRedirect(url, req.method, env.FEED_HOST, env.PUBLIC_HOST);
      if (moved) return Response.redirect(moved, 301);
      // The feed service answers as did:web:<host asked for>, on either host,
      // so the feed records can move from the old host to the new one with
      // both working throughout.
      const svcHost = url.hostname === env.FEED_HOST ? env.FEED_HOST : env.PUBLIC_HOST;
      if (path === "/.well-known/did.json") return json(didDocument(svcHost));
      if (path === "/xrpc/app.bsky.feed.describeFeedGenerator") {
        return json({
          did: `did:web:${svcHost}`,
          feeds: FEEDS.map((f) => ({ uri: feedUri(env.PUBLISHER_DID, f.id) })),
        });
      }
      if (path === "/xrpc/app.bsky.feed.getFeedSkeleton") {
        ctx.waitUntil(recordUsage(req, url, env, "feed"));
        return await cached(url, ctx, false, () => skeleton(url, env), SKELETON_MAX_AGE);
      }
      if (path === "/ingest") return await ingest(req, env);
      if (path === "/edge/health") return await health(env);
      if (path === "/edge/inbox") return await inbox(req, url, env);
      if (path === "/edge/follow") {
        // Only our own pages send these; the answer is the same either way.
        if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
        if (countable(req.headers, url.origin) && await underLimit(req, env)) {
          const f = parseFollow((await req.text()).slice(0, 200));
          if (f) ctx.waitUntil(recordUsage(req, new URL(f.feed, url), env, "follow", f.step));
        }
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      }
      if (path === "/edge/visit") {
        // Sent once by a page's own script when it is opened; same rules as above.
        if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
        if (countable(req.headers, url.origin) && await underLimit(req, env)) {
          const v = parseVisit((await req.text()).slice(0, 200));
          if (v) {
            const feed = feedPath(v.page);
            const home = v.page === "/" || v.page === "/index.html";
            const at = new URL(feed ?? (home ? "/" : "/other"), url);
            const source = classifySource(v.host, [env.PUBLIC_HOST, env.FEED_HOST]);
            ctx.waitUntil(recordUsage(req, at, env, "visit", source, storedHost(v.host, source), v.via));
          }
        }
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      }
      // A person's address for an area: the page for the feed it stands for.
      // The edge also gets near misses such as /nsw-news from its routes.
      if (url.hostname !== env.FEED_HOST && path !== "/rss" && !path.startsWith("/rss/")) {
        if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405 });
        const feed = feedPath(path);
        if (!feed) return new Response(renderNotFound(`https://${env.PUBLIC_HOST}`), { status: 404, headers: PAGE_HEADERS });
        const at = new URL(feed, url);
        ctx.waitUntil(recordUsage(req, at, env, "page"));
        return await cached(at, ctx, true, () => rss(at, env, true));
      }
      if (path === "/rss" || path.startsWith("/rss/")) {
        if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405 });
        const icon = iconResponse(path);
        if (icon) return icon;
        if (path === "/rss/areas.json") return json(AREAS, 200, { "cache-control": `public, max-age=${RSS_MAX_AGE}` });
        if (path.startsWith("/rss/digest/")) return await cached(url, ctx, false, () => digest(path, env), DIGEST_MAX_AGE);
        if (url.searchParams.get("view") === "manifest") return manifest(url, env);
        const page = wantsFeedPage(req.headers, url.searchParams.get("view"));
        // People go to the area's own page. Not cached: the same address must
        // keep giving RSS to feed readers.
        if (page && pagePath(path) !== path) {
          return new Response(null, { status: 302, headers: {
            location: `https://${env.PUBLIC_HOST}${pagePath(path)}${viaTag(url.search) ? `?via=${viaTag(url.search)}` : ""}`, "cache-control": "no-store", vary: "Sec-Fetch-Dest, Sec-Fetch-Mode" } });
        }
        ctx.waitUntil(recordUsage(req, url, env, page ? "page" : "rss"));
        const res = await cached(url, ctx, page, () => rss(url, env, page));
        // Browsers get a readable page, readers get RSS, from the same address.
        const out = new Response(res.body, res);
        out.headers.set("vary", "Sec-Fetch-Dest, Sec-Fetch-Mode");
        return out;
      }
      return new Response("not found", { status: 404 });
    } catch (e: any) {
      console.error(path, e?.stack || e);
      return path.startsWith("/xrpc/") ? xrpcError("InternalServerError", "internal error", 500)
        : new Response("internal error", { status: 500 });
    }
  },

  // Mail to the releases address (see cloudflare.config.ts). Cloudflare has
  // already refused mail that fails both SPF and DKIM. The message is kept as
  // received; the bot decides whether it is from a council and what it says.
  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    try {
      await env.DB.batch(INBOX_SCHEMA.map((sql) => env.DB.prepare(sql)));
      const day = new Date(Date.now() - 86400_000).toISOString();
      const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM inbox WHERE received_at > ?1").bind(day).first<{ n: number }>();
      if ((recent?.n ?? 0) >= INBOX_MAX_PER_DAY) { message.setReject("Mailbox is full for today"); return; }
      const { bytes, truncated } = await readCapped(message.raw as ReadableStream<Uint8Array>, INBOX_MAX_BYTES);
      const cut = (s: string | null, n: number) => (s || "").slice(0, n);
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO inbox (received_at, mail_from, from_domain, rcpt_to, subject, size, truncated, raw_b64)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
        ).bind(new Date().toISOString(), cut(message.from, 320), fromDomain(message.headers.get("from")), cut(message.to, 320),
          cut(message.headers.get("subject"), 300), message.rawSize, truncated ? 1 : 0, toBase64(bytes)),
        env.DB.prepare("DELETE FROM inbox WHERE received_at < ?1").bind(new Date(Date.now() - INBOX_KEEP_DAYS * 86400_000).toISOString()),
      ]);
    } catch (e) {
      // A message that cannot be stored is bounced, so the sender knows.
      console.error("mailbox", (e as Error)?.message);
      message.setReject("The message could not be stored");
      return;
    }
    // A person also gets a copy, so sign-up confirmations and replies are seen.
    if (env.FORWARD_TO) {
      try { await message.forward(env.FORWARD_TO); } catch (e) { console.error("mailbox forward", (e as Error)?.message); }
    }
  },
};

// ---- Bluesky feed skeleton -------------------------------------------------

async function skeleton(url: URL, env: Env): Promise<Response> {
  const feedId = feedIdFromUri(url.searchParams.get("feed") || "", env.PUBLISHER_DID);
  const feed = feedId ? FEED_BY_ID.get(feedId) : undefined;
  if (!feed) return xrpcError("UnknownFeed", "Unknown feed");
  const limit = clampLimit(url.searchParams.get("limit"));
  const rawCursor = url.searchParams.get("cursor");
  const cur = decodeCursor(rawCursor);
  if (rawCursor && !cur) return xrpcError("InvalidRequest", "Malformed cursor");

  // Read only the last SKELETON_WINDOW_DAYS before the cursor (or now) first: a
  // page of a busy feed is almost always in there, and it reads ~5x fewer rows
  // than scanning every member council's history. Quiet feeds that don't fill a
  // page fall back to the unbounded query, which is cheap for them anyway.
  const anchor = cur ? Date.parse(cur.postedAt) : Date.now();
  const since = new Date(anchor - SKELETON_WINDOW_DAYS * 86400e3).toISOString().replace(/\.\d{3}Z$/, "Z");
  const page = (windowed: boolean) => {
    const where = ["uri IS NOT NULL", "council_id IN (SELECT value FROM json_each(?1))"];
    const args: unknown[] = [JSON.stringify(feed.council_ids)];
    if (cur) { where.push(`(posted_at < ?2 OR (posted_at = ?2 AND uri < ?3))`); args.push(cur.postedAt, cur.uri); }
    if (windowed) { where.push(`posted_at >= ?${args.length + 1}`); args.push(since); }
    args.push(limit);
    return env.DB.prepare(`SELECT uri, posted_at FROM posts WHERE ${where.join(" AND ")}
      ORDER BY posted_at DESC, uri DESC LIMIT ?${args.length}`).bind(...args).all<{ uri: string; posted_at: string }>();
  };
  let { results } = await page(true);
  if (results.length < limit) ({ results } = await page(false));

  const last = results.length === limit ? results[results.length - 1] : null;
  return json(
    { feed: results.map((r) => ({ post: r.uri })), ...(last ? { cursor: encodeCursor(last.posted_at, last.uri) } : {}) },
    200, { "cache-control": `public, max-age=${SKELETON_MAX_AGE}` },
  );
}

// ---- RSS -------------------------------------------------------------------

type Resolved = { ch: { title: string; description: string; link: string }; where: string; arg: string | null };

/** "every council", or how many of them where some aren't carried. */
function coverage(st: string): string {
  const missing = NOT_COVERED.filter((c) => c.state === st).length;
  const have = Object.values(COUNCILS).filter((c) => c.state === st).length;
  return missing ? `${have} of the ${have + missing} councils` : "every council";
}

/** Which feed an /rss/... address names, and how to select its posts. */
function resolveChannel(path: string, SITE: string): Resolved | null {
  let m: RegExpExecArray | null;
  let where = "", arg: string | null = null, ch: { title: string; description: string; link: string } | null = null;
  if (path === "/rss/all.xml") {
    ch = { title: "Australian council news", description: "News from every Australian council the bot follows, relayed from each council's own news page.", link: SITE };
  } else if ((m = /^\/rss\/state\/([a-z]+)\.xml$/.exec(path)) && (STATES as readonly string[]).includes(m[1])) {
    where = "WHERE state = ?1"; arg = m[1];
    ch = { title: `${STATE_NAMES[m[1]]} council news`, description: `News from ${coverage(m[1])} in ${STATE_NAMES[m[1]]}, relayed from each council's own news page.`, link: `${SITE}/${m[1]}` };
  } else if ((m = /^\/rss\/council\/([^/]{1,120})\.xml$/.exec(path)) && Object.hasOwn(COUNCILS, safeDecode(m[1]))) {
    // Ids are slugs, but one contains "&", so links percent-encode the id.
    const c = COUNCILS[safeDecode(m[1])];
    where = "WHERE council_id = ?1"; arg = c.id;
    ch = { title: `${c.name} news`, description: `News from ${c.name}, relayed from its own news page.`, link: c.news_url };
  } else if ((m = /^\/rss\/([a-z0-9-]{1,15})\.xml$/.exec(path)) && FEED_BY_ID.has(m[1])) {
    const f = FEED_BY_ID.get(m[1])!;
    where = "WHERE council_id IN (SELECT value FROM json_each(?1))"; arg = JSON.stringify(f.council_ids);
    ch = { title: `${f.name} council news`, description: f.description, link: `${SITE}/area/${f.id}` };
  }
  return ch ? { ch, where, arg } : null;
}

/** How the area at this address can be followed on Bluesky. */
function blueskyFor(path: string, env: Env): BlueskyOption | undefined {
  const id = /^\/rss\/(?:(state|council)\/)?([^/]+)\.xml$/.exec(path);
  if (!id || path === "/rss/all.xml") return undefined;
  const key = safeDecode(id[2]);
  if (id[1] === "state") return { kind: "account", url: `https://bsky.app/profile/roundupnewsbot${key}.bsky.social`,
    pack: `https://bsky.app/starter-pack/${env.PUBLISHER_DID}/${STARTER_PACKS[key]}` };
  if (id[1] === "council") {
    return { kind: "regions", regions: (REGIONS_OF.get(key) ?? []).map((r) => ({ name: FEED_BY_ID.get(r)!.name, path: `/area/${r}` })) };
  }
  return { kind: "feed", url: `https://bsky.app/profile/${env.PUBLISHER_DID}/feed/${key}` };
}

/** What a state's page offers inside it. */
function partsOf(path: string): Parts | undefined {
  const st = /^\/rss\/state\/([a-z]+)\.xml$/.exec(path)?.[1];
  if (!st) return undefined;
  return {
    regions: FEEDS.filter((f) => f.state.toLowerCase() === st).map((f) => ({ name: f.name, path: `/area/${f.id}` })),
    councils: Object.values(COUNCILS).filter((c) => c.state === st).sort((a, b) => a.name.localeCompare(b.name))
      .map((c) => ({ name: c.name, path: `/council/${encodeURIComponent(c.id)}` })),
  };
}

async function rss(url: URL, env: Env, page = false): Promise<Response> {
  const SITE = `https://${env.PUBLIC_HOST}`;
  const path = url.pathname.replace(/\/+$/, "");
  const self = `https://${env.PUBLIC_HOST}${path}`;
  if (path === "/rss" ) return index(env);
  if (path === "/rss/feeds.opml") return opml(env);
  const r = resolveChannel(path, `https://${env.PUBLIC_HOST}`);
  if (!r) {
    return page ? new Response(renderNotFound(SITE), { status: 404, headers: PAGE_HEADERS })
      : new Response("not found", { status: 404 });
  }
  const { ch, where, arg } = r;

  const stmt = env.DB.prepare(
    `SELECT url, uri, council_id, council_name, state, title, excerpt, published_at, posted_at
       FROM posts ${where} ORDER BY posted_at DESC LIMIT ${page ? PAGE_ITEMS : arg === null ? RSS_ITEMS_ALL : RSS_ITEMS}`,
  );
  const { results } = await (arg === null ? stmt : stmt.bind(arg)).all<Post>();
  if (page) {
    return new Response(renderFeedPage({ ...ch, selfUrl: self, bluesky: blueskyFor(path, env), parts: partsOf(path) }, results.slice(0, 20), SITE), {
      headers: { ...PAGE_HEADERS, "cache-control": `public, max-age=${RSS_MAX_AGE}` },
    });
  }
  return new Response(renderRss({ ...ch, selfUrl: self }, results), {
    headers: { "content-type": "application/rss+xml; charset=utf-8", "cache-control": `public, max-age=${RSS_MAX_AGE}` },
  });
}

function opml(env: Env): Response {
  const base = `https://${env.PUBLIC_HOST}/rss`;
  const entries = [
    { title: "All of Australia", xmlUrl: `${base}/all.xml`, group: "Australia" },
    ...STATES.map((s) => ({ title: STATE_NAMES[s], xmlUrl: `${base}/state/${s}.xml`, group: "States and territories" })),
    ...FEEDS.map((f) => ({ title: f.name, xmlUrl: `${base}/${f.id}.xml`, group: `Regions: ${f.state}` })),
    ...Object.values(COUNCILS).sort((a, b) => a.state.localeCompare(b.state) || a.name.localeCompare(b.name))
      .map((c) => ({ title: c.name, xmlUrl: `${base}/council/${encodeURIComponent(c.id)}.xml`, group: `Councils: ${c.state.toUpperCase()}` })),
  ];
  return new Response(renderOpml("Australian council news", entries), {
    headers: { "content-type": "text/x-opml; charset=utf-8", "cache-control": `public, max-age=${RSS_MAX_AGE}` },
  });
}

function index(env: Env): Response {
  const SITE = `https://${env.PUBLIC_HOST}`;
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  const chip = (href: string, text: string, cls = "") => `<li><a${cls ? ` class="${cls}"` : ""} href="${href}">${esc(text)}</a></li>`;
  const byState = (st: string) => FEEDS.filter((f) => f.state.toLowerCase() === st);
  const councils = (st: string) => Object.values(COUNCILS).filter((c) => c.state === st).sort((a, b) => a.name.localeCompare(b.name));
  const sections = STATES.map((st) => `
<section class="st"><h2>${esc(STATE_NAMES[st])}</h2>
  <ul class="chips">${chip(`/${st}`, `All of ${STATE_NAMES[st]}`, "all")}${byState(st).map((f) => chip(`/area/${f.id}`, f.name)).join("")}</ul>
  <details><summary>${st === "act" ? "Each source" : "Each council"} (${councils(st).length})</summary><ul class="cl">${councils(st).map((c) => `<li><a href="/council/${encodeURIComponent(c.id)}">${esc(c.name)}</a></li>`).join("")}</ul></details>
</section>`).join("");
  const html = `<!doctype html><html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Every feed · Council News Wire</title>
<meta name="description" content="RSS feeds for Australia's councils, regions and states.">
<link rel="icon" href="/rss/icon-192.png" type="image/png">
<script>${THEME_JS}</script><style>${PAGE_CSS}</style></head><body>${pageHeader(SITE)}<main>
<h1>Every region, council and state</h1>
<p class="lead">News from 536 of Australia's 538 councils and the ACT Government, relayed from each council's own news page. Every item links to the original story.</p>
<section class="box"><h2>How it works</h2>
<p>Open any area below to read its latest stories and follow it by email, on Bluesky, in Teams or Slack, or in a feed reader. Not sure which region is yours? <a href="${SITE}">Search for your council</a>.</p>
<p>For feed readers: <a href="/rss/all.xml">all of Australia</a> in one feed, or <a href="/rss/feeds.opml">every feed</a> as an OPML file to import.</p></section>
${sections}
<section class="box" id="missing"><h2>Is your council missing or quiet?</h2>
<p>We check every council's news page once a day. If a council's page here has no recent story, either it hasn't published one or its website isn't letting our check through. Its page says when our latest story is from.</p>
<p>Two councils have no page here:</p><ul class="ways">${NOT_COVERED.map((c) => `<li><b>${esc(c.name)}:</b> ${esc(c.why)} <a href="${esc(c.site)}">Its website</a>.</li>`).join("")}</ul></section>
<footer><a href="${SITE}">Back to the news site</a></footer>
</main></body></html>`;
  return new Response(html, { headers: { ...PAGE_HEADERS, "cache-control": `public, max-age=${RSS_MAX_AGE}` } });
}

async function cached(url: URL, ctx: ExecutionContext, page: boolean, make: () => Promise<Response> | Response, maxAge = RSS_MAX_AGE): Promise<Response> {
  const cache = (caches as any).default as Cache;
  // Only the parameters that change the answer go into the key (see cacheKey):
  // the readable page and the RSS share a URL, so the page gets its own key.
  const key = new Request(cacheKey(url, page), { method: "GET" });
  const hit = await cache.match(key);
  if (hit) {
    // The cache hands answers back with the zone's browser cache time (four
    // hours) in place of ours, which would keep a returning visitor on old
    // stories and slow down readers that honour the header. Put ours back.
    const res = new Response(hit.body, hit);
    res.headers.set("cache-control", `public, max-age=${maxAge}`);
    return res;
  }
  const res = await make();
  if (res.ok) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// ---- Usage counts ----------------------------------------------------------
// One Analytics Engine data point per feed or RSS request, written after the
// response so it never slows or breaks one. Recorded before the cache, so cached
// answers are counted too. Fields (query with the Analytics Engine SQL API):
//   index1  kind (prefixed "test-" for our own checks and "bot-" for crawlers and indexers, see below): feed (Bluesky), rss (reader), page (browser view of a feed),
//           follow (a way to follow opened or used on an area page),
//           visit (a page told us it was opened: sent by the page's script, so it leaves out programs that only fetch)
//   blob1   which feed: a feed id, or an /rss/... path; "unknown" for anything else
//   blob2   client class (classifyClient): bsky-appview, reader:feedly, bot, ...
//   blob3   viewer id: for Bluesky, a keyed hash of the signed-in account + UTC
//           day; for everything else, a keyed hash of address + user agent +
//           UTC day. It counts distinct people per day but cannot follow anyone
//           across days. Empty when there is nothing to hash.
//   blob4   "1" for the first page of a feed (an open), "0" for a scroll; for follow, the step (FOLLOW_STEPS);
//           for visit, where the visitor came from (classifySource)
//   blob5   visit only: the organisation's part of the other site's name (storedHost), when it is
//           a government site or one we have no word for
//   blob6   visit only: the ?via= tag on a link we shared
//   blob7   visit only: a keyed hash of address + UTC day, to count addresses behind visitors
//   double1 subscriber count the reader reports, e.g. Feedly's "12 subscribers"

/** Whether this address may still send counts this minute. Past the limit the
 *  count is dropped and the page is told nothing: it makes flooding the counts
 *  slow from any one address, no more than that. Fails open. */
async function underLimit(req: Request, env: Env): Promise<boolean> {
  if (!env.COUNT_LIMIT) return true;
  try {
    return (await env.COUNT_LIMIT.limit({ key: req.headers.get("cf-connecting-ip") || "none" })).success;
  } catch {
    return true;
  }
}

async function recordUsage(req: Request, url: URL, env: Env, kind: "feed" | "rss" | "page" | "follow" | "visit", step = "", host = "", via = ""): Promise<void> {
  if (!env.USAGE) return;
  try {
    const ua = req.headers.get("user-agent");
    const { client, subscribers } = classifyClient(ua);
    const key = env.INGEST_TOKEN ? `usage:${env.INGEST_TOKEN}` : "";
    let target = "unknown", viewer = "", first = "1", addr = "";
    // Every viewer hash includes the UTC day, so a person can be counted
    // within a day but never followed from one day to the next.
    const day = new Date().toISOString().slice(0, 10);
    if (kind === "feed") {
      target = feedIdFromUri(url.searchParams.get("feed") || "", env.PUBLISHER_DID) ?? "unknown";
      if (!FEED_BY_ID.has(target)) target = "unknown";
      const did = viewerDid(req.headers.get("authorization"));
      if (did && key) viewer = await hashId(key, `did|${day}|${did}`);
      first = url.searchParams.get("cursor") ? "0" : "1";
    } else {
      const path = canonicalFeedPath(url.pathname.replace(/\/+$/, "") || (kind === "visit" ? "/" : "/rss"));
      if (path === "/rss" || path === "/rss/feeds.opml" || resolveChannel(path, `https://${env.PUBLIC_HOST}`)) target = path;
      else if (kind === "visit" && path === "/") target = "/";
      const ip = req.headers.get("cf-connecting-ip") || "";
      if (ip && key) viewer = await hashId(key, `rss|${day}|${ip}|${ua || ""}`);
      // The address alone, for visits: many "visitors" behind one address in
      // a day is how one machine posing as a crowd shows up.
      if (ip && key && kind === "visit") addr = await hashId(key, `addr|${day}|${ip}`);
    }
    // Analytics Engine thins the rows of a busy index. Our own checks, and
    // crawlers and indexers (which come in bursts and were seen thinning the
    // feed index), each get an index of their own so they cannot cost a real
    // reader's row. A program posing as a browser still shares the real index.
    const index = client === "test" ? `test-${kind}` : client === "bot" || client === "indexer" ? `bot-${kind}` : kind;
    env.USAGE.writeDataPoint({ indexes: [index], blobs: [target, client, viewer, step || first, host, via, addr], doubles: [subscribers] });
  } catch (e: any) {
    console.error("usage", e?.stack || e);
  }
}

// ---- Home-screen support for feed pages -----------------------------------

function manifest(url: URL, env: Env): Response {
  const path = url.pathname.replace(/\/+$/, "");
  const r = resolveChannel(path, `https://${env.PUBLIC_HOST}`);
  if (!r) return new Response("not found", { status: 404 });
  return new Response(renderManifest({ ...r.ch, selfUrl: `https://${env.PUBLIC_HOST}${path}` }), {
    headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=86400" },
  });
}

const PNG: Record<string, string> = {
  "/rss/icon-180.png": ICON_180_PNG, "/rss/icon-192.png": ICON_192_PNG, "/rss/icon-512.png": ICON_512_PNG,
};

function iconResponse(path: string): Response | null {
  const headers = { "cache-control": "public, max-age=604800" };
  const b64 = PNG[path];
  if (!b64) return null;
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Response(bytes, { headers: { ...headers, "content-type": "image/png" } });
}

// ---- Weekly state digest ----------------------------------------------------

const DIGEST_MAX_AGE = 3600; // a finished week does not change
const DIGEST_VIA = "li"; // the tag on the digest's links, so arrivals from it can be counted

// /rss/digest/<edition>.xml: one item per finished week.
// /rss/digest/<edition>/<first day>.svg: that week as a picture.
// The editions are the six states and "territories" (see EDITIONS).
async function digest(path: string, env: Env): Promise<Response> {
  const SITE = `https://${env.PUBLIC_HOST}`;
  const m = /^\/rss\/digest\/([a-z]+)(?:\.xml|\/(\d{4}-\d{2}-\d{2})\.svg)$/.exec(path);
  const ed = m ? editionOf(m[1]) : undefined;
  if (!m || !ed) return new Response("not found", { status: 404 });
  const now = Date.now(), thisWeek = weekStart(now, ed.day);
  const first = thisWeek - DIGEST_WEEKS * 7 * 86400_000;
  const wanted = m[2] ? weekFromKey(m[2], ed.day) : null;
  if (m[2] && (wanted === null || wanted < first || wanted >= thisWeek)) return new Response("not found", { status: 404 });
  const councils = Object.values(COUNCILS);
  // A day either side of the weeks wanted: stored times can carry an offset,
  // and buildDigests makes the exact cut.
  const { results } = await env.DB.prepare(
    `SELECT council_id, posted_at FROM posts
     WHERE council_id IN (SELECT value FROM json_each(?1)) AND posted_at >= ?2 AND posted_at < ?3`,
  ).bind(JSON.stringify(digestCouncilIds(ed, FEEDS, councils)), new Date(first - 86400_000).toISOString(), new Date(thisWeek + 86400_000).toISOString())
    .all<{ council_id: string; posted_at: string }>();
  const digests = buildDigests(ed, results, FEEDS, councils, now);
  const headers = { "cache-control": `public, max-age=${DIGEST_MAX_AGE}`, "x-content-type-options": "nosniff" };
  if (m[2]) {
    const d = digests.find((x) => x.start === wanted)!;
    return new Response(renderDigestTile(d, SITE, ICON_512_PNG), { headers: { ...headers, "content-type": "image/svg+xml; charset=utf-8",
      "content-security-policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'" } });
  }
  return new Response(renderDigestRss(ed, digests, SITE, DIGEST_VIA), { headers: { ...headers, "content-type": "application/rss+xml; charset=utf-8" } });
}

// ---- Mailbox (read by the bot) ---------------------------------------------

const INBOX_KEEP_DAYS = 30;
const INBOX_MAX_PER_DAY = 300; // anyone can write to the address; past this, mail is refused until tomorrow
const INBOX_PAGE = 10;

// GET /edge/inbox?after=<id>&domain=<sender domain>: stored messages, oldest
// first, ten at a time. `domain` also matches its subdomains.
async function inbox(req: Request, url: URL, env: Env): Promise<Response> {
  if (req.method !== "GET") return new Response("method not allowed", { status: 405, headers: { allow: "GET" } });
  // Its own token, which can read the mailbox and nothing else: the bot's
  // scrape jobs hold it, and they must not hold the one that can write stories.
  if (!env.MAILBOX_TOKEN) return new Response("forbidden", { status: 403 });
  if (!sameToken(req.headers.get("authorization") || "", `Bearer ${env.MAILBOX_TOKEN}`)) return new Response("forbidden", { status: 403 });
  const after = Math.max(0, Math.floor(Number(url.searchParams.get("after")) || 0));
  const domain = cleanDomain(url.searchParams.get("domain"));
  if (url.searchParams.has("domain") && !domain) return json({ error: "bad domain" }, 400);
  await env.DB.batch(INBOX_SCHEMA.map((sql) => env.DB.prepare(sql)));
  const stmt = domain
    ? env.DB.prepare(
        `SELECT id, received_at, mail_from, from_domain, rcpt_to, subject, size, truncated, raw_b64 FROM inbox
         WHERE id > ?1 AND (from_domain = ?2 OR from_domain LIKE ?3) ORDER BY id LIMIT ${INBOX_PAGE}`,
      ).bind(after, domain, `%.${domain}`)
    : env.DB.prepare(
        `SELECT id, received_at, mail_from, from_domain, rcpt_to, subject, size, truncated, raw_b64 FROM inbox
         WHERE id > ?1 ORDER BY id LIMIT ${INBOX_PAGE}`,
      ).bind(after);
  const { results } = await stmt.all();
  return json({ messages: results, more: results.length === INBOX_PAGE }, 200, { "cache-control": "no-store" });
}

// ---- Ingest (from the bot) ------------------------------------------------

function sameToken(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function ingest(req: Request, env: Env): Promise<Response> {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  // Refuse outright if no token is configured, rather than relying on how an
  // empty "Bearer " compares.
  if (!env.INGEST_TOKEN) return new Response("forbidden", { status: 403 });
  const auth = req.headers.get("authorization") || "";
  if (!sameToken(auth, `Bearer ${env.INGEST_TOKEN}`)) return new Response("forbidden", { status: 403 });
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }
  const raw: any[] = Array.isArray(body?.posts) ? body.posts : [];
  if (raw.length > 500) return json({ error: "at most 500 posts per request" }, 413);
  const posts = raw.map(cleanPost).filter((p): p is Post => p !== null);

  const stmts = SCHEMA.map((sql) => env.DB.prepare(sql));
  stmts.push(...posts.map((p) => env.DB.prepare(
    `INSERT INTO posts (url, uri, council_id, council_name, state, title, excerpt, published_at, posted_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT(url) DO UPDATE SET
       uri = COALESCE(excluded.uri, posts.uri), council_id = excluded.council_id,
       council_name = excluded.council_name, state = excluded.state, title = excluded.title,
       excerpt = excluded.excerpt, published_at = excluded.published_at, posted_at = excluded.posted_at`,
  ).bind(p.url, p.uri, p.council_id, p.council_name, p.state, p.title, p.excerpt, p.published_at, p.posted_at)));
  let pruned = 0;
  if (typeof body?.prune_before === "string" && /^\d{4}-\d{2}-\d{2}T/.test(body.prune_before)) {
    // Old stories go, except each council's latest KEEP_PER_COUNCIL, so a council
    // that publishes rarely still has a non-empty RSS feed.
    stmts.push(env.DB.prepare(
      // At most PRUNE_MAX_ROWS a day: D1's free plan allows 100,000 row writes a
      // day, and each deleted row also counts once per index (4 writes per row).
      `DELETE FROM posts WHERE rowid IN (
         SELECT rowid FROM posts WHERE posted_at < ?1 AND rowid NOT IN (
           SELECT rowid FROM (SELECT rowid, ROW_NUMBER() OVER (PARTITION BY council_id ORDER BY posted_at DESC) AS rn FROM posts)
           WHERE rn <= ${KEEP_PER_COUNCIL})
         ORDER BY posted_at LIMIT ${PRUNE_MAX_ROWS})`,
    ).bind(body.prune_before));
  }
  {
    const out = await env.DB.batch(stmts);
    if (body?.prune_before) pruned = out[out.length - 1]?.meta?.changes ?? 0;
  }
  return json({ accepted: posts.length, rejected: raw.length - posts.length, pruned });
}

async function health(env: Env): Promise<Response> {
  // Polled by the off-host watchdog, so it must stay cheap: the newest row comes
  // straight off the posted_at index and MAX(rowid) is O(1). A COUNT(*) would read
  // every row on every poll. `posts` is the highest row id, an upper bound on rows.
  const row = await env.DB.prepare(
    "SELECT (SELECT posted_at FROM posts ORDER BY posted_at DESC LIMIT 1) AS newest, (SELECT MAX(rowid) FROM posts) AS posts",
  ).first<{ posts: number | null; newest: string | null }>();
  return json({ posts: row?.posts ?? 0, newest: row?.newest ?? null, feeds: FEEDS.length, councils: Object.keys(COUNCILS).length },
    200, { "cache-control": "no-store" });
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return ""; }
}
