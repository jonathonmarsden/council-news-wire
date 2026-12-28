// Run with: npm test (node --test, no Workers runtime needed)
import { test } from "node:test";
import assert from "node:assert/strict";
import data from "../src/data.json" with { type: "json" };
import {
  cleanPost, decodeCursor, didDocument, encodeCursor, feedIdFromUri, itemDate, renderOpml, renderRss, xmlEscape,
  type Post, wantsFeedPage, renderFeedPage, renderManifest, bskyWebUrl, shortName,
  classifyClient, viewerDid, hashId, cacheKey, legacyRedirect, buildAreas,
  pagePath, feedPath, quietNote, emailUrl, renderNotFound, NOT_COVERED, parseFollow, FOLLOW_STEPS, parseVisit, classifySource, storedHost, countable, viaTag, STATES, canonicalFeedPath,
  readCapped, toBase64, fromDomain, cleanDomain,
  weekStart, weekKey, weekFromKey, weekLabel, digestCouncilIds, buildDigests, renderDigestRss, renderDigestTile, type Feed, EDITIONS, editionOf,
} from "../src/lib.ts";

const DID = "did:plc:publisher";
const post = (o: Partial<Post> = {}): Post => ({
  url: "https://council.example/news/a", uri: "at://did:plc:bot/app.bsky.feed.post/1",
  council_id: "c1", council_name: "Example Council", state: "vic", title: "Title", excerpt: "Excerpt",
  published_at: "2026-11-05T00:00:00Z", posted_at: "2026-11-05T02:00:00Z", ...o,
});

test("did document points at the hostname", () => {
  const d = didDocument("lgnews.example");
  assert.equal(d.id, "did:web:lgnews.example");
  assert.equal(d.service[0].serviceEndpoint, "https://lgnews.example");
});

test("feed ids come only from this publisher's feed records", () => {
  assert.equal(feedIdFromUri(`at://${DID}/app.bsky.feed.generator/vic-m9`, DID), "vic-m9");
  assert.equal(feedIdFromUri(`at://did:plc:other/app.bsky.feed.generator/vic-m9`, DID), null);
  assert.equal(feedIdFromUri(`at://${DID}/app.bsky.feed.post/vic-m9`, DID), null);
  assert.equal(feedIdFromUri(`at://${DID}/app.bsky.feed.generator/far-too-long-a-feed-id`, DID), null);
});

test("cursors round-trip and reject junk", () => {
  const uri = "at://did:plc:aiyxlymlkghpdpswqggi735t/app.bsky.feed.post/3n23dsppmko2g";
  const c = encodeCursor("2026-11-05T02:00:00Z", uri);
  assert.deepEqual(decodeCursor(c), { postedAt: "2026-11-05T02:00:00Z", uri });
  // Invalid dates and made-up URIs are refused rather than queried.
  assert.equal(decodeCursor(`2026-01-01Tzz::${uri}`), null);
  assert.equal(decodeCursor("2026-11-05T02:00:00Z::at://x/app.bsky.feed.post/1"), null);
  assert.equal(decodeCursor("nonsense"), null);
  assert.equal(decodeCursor("2026-11-05T02:00:00Z::https://not-an-at-uri"), null);
  assert.equal(decodeCursor(null), null);
});

test("xml escaping covers specials and strips control characters", () => {
  assert.equal(xmlEscape(`a & b <c> "d" 'e'\u0007`), "a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;");
});

test("item date uses the council's date when plausible, else the relay time", () => {
  const now = new Date("2026-11-06T00:00:00Z");
  assert.equal(itemDate(post(), now).toISOString(), "2026-11-05T00:00:00.000Z");
  // future-dated (e.g. a closing date read as the publish date)
  assert.equal(itemDate(post({ published_at: "2026-11-12T00:00:00Z" }), now).toISOString(), "2026-11-05T02:00:00.000Z");
  // far older than when it was relayed
  assert.equal(itemDate(post({ published_at: "2025-01-01T00:00:00Z" }), now).toISOString(), "2026-11-05T02:00:00.000Z");
  assert.equal(itemDate(post({ published_at: null }), now).toISOString(), "2026-11-05T02:00:00.000Z");
});

test("rss is well formed enough: one item per post, escaped, linked to the council", () => {
  const xml = renderRss({ title: "T & U", description: "D", link: "https://site", selfUrl: "https://site/rss/x.xml" },
    [post({ title: "Roads <closed>" }), post({ url: "https://council.example/news/b", excerpt: null })],
    new Date("2026-11-06T00:00:00Z"));
  assert.equal((xml.match(/<item>/g) || []).length, 2);
  assert.ok(xml.includes("<title>T &amp; U</title>"));
  assert.ok(xml.includes("<title>Roads &lt;closed&gt;</title>"));
  assert.ok(xml.includes('<guid isPermaLink="true">https://council.example/news/a</guid>'));
  assert.ok(xml.includes("<dc:creator>Example Council</dc:creator>"));
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
});

test("opml groups outlines", () => {
  const x = renderOpml("All", [{ title: "A", xmlUrl: "https://s/a.xml", group: "G1" }, { title: "B", xmlUrl: "https://s/b.xml", group: "G1" }]);
  assert.equal((x.match(/type="rss"/g) || []).length, 2);
  assert.equal((x.match(/<outline text="G1"/g) || []).length, 1);
});

test("ingest accepts a well-formed post and refuses bad ones", () => {
  const ok = cleanPost({ ...post(), state: "VIC" });
  assert.equal(ok?.state, "vic");
  assert.equal(cleanPost({ ...post(), url: "javascript:alert(1)" }), null);
  assert.equal(cleanPost({ ...post(), state: "xx" }), null);
  assert.equal(cleanPost({ ...post(), posted_at: "yesterday" }), null);
  assert.equal(cleanPost({ ...post(), uri: "not-at" })?.uri, null);
  assert.equal(cleanPost(null), null);
});

test("feed page only for browser navigations", () => {
  const h = (o: Record<string, string>) => ({ get: (k: string) => o[k] ?? null });
  assert.equal(wantsFeedPage(h({ "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" }), null), true);
  assert.equal(wantsFeedPage(h({ accept: "text/html,application/xhtml+xml" }), null), false); // reader faking a browser Accept
  assert.equal(wantsFeedPage(h({ "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" }), null), false);
  assert.equal(wantsFeedPage(h({}), "html"), true);
  assert.equal(wantsFeedPage(h({ "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" }), "rss"), false);
});

test("feed page escapes content and links readers to the feed", () => {
  const html = renderFeedPage({ title: "A & B news", description: "d", link: "https://x", selfUrl: "https://h/rss/a.xml" },
    [{ url: "https://c/1?a=1&b=2", uri: null, council_id: "c", council_name: "C <Council>", state: "vic", title: "<b>hi</b>",
       excerpt: null, published_at: null, posted_at: "2026-11-01T00:00:00Z" }], "https://site");
  assert.ok(html.includes("A &amp; B news") && html.includes("&lt;b&gt;hi&lt;/b&gt;") && html.includes("C &lt;Council&gt;"));
  assert.ok(html.includes("add_feed=https%3A%2F%2Fh%2Frss%2Fa.xml"));
  // Email routes for people who live in their inbox: Microsoft 365 at work, any mailbox at home.
  assert.ok(html.includes("make.powerautomate.com/templates/details/"));
  assert.ok(html.includes("feedrabbit.com/subscriptions/new?url=https%3A%2F%2Fh%2Frss%2Fa.xml"));
  assert.ok(!html.includes("<b>hi</b>"));
});

test("feed page shows each story as a card with its council and links", () => {
  const html = renderFeedPage({ title: "Greater Sydney council news", description: "d", link: "https://x", selfUrl: "https://h/rss/nsw-sydney.xml" },
    [post({ state: "nsw", url: "https://www.council.example/news/a", uri: "at://did:plc:bot/app.bsky.feed.post/3abc" })], "https://site");
  assert.ok(html.includes('class="card"'));
  assert.ok(html.includes('data-at="2026-11-05T02:00:00Z"'));
  assert.ok(html.includes("Read on council.example"));
  assert.ok(html.includes("https://bsky.app/profile/did:plc:bot/post/3abc"));
  // Home-screen support: a manifest for this feed, an icon and a name that fits under it.
  assert.ok(html.includes('rel="manifest" href="https://h/rss/nsw-sydney.xml?view=manifest"'));
  assert.ok(html.includes('rel="apple-touch-icon" href="/rss/icon-180.png"'));
  assert.ok(html.includes('content="Greater Sydney"'));
});

test("posts never sent to Bluesky get no Bluesky link", () => {
  const html = renderFeedPage({ title: "t", description: "d", link: "https://x", selfUrl: "https://h/rss/a.xml" }, [post({ uri: null })], "https://site");
  assert.ok(!html.includes("View on Bluesky"));
  assert.equal(bskyWebUrl("at://did:plc:x/app.bsky.feed.like/1"), null);
  assert.equal(bskyWebUrl("javascript:alert(1)"), null);
});

test("manifest opens the feed page it was added from", () => {
  const m = JSON.parse(renderManifest({ title: "Hunter & Central Coast council news", description: "d", link: "https://x", selfUrl: "https://h/rss/nsw-hunter.xml" }));
  assert.equal(m.start_url, "/area/nsw-hunter");
  assert.equal(m.scope, "/area/nsw-hunter");
  assert.equal(m.short_name, "Hunter & Central Coast");
  assert.equal(m.display, "standalone");
  assert.ok(m.icons.some((i: any) => i.sizes === "512x512"));
  assert.equal(shortName("Wollongong City Council news"), "Wollongong City Council");
});

test("clients are classed coarsely, with reader subscriber counts", () => {
  assert.deepEqual(classifyClient("Feedly/1.0 (+http://www.feedly.com/fetcher.html; 12 subscribers)"), { client: "reader:feedly", subscribers: 12 });
  assert.deepEqual(classifyClient("Inoreader/1.0 (+http://www.inoreader.com/feed-fetcher; 1 subscribers; )"), { client: "reader:inoreader", subscribers: 1 });
  assert.equal(classifyClient("NetNewsWire (RSS Reader; https://netnewswire.com/)").client, "reader:netnewswire");
  assert.equal(classifyClient("BskyAppView").client, "bsky-appview");
  assert.equal(classifyClient("Protoverse/1.0 (+https://protoverse.app/about)").client, "indexer");
  assert.equal(classifyClient("Mozilla/5.0 (compatible; ElevenlabsCrawler/1.0; +https://elevenlabs.io/docs/bots)").client, "bot");
  assert.equal(classifyClient("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 (compatible; meta-webindexer/1.1)").client, "bot");
  assert.equal(classifyClient("facebookexternalhit/1.1").client, "bot");
  assert.equal(classifyClient("curl/8.7.1").client, "bot");
  assert.equal(classifyClient("Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/27.2 Mobile Safari/604.1").client, "browser");
  assert.equal(classifyClient("lgnews-livetest").client, "test");
  assert.equal(classifyClient("").client, "blank");
  assert.equal(classifyClient(null).client, "blank");
});

test("viewer DID comes from the service token's issuer, or nothing", () => {
  const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const jwt = (o: object) => `Bearer ${b64({ alg: "ES256K" })}.${b64(o)}.c2ln`;
  assert.equal(viewerDid(jwt({ iss: "did:plc:abc123", aud: "did:web:h" })), "did:plc:abc123");
  assert.equal(viewerDid(jwt({ iss: "did:plc:abc123#atproto" })), "did:plc:abc123");
  assert.equal(viewerDid(jwt({ iss: "https://evil" })), null);
  assert.equal(viewerDid(jwt({})), null);
  assert.equal(viewerDid("Bearer not-a-jwt"), null);
  assert.equal(viewerDid(null), null);
});

test("hash ids are stable per key and differ across keys", async () => {
  const a = await hashId("k1", "did:plc:abc");
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(a, await hashId("k1", "did:plc:abc"));
  assert.notEqual(a, await hashId("k2", "did:plc:abc"));
  assert.notEqual(a, await hashId("k1", "did:plc:abd"));
});

test("cache keys ignore made-up parameters, so they cannot force database reads", () => {
  const u = (s: string) => new URL(`https://h.example${s}`);
  const base = cacheKey(u("/rss/vic-m9.xml"), false);
  assert.equal(cacheKey(u("/rss/vic-m9.xml?x=1"), false), base);
  assert.equal(cacheKey(u("/rss/vic-m9.xml?x=2&y=3"), false), base);
  assert.equal(cacheKey(u("/rss/vic-m9.xml/"), false), base);
  assert.notEqual(cacheKey(u("/rss/vic-m9.xml"), true), base); // readable page kept apart
  assert.equal(cacheKey(u("/rss/vic-m9.xml?view=html"), true), cacheKey(u("/rss/vic-m9.xml"), true));
  const sk = "/xrpc/app.bsky.feed.getFeedSkeleton?feed=at://did:plc:p/app.bsky.feed.generator/vic-m9";
  assert.equal(cacheKey(u(sk + "&junk=1"), false), cacheKey(u(sk), false));
  assert.equal(cacheKey(u(sk + "&limit=500"), false), cacheKey(u(sk + "&limit=100"), false)); // clamped
  assert.equal(cacheKey(u(sk + "&limit=0"), false), cacheKey(u(sk), false)); // default 30
  assert.notEqual(cacheKey(u(sk + "&cursor=abc"), false), cacheKey(u(sk), false)); // pages differ
});

test("hostile story content cannot inject markup or scripts into feed pages or RSS", () => {
  assert.equal(cleanPost({ ...post({}), url: "javascript:alert(1)" }), null);
  assert.equal(cleanPost({ ...post({}), url: "data:text/html,<script>alert(1)</script>" }), null);
  assert.equal(cleanPost({ ...post({}), url: " https://x" }), null);
  const evil = post({
    title: `<script>alert(1)</script>"><img src=x onerror=alert(2)>`,
    excerpt: `</p><script>alert(3)</script>`,
    council_name: `<b onmouseover=alert(4)>Council</b>`,
    url: `https://council.example/a?q="><script>alert(5)</script>`,
    uri: `javascript:alert(6)`,
  });
  const html = renderFeedPage({ title: "t", description: "d", link: "https://x", selfUrl: "https://h/rss/a.xml" }, [evil], "https://site");
  const body = html.slice(0, html.lastIndexOf("<script>"));
  // Live tags or script links would be dangerous; the same words as escaped text are not.
  assert.ok(!/<script>alert|<img src=x|<b onmouseover|href="\s*javascript:/i.test(body), "feed page body contains live markup");
  assert.ok(body.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  const xml = renderRss({ title: "t", description: "d", link: "https://x", selfUrl: "https://h/rss/a.xml" }, [evil]);
  assert.ok(!/<script>|<img|<b onmouseover/i.test(xml), "RSS contains live markup");
});

test("legacyRedirect: nothing moves while the hosts are the same", () => {
  const u = new URL("https://lgnews.jonathonmarsden.com/rss/state/vic.xml");
  assert.equal(legacyRedirect(u, "GET", "lgnews.jonathonmarsden.com", "lgnews.jonathonmarsden.com"), null);
});

test("legacyRedirect: site and RSS move, path and query intact", () => {
  const F = "lgnews.jonathonmarsden.com", P = "councilnewswire.au";
  assert.equal(legacyRedirect(new URL(`https://${F}/rss/state/vic.xml?x=1`), "GET", F, P), `https://${P}/rss/state/vic.xml?x=1`);
  assert.equal(legacyRedirect(new URL(`https://${F}/`), "HEAD", F, P), `https://${P}/`);
  assert.equal(legacyRedirect(new URL(`https://${F}/vic`), "GET", F, P), `https://${P}/vic`);
});

test("legacyRedirect: the feed service, ingest, health and POSTs stay put", () => {
  const F = "lgnews.jonathonmarsden.com", P = "councilnewswire.au";
  for (const path of ["/.well-known/did.json", "/xrpc/app.bsky.feed.getFeedSkeleton", "/ingest", "/edge/health"]) {
    assert.equal(legacyRedirect(new URL(`https://${F}${path}`), "GET", F, P), null, path);
  }
  assert.equal(legacyRedirect(new URL(`https://${F}/rss`), "POST", F, P), null);
  assert.equal(legacyRedirect(new URL(`https://${P}/rss`), "GET", F, P), null); // already on the new host
});

test("every area page offers Bluesky the way that area supports it", () => {
  const ch = { title: "Melbourne's west council news", description: "d", link: "https://x", selfUrl: "https://h/rss/vic-melb-west.xml" };
  const feed = renderFeedPage({ ...ch, bluesky: { kind: "feed", url: "https://bsky.app/profile/did:plc:p/feed/vic-melb-west" } }, [], "https://site");
  assert.ok(feed.includes('href="https://bsky.app/profile/did:plc:p/feed/vic-melb-west"') && feed.includes("Tap the <b>pin</b>") && feed.includes("come back to this page"));
  const council = renderFeedPage({ ...ch, bluesky: { kind: "regions", regions: [{ name: "A & B", path: "/area/vic-m9" }] } }, [], "https://site");
  assert.ok(council.includes('href="/area/vic-m9">A &amp; B<') && !council.includes("pin</b>"));
  // A council page has its own Bluesky option, naming its region, and a state page says to follow.
  assert.ok(council.includes("<summary>On Bluesky") && council.includes('data-do="bluesky-region" href="/area/vic-m9"'));
  assert.ok(feed.includes("It takes two visits") && feed.includes("Open Melbourne&apos;s west on Bluesky"));
  assert.ok(!renderFeedPage({ ...ch, bluesky: { kind: "regions", regions: [] } }, [], "https://site").includes("<summary>On Bluesky"));
  assert.deepEqual(parseFollow("/rss/council/yarra.xml bluesky-region"), { feed: "/rss/council/yarra.xml", step: "bluesky-region" });
  assert.equal(classifyClient("Feedrabbit/1.0").client, "reader:feedrabbit");
  assert.equal(classifyClient("SomeNewReader/2.3 (+https://example.org)").client, "other:somenewreader");
  assert.equal(classifyClient("???").client, "other");
  assert.ok(!renderFeedPage(ch, [], "https://site").includes("<summary>On Bluesky"));
});

test("areas lead from a council to its regions, smallest region first", () => {
  const f = (id: string, council_ids: string[]) => ({ id, name: id, state: "VIC", kind: "region", description: "", council_ids });
  const a = buildAreas([f("big", ["x", "y", "z"]), f("small", ["x"])], [{ id: "x", name: "X", state: "vic" }, { id: "q", name: "Q", state: "nt" }]);
  assert.deepEqual(a.councils[0].regions, ["small", "big"]);
  assert.deepEqual(a.councils[1].regions, []);
  assert.deepEqual(a.regions[0], { id: "big", name: "big", state: "vic", councils: 3 });
});

test("in the real data every region is reachable from at least one council", () => {
  const a = buildAreas(data.feeds, Object.values(data.councils) as any);
  const reached = new Set(a.councils.flatMap((c) => c.regions));
  assert.deepEqual(a.regions.filter((r) => !reached.has(r.id)), []);
  assert.equal(a.regions.length, data.feeds.length);
  console.log("councils in no region:", a.councils.filter((c) => !c.regions.length).map((c) => c.id).join(", ") || "none");
});

test("email has the account created first, then the area added, and never carries ads", () => {
  assert.equal(emailUrl("https://h/rss/a.xml"), "https://feedrabbit.com/subscriptions/new?url=https%3A%2F%2Fh%2Frss%2Fa.xml");
  const html = renderFeedPage({ title: "Hunter council news", description: "d", link: "https://x", selfUrl: "https://h/rss/a.xml" }, [], "https://site");
  const account = html.indexOf("https://feedrabbit.com/signup"), add = html.indexOf(emailUrl("https://h/rss/a.xml"));
  assert.ok(account > 0 && add > account && html.includes(">Add Hunter<"));
  assert.ok(!/blogtrottr/i.test(html));
  // Feedrabbit delivers nothing until the link in its activation email is clicked.
  const activate = html.indexOf("click the link in it");
  assert.ok(activate > 0 && activate < add);
  // New people need the account first, so that is the button that stands out.
  assert.ok(html.includes('class="btn" data-do="email-account" href="https://feedrabbit.com/signup"'));
  assert.ok(html.includes("search for Hunter."));
});

test("every way to follow that leaves the site opens beside the page, so the area is never lost", () => {
  const html = renderFeedPage({ title: "t", description: "d", link: "https://x", selfUrl: "https://h/rss/a.xml", bluesky: { kind: "feed", url: "https://bsky.app/profile/p/feed/a" } }, [], "https://site");
  const follow = html.slice(html.indexOf('id="follow"'), html.indexOf("</section>"));
  const out = follow.match(/<a [^>]*href="https:[^>]*>/g) ?? [];
  assert.ok(out.length >= 6);
  for (const a of out) assert.ok(a.includes('target="_blank"'), a);
});

test("a quiet council's page says so, with the date and the council's own site", () => {
  const now = new Date("2026-12-18T00:00:00Z");
  assert.equal(quietNote("C", "https://c.example/feed/", [post({ published_at: null, posted_at: "2026-12-01T00:00:00Z" })], now), null);
  const note = quietNote("C & D", "https://c.example/feed/", [post({ published_at: null, posted_at: "2026-11-01T00:00:00Z" })], now)!;
  assert.ok(note.includes("C &amp; D is from 1 November 2026") && note.includes('href="https://c.example/"'));
  assert.ok(quietNote("C", "https://c.example/", [], now)!.includes("no stories from C yet"));
  // Regions mix councils, so only a single council's page explains itself.
  assert.ok(!renderFeedPage({ title: "t", description: "d", link: "https://x", selfUrl: "https://h/rss/a.xml" }, [], "https://site", now).includes('class="note"'));
});

test("councils without a page are explained, and are not in the data", () => {
  const names = new Set(Object.values(data.councils).map((c: any) => c.name));
  for (const c of NOT_COVERED) assert.ok(!names.has(c.name) && c.why && c.site.startsWith("https://"));
  assert.equal(buildAreas([], []).missing.length, NOT_COVERED.length);
  assert.ok(renderNotFound("https://site").includes('href="https://site/"'));
});

test("every feed has one page address, and it leads back to the same feed", () => {
  const feeds = ["/rss/state/nsw.xml", ...data.feeds.map((f) => `/rss/${f.id}.xml`),
    ...Object.keys(data.councils).map((id) => `/rss/council/${encodeURIComponent(id)}.xml`)];
  const pages = feeds.map(pagePath);
  assert.equal(new Set(pages).size, feeds.length);
  for (const [i, p] of pages.entries()) { assert.ok(!p.includes(".xml")); assert.equal(feedPath(p), feeds[i]); }
  assert.equal(pagePath("/rss/state/nsw.xml"), "/nsw");
  assert.equal(feedPath("/nsw/"), "/rss/state/nsw.xml");
  for (const p of ["/", "/nswx", "/area/", "/area/a/b", "/constructor"]) assert.equal(feedPath(p), null, p);
  assert.equal(pagePath("/rss/feeds.opml"), "/rss/feeds.opml");
});

test("a shared area page previews as that area, at its short address", () => {
  const html = renderFeedPage({ title: "Hunter council news", description: "d", link: "https://x", selfUrl: "https://h/rss/nsw-hunter.xml" }, [], "https://h");
  assert.ok(html.includes('property="og:title" content="Hunter council news"') && html.includes('property="og:url" content="https://h/area/nsw-hunter"'));
  assert.ok(html.includes("https%3A%2F%2Fh%2Farea%2Fnsw-hunter") && !html.includes("view=html"));
});

test("a state page leads to its regions and councils, and new people to its starter pack", () => {
  const html = renderFeedPage({ title: "Victoria council news", description: "d", link: "https://x", selfUrl: "https://h/rss/state/vic.xml",
    bluesky: { kind: "account", url: "https://bsky.app/profile/a", pack: "https://bsky.app/starter-pack/p/k" },
    parts: { regions: [{ name: "M9", path: "/area/vic-m9" }], councils: [{ name: "A & B", path: "/council/ab" }] } }, [], "https://h");
  assert.ok(html.includes('href="/area/vic-m9">M9<') && html.includes('href="/council/ab">A &amp; B<') && html.includes("https://bsky.app/starter-pack/p/k"));
});

test("Teams and Slack have their own option, with the address to copy before the steps", () => {
  const html = renderFeedPage({ title: "Hunter council news", description: "d", link: "https://x", selfUrl: "https://h/rss/a.xml" }, [], "https://site");
  const at = html.indexOf("<summary>In Teams or Slack</summary>"), next = html.indexOf("<summary>In Outlook or a feed reader (RSS)</summary>");
  assert.ok(at > 0 && next > at);
  const teams = html.slice(at, next);
  assert.ok(teams.indexOf('value="https://h/rss/a.xml"') < teams.indexOf("Workflows") && teams.includes("/feed subscribe"));
  assert.equal(new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1])).size, [...html.matchAll(/ id="/g)].length); // no id twice
});

test("follow counts: only known steps for a feed address, and every step on the page is known", () => {
  assert.deepEqual(parseFollow("/rss/council/a.xml teams-copy"), { feed: "/rss/council/a.xml", step: "teams-copy" });
  for (const bad of ["", "teams", "/rss/a.xml nope", "/rss/a.xml teams extra", "https://x/rss/a.xml teams", "/area/a teams", `/rss/${"a".repeat(200)}.xml teams`]) assert.equal(parseFollow(bad), null, bad);
  const html = renderFeedPage({ title: "t", description: "d", link: "https://x", selfUrl: "https://h/rss/a.xml", bluesky: { kind: "feed", url: "https://bsky.app/profile/p/feed/a" } }, [], "https://site");
  const council = renderFeedPage({ title: "t", description: "d", link: "https://x", selfUrl: "https://h/rss/council/a.xml", bluesky: { kind: "regions", regions: [{ name: "R", path: "/area/r" }] } }, [], "https://site");
  const used = new Set([...(html + council).matchAll(/data-(?:way|do)="([^"]+)"/g)].map((m) => m[1]));
  assert.deepEqual([...used].sort(), [...FOLLOW_STEPS].sort());
});

test("feed items carry the relay time, newest first and never equal", () => {
  const xml = renderRss({ title: "T", description: "D", link: "https://x", selfUrl: "https://x/rss/all.xml" }, [
    post({ url: "https://c.example/b", published_at: "2026-11-01T00:00:00Z", posted_at: "2026-11-05T03:00:00Z" }),
    post({ url: "https://c.example/a", published_at: "2026-11-04T00:00:00Z", posted_at: "2026-11-05T02:00:00Z" }),
  ], new Date("2026-11-06T00:00:00Z"));
  const dates = [...xml.matchAll(/<pubDate>(.*?)<\/pubDate>/g)].map((m) => Date.parse(m[1]));
  assert.deepEqual(dates, [Date.parse("2026-11-05T03:00:00Z"), Date.parse("2026-11-05T02:00:00Z")]);
  assert.ok(dates[0] > dates[1]);
});

test("a page's visit message is read strictly; a host or tag we can't read is dropped, not the visit", () => {
  assert.deepEqual(parseVisit("/council/brisbane www.linkedin.com -"), { page: "/council/brisbane", host: "www.linkedin.com", via: "" });
  assert.deepEqual(parseVisit("/ - newsletter-dec"), { page: "/", host: "", via: "newsletter-dec" });
  assert.deepEqual(parseVisit("/vic/ - -"), { page: "/vic", host: "", via: "" });
  assert.deepEqual(parseVisit("/vic www.linkedin.com. -"), { page: "/vic", host: "www.linkedin.com", via: "" });
  assert.deepEqual(parseVisit("/vic [2001:db8::1] <script>"), { page: "/vic", host: "", via: "" });
  assert.deepEqual(parseVisit("/vic my_host.example UPPER"), { page: "/vic", host: "", via: "" });
  assert.deepEqual(parseVisit("/council/%62risbane - -"), { page: "/council/brisbane", host: "", via: "" });
  for (const bad of ["", "/vic", "/vic - - -", "vic - -", "/vic  -", "/v ic - -", "/%zz - -", "/%3Cscript%3E - -", `/${"a".repeat(130)} - -`]) {
    assert.equal(parseVisit(bad), null, bad);
  }
});

test("every council, region and state page can report a visit", () => {
  const paths = [...Object.keys((data as any).councils).map((id) => `/council/${id}`), ...STATES.map((s) => `/${s}`)];
  assert.ok(paths.length > 500);
  for (const p of paths) {
    const v = parseVisit(`${p} - -`);
    assert.ok(v, p);
    assert.equal(v!.page, p);
    assert.ok(feedPath(v!.page), p);
  }
});

test("where a visit came from becomes one fixed word", () => {
  const own = ["councilnewswire.au", "lgnews.example.com"];
  const want: Record<string, string> = {
    "": "direct", "www.councilnewswire.au": "self", "lgnews.example.com": "self",
    "www.linkedin.com": "linkedin", "www.linkedin.com.": "linkedin", "lnkd.in": "linkedin", "com.linkedin.android": "linkedin",
    "go.bsky.app": "bluesky", "l.facebook.com": "meta", "com.facebook.katana": "meta",
    "www.google.com.au": "search", "google.com": "search", "duckduckgo.com": "search", "search.brave.com": "search",
    "com.google.android.googlequicksearchbox": "search",
    "mail.google.com": "email", "com.google.android.gm": "email", "outlook.office.com": "email",
    "docs.google.com": "other", "google.evil": "other", "evilgoogle.xyz": "other", "google.com.au.evil.co": "other",
    "linkedin.com.evil.example": "other", "notlinkedin.com": "other", "example.org": "other",
    "www.brisbane.qld.gov.au": "gov-au", "www.health.gov.au": "gov-au",
  };
  for (const [host, word] of Object.entries(want)) assert.equal(classifySource(host, own), word, host);
});

test("only an organisation's public name is kept from a referring site, and only when a word won't do", () => {
  assert.equal(storedHost("www.linkedin.com", "linkedin"), "");
  assert.equal(storedHost("intranet.smallshire.nsw.gov.au", "gov-au"), "smallshire.nsw.gov.au");
  assert.equal(storedHost("www.brisbane.qld.gov.au", "gov-au"), "brisbane.qld.gov.au");
  assert.equal(storedHost("staff.news.example.com.au", "other"), "example.com.au");
  assert.equal(storedHost("blog.example.org", "other"), "example.org");
  assert.equal(storedHost("com.example.reader.beta", "other"), "com.example.reader");
  for (const inside of ["intranet", "10.0.0.5", "192.168.1.20", "sharepoint.corp", "printer.local", "wiki.internal", "localhost"]) {
    assert.equal(storedHost(inside, "other"), "", inside);
  }
});

test("a count is read only from our own pages, small, and with its length stated", () => {
  const h = (o: Record<string, string>) => ({ get: (k: string) => o[k] ?? null });
  const ours = "https://councilnewswire.au";
  assert.equal(countable(h({ origin: ours, "content-length": "30", "sec-fetch-site": "same-origin" }), ours), true);
  assert.equal(countable(h({ origin: ours, "content-length": "30" }), ours), true);
  assert.equal(countable(h({ origin: ours }), ours), false);
  assert.equal(countable(h({ origin: ours, "content-length": "5000" }), ours), false);
  assert.equal(countable(h({ origin: "https://evil.example", "content-length": "30" }), ours), false);
  assert.equal(countable(h({ origin: ours, "content-length": "30", "sec-fetch-site": "cross-site" }), ours), false);
});

test("a shared link's tag survives the move from a feed address to its page", () => {
  assert.equal(viaTag("?via=li-launch"), "li-launch");
  assert.equal(viaTag("?x=1&via=dec&y=2"), "dec");
  assert.equal(viaTag("?via=Bad_Tag"), "");
  assert.equal(viaTag(""), "");
});

test("area pages report one visit, with only the referring host", () => {
  const html = renderFeedPage({ title: "Brisbane City Council news", link: "https://example.com", description: "d", selfUrl: "https://councilnewswire.au/rss/council/brisbane.xml" }, [], "https://councilnewswire.au");
  assert.equal(html.split('sendBeacon("/edge/visit"').length - 1, 1);
  assert.match(html, /new URL\(d\.referrer\)\.hostname/);
  assert.ok(!/d\.referrer(?!\)\.hostname)/.test(html), "the full referring address must never be read into the message");
  const script = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((js) => js.includes("/edge/visit"));
  assert.ok(script);
  assert.doesNotThrow(() => new Function(script!), "the page script must still parse");
});

test("a council feed has one address however it is spelled", () => {
  const one = "/rss/council/brisbane.xml";
  for (const p of [one, "/rss/council/%62risbane.xml", "/rss/council/%62%72isbane.xml"]) assert.equal(canonicalFeedPath(p), one, p);
  assert.equal(canonicalFeedPath("/rss/council/norwood-payneham-&-st-peters.xml"), canonicalFeedPath("/rss/council/norwood-payneham-%26-st-peters.xml"));
  assert.equal(canonicalFeedPath("/rss/state/nsw.xml"), "/rss/state/nsw.xml");
  assert.equal(canonicalFeedPath("/rss/council/%zz.xml"), "/rss/council/%zz.xml");
  const key = (p: string) => cacheKey(new URL(`https://h${p}`), false);
  assert.equal(key("/rss/council/%62risbane.xml"), key(one));
});

// ---- Mailbox ----------------------------------------------------------------

const streamOf = (...chunks: string[]) => new ReadableStream<Uint8Array>({
  start(c) { for (const s of chunks) c.enqueue(new TextEncoder().encode(s)); c.close(); },
});

test("readCapped keeps a short message whole", async () => {
  const r = await readCapped(streamOf("Subject: hi\r\n", "\r\nbody"), 100);
  assert.equal(new TextDecoder().decode(r.bytes), "Subject: hi\r\n\r\nbody");
  assert.equal(r.truncated, false);
});

test("readCapped cuts a long message at the limit and says so", async () => {
  const r = await readCapped(streamOf("abcdef", "ghijkl", "mnopqr"), 8);
  assert.equal(new TextDecoder().decode(r.bytes), "abcdefgh");
  assert.equal(r.truncated, true);
});

test("toBase64 round-trips bytes, including a large message", () => {
  const bytes = new Uint8Array(100_000).map((_, i) => i % 251);
  assert.deepEqual(Uint8Array.from(atob(toBase64(bytes)), (c) => c.charCodeAt(0)), bytes);
  assert.equal(toBase64(new TextEncoder().encode("hello")), "aGVsbG8=");
});

test("fromDomain reads the one address in a From header", () => {
  assert.equal(fromDomain('"Media Team" <Media@Council.NSW.gov.au>'), "council.nsw.gov.au");
  assert.equal(fromDomain("media@council.vic.gov.au"), "council.vic.gov.au");
  assert.equal(fromDomain("<a@one.example>, <b@two.example>"), "");
  assert.equal(fromDomain("not an address"), "");
  assert.equal(fromDomain(null), "");
});

test("cleanDomain accepts a plain domain only", () => {
  assert.equal(cleanDomain(" Council.NSW.gov.au "), "council.nsw.gov.au");
  assert.equal(cleanDomain("%.gov.au"), "");
  assert.equal(cleanDomain("gov"), "");
  assert.equal(cleanDomain(null), "");
});

// ---- The week in numbers -------------------------------------------------------

const utc = (s: string) => Date.parse(s);

test("a week begins on the edition's day, cut in UTC+10", () => {
  // Monday 14 Dec 2026 00:00 AEST is Sunday 13 Dec 14:00 UTC.
  const mon = utc("2026-12-13T14:00:00Z");
  assert.equal(weekStart(utc("2026-12-13T14:00:00Z")), mon);
  assert.equal(weekStart(utc("2026-12-13T13:59:59Z")), mon - 7 * 86400_000);
  assert.equal(weekStart(utc("2026-12-20T13:59:59Z")), mon);
  // Tuesday's edition: its week begins on a Tuesday.
  assert.equal(weekStart(utc("2026-12-16T02:00:00Z"), 1), mon + 86400_000);
  assert.equal(weekStart(utc("2026-12-14T02:00:00Z"), 1), mon - 6 * 86400_000);
  // Sunday's edition.
  assert.equal(weekStart(utc("2026-12-16T02:00:00Z"), 6), mon - 86400_000);
  assert.equal(weekKey(mon), "2026-12-14");
  assert.equal(weekFromKey("2026-12-14"), mon);
  assert.equal(weekFromKey("2026-12-15"), null); // a Tuesday, for a Monday edition
  assert.equal(weekFromKey("2026-12-15", 1), mon + 86400_000);
  assert.equal(weekFromKey("2026-13-40"), null);
  assert.equal(weekFromKey("../../x"), null);
});

test("weekLabel names the seven days", () => {
  assert.equal(weekLabel(utc("2026-12-13T14:00:00Z")), "14 to 20 December 2026");
  assert.equal(weekLabel(utc("2026-11-29T14:00:00Z")), "30 November to 6 December 2026");
  assert.equal(weekLabel(utc("2026-12-27T14:00:00Z")), "28 December 2026 to 3 January 2027");
});

test("there is one edition for each day of the week", () => {
  assert.deepEqual(EDITIONS.map((e) => e.day), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(EDITIONS.flatMap((e) => e.states).sort(), [...STATES].sort());
  assert.equal(editionOf("territories")!.states.join(), "act,nt");
  assert.equal(editionOf("act"), undefined);
});

const D_COUNCILS = [
  { id: "a", state: "nsw" }, { id: "b", state: "nsw" }, { id: "c", state: "nsw" }, { id: "x", state: "vic" },
  { id: "g", state: "act" }, { id: "n", state: "nt" },
];
const D_FEEDS: Feed[] = [
  { id: "nsw-one", name: "Region One", state: "NSW", kind: "region", description: "", council_ids: ["a", "b"] },
  { id: "nsw-border", name: "Border & Rivers", state: "NSW", kind: "region", description: "", council_ids: ["b", "x"] },
  { id: "vic-one", name: "Elsewhere", state: "VIC", kind: "region", description: "", council_ids: ["x"] },
  { id: "act-one", name: "Canberra", state: "ACT", kind: "region", description: "", council_ids: ["g"] },
  { id: "nt-one", name: "Top End", state: "NT", kind: "region", description: "", council_ids: ["n"] },
];
const NSW = editionOf("nsw")!, TERR = editionOf("territories")!;
const D_NOW = utc("2026-12-23T02:00:00Z"); // a Wednesday
const D_ROWS = [
  { council_id: "a", posted_at: "2026-12-14T01:00:00Z" },
  { council_id: "a", posted_at: "2026-12-20T13:59:00Z" }, // last minute of the Monday week
  { council_id: "b", posted_at: "2026-12-16T00:00:00+11:00" },
  { council_id: "x", posted_at: "2026-12-17T00:00:00Z" }, // over the border, in a NSW region
  { council_id: "a", posted_at: "2026-12-20T14:00:00Z" }, // the next week, not finished
  { council_id: "c", posted_at: "2026-12-08T00:00:00Z" }, // the week before
  { council_id: "g", posted_at: "2026-12-15T00:00:00Z" },
  { council_id: "n", posted_at: "2026-12-19T00:00:00Z" },
];

test("buildDigests counts finished weeks only, by edition and by region", () => {
  const ds = buildDigests(NSW, D_ROWS, D_FEEDS, D_COUNCILS, D_NOW);
  assert.equal(ds.length, 4);
  const d = ds[0];
  assert.equal(d.week, "2026-12-14");
  assert.equal(d.stories, 3); // the story from over the border is not this state's
  assert.equal(d.councils, 2);
  assert.equal(d.councilsCarried, 3);
  assert.deepEqual(d.regions, [
    { id: "nsw-one", name: "Region One", stories: 3, councils: 2 },
    { id: "nsw-border", name: "Border & Rivers", stories: 2, councils: 2 },
  ]);
  assert.equal(ds[1].week, "2026-12-07");
  assert.equal(ds[1].stories, 1);
  assert.deepEqual(digestCouncilIds(NSW, D_FEEDS, D_COUNCILS).sort(), ["a", "b", "c", "x"]);
});

test("the territories share one edition, whose week ends on a Sunday", () => {
  const d = buildDigests(TERR, D_ROWS, D_FEEDS, D_COUNCILS, D_NOW)[0];
  assert.equal(d.week, "2026-12-13"); // Sunday 13 to Saturday 19 December
  assert.equal(d.label, "13 to 19 December 2026");
  assert.equal(d.stories, 2);
  assert.deepEqual(d.regions.map((r) => [r.name, r.stories]), [["Canberra", 1], ["Top End", 1]]);
});

test("renderDigestRss gives one item per week with stories, linking to where a region is picked", () => {
  const xml = renderDigestRss(NSW, buildDigests(NSW, D_ROWS, D_FEEDS, D_COUNCILS, D_NOW), "https://example.org", "li");
  assert.equal((xml.match(/<item>/g) || []).length, 2); // two weeks had stories
  assert.match(xml, /<title>New South Wales: 3 council news stories, 14 to 20 December 2026<\/title>/);
  assert.match(xml, /<link>https:\/\/example\.org\/nsw\?via=li&amp;w=2026-12-14<\/link>/);
  assert.match(xml, /<guid isPermaLink="false">digest:nsw:2026-12-14<\/guid>/);
  assert.match(xml, /<pubDate>Sun, 20 Dec 2026 14:00:00 GMT<\/pubDate>/);
  assert.match(xml, /Region One: 3; Border &amp; Rivers: 2\./);
  assert.match(xml, /1 council news story, 7 to 13 December 2026/);
  assert.match(xml, /enclosure url="https:\/\/example\.org\/rss\/digest\/nsw\/2026-12-14\.svg"/);
  const terr = renderDigestRss(TERR, buildDigests(TERR, D_ROWS, D_FEEDS, D_COUNCILS, D_NOW), "https://example.org", "li");
  assert.match(terr, /<link>https:\/\/example\.org\/\?via=li&amp;w=2026-12-13<\/link>/);
  assert.match(terr, /from 2 of 2 sources/);
});

test("renderDigestTile lists every region, escaped, with the place to follow", () => {
  const svg = renderDigestTile(buildDigests(NSW, D_ROWS, D_FEEDS, D_COUNCILS, D_NOW)[0], "https://example.org");
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="1080" height="706"/); // two regions: a short picture
  const many: Feed[] = Array.from({ length: 23 }, (_, i) => ({ id: `r${i}`, name: `Region ${i}`, state: "NSW", kind: "region", description: "", council_ids: ["a"] }));
  assert.match(renderDigestTile(buildDigests(NSW, D_ROWS, many, D_COUNCILS, D_NOW)[0], "https://example.org"), /width="1080" height="1350"/);
  assert.match(svg, />New South Wales</);
  assert.match(svg, />3 stories</);
  assert.match(svg, />from 2 of 3 councils</);
  assert.match(svg, />Region One</);
  assert.match(svg, />Border &amp; Rivers</);
  assert.match(svg, />example\.org\/nsw</);
  assert.ok(!svg.includes("<script") && !svg.includes("<image"));
  assert.match(svg, /do not add up to the total/); // 3 + 2 is not 3
});

test("the tile carries the brand mark when given one, and keeps the name clear of it", () => {
  const d = buildDigests(TERR, D_ROWS, D_FEEDS, D_COUNCILS, D_NOW)[0];
  const plain = renderDigestTile(d, "https://example.org");
  const marked = renderDigestTile(d, "https://example.org", "iVBORw0KGgo=");
  assert.match(marked, /<image [^>]*href="data:image\/png;base64,iVBORw0KGgo="/);
  const size = (s: string) => Number(/font-size="(\d+)" font-weight="700" fill="#141414">ACT and Northern Territory</.exec(s)![1]);
  assert.ok(size(marked) < size(plain));
  assert.ok(!renderDigestTile(d, "https://example.org", '"/><script>').includes("<image")); // not base64: left out
  assert.match(plain, />example\.org</); // the territories point at the home page
  assert.ok(!plain.includes("do not add up")); // 1 + 1 is 2
});
