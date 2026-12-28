// Pure logic for the edge service: feed lookup, cursors, and RSS rendering.
// No Workers APIs here, so it runs under `node --test` as well.

export type Feed = {
  id: string;
  name: string;
  state: string;
  kind: string;
  description: string;
  council_ids: string[];
};

export type Post = {
  url: string;
  uri: string | null; // Bluesky post at-uri; null if never posted to Bluesky
  council_id: string;
  council_name: string;
  state: string;
  title: string;
  excerpt: string | null;
  published_at: string | null; // the council's own date, ISO
  posted_at: string; // when the bot relayed it, ISO
};

export const STATES = ["nsw", "vic", "qld", "wa", "sa", "tas", "nt", "act"] as const;
export const STATE_NAMES: Record<string, string> = {
  nsw: "New South Wales", vic: "Victoria", qld: "Queensland", wa: "Western Australia",
  sa: "South Australia", tas: "Tasmania", nt: "Northern Territory", act: "Australian Capital Territory",
};

// ---- Bluesky feed generator ------------------------------------------------

export function didDocument(hostname: string) {
  return {
    "@context": ["https://www.w3.org/ns/did/v1"],
    id: `did:web:${hostname}`,
    service: [{ id: "#bsky_fg", type: "BskyFeedGenerator", serviceEndpoint: `https://${hostname}` }],
  };
}

export function feedUri(publisherDid: string, feedId: string): string {
  return `at://${publisherDid}/app.bsky.feed.generator/${feedId}`;
}

/** The feed id from an at-uri, if it names a feed of this publisher. */
export function feedIdFromUri(uri: string, publisherDid: string): string | null {
  const m = /^at:\/\/([^/]+)\/app\.bsky\.feed\.generator\/([a-z0-9-]{1,15})$/.exec(uri || "");
  if (!m || m[1] !== publisherDid) return null;
  return m[2];
}

/** Cursor = "<posted_at>::<uri>", opaque to clients, stable under new posts. */
export function encodeCursor(postedAt: string, uri: string): string {
  return `${postedAt}::${uri}`;
}

export function decodeCursor(cursor: string | null): { postedAt: string; uri: string } | null {
  if (!cursor) return null;
  const i = cursor.indexOf("::");
  if (i <= 0) return null;
  const postedAt = cursor.slice(0, i);
  const uri = cursor.slice(i + 2);
  // A real cursor is a valid timestamp plus a post URI from one of the bots.
  // Anything else is refused, so made-up cursors can't each cost a database read.
  if (!/^\d{4}-\d{2}-\d{2}T/.test(postedAt) || Number.isNaN(Date.parse(postedAt))) return null;
  if (!/^at:\/\/did:plc:[a-z0-9]{24}\/app\.bsky\.feed\.post\/[a-z0-9]{13}$/.test(uri)) return null;
  return { postedAt, uri };
}

export function clampLimit(raw: string | null, dflt = 30, max = 100): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return dflt;
  return Math.min(Math.floor(n), max);
}

// ---- Addresses for people ---------------------------------------------------
// Every feed keeps its /rss/....xml address for feed readers. People get a
// short one for the same area: /vic, /area/vic-m9, /council/brisbane.

/** The page address for a feed path, or the path itself if it has none. */
export function pagePath(feedPath: string): string {
  let m: RegExpExecArray | null;
  if ((m = /^\/rss\/state\/([a-z]+)\.xml$/.exec(feedPath))) return `/${m[1]}`;
  if ((m = /^\/rss\/council\/([^/]+)\.xml$/.exec(feedPath))) return `/council/${m[1]}`;
  if ((m = /^\/rss\/([a-z0-9-]+)\.xml$/.exec(feedPath))) return `/area/${m[1]}`;
  return feedPath;
}

/** The feed path a page address stands for, or null if it isn't one. */
export function feedPath(path: string): string | null {
  const p = path.replace(/\/+$/, "");
  let m: RegExpExecArray | null;
  if ((STATES as readonly string[]).includes(p.slice(1))) return `/rss/state/${p.slice(1)}.xml`;
  if ((m = /^\/council\/([^/]+)$/.exec(p))) return `/rss/council/${m[1]}.xml`;
  if ((m = /^\/area\/([a-z0-9-]+)$/.exec(p))) return `/rss/${m[1]}.xml`;
  return null;
}

// Part of the cache key for pages. Raise it when a page's markup changes, so a
// deploy shows at once instead of when the last copies expire.
const PAGE_VERSION = "9";

/** One spelling for a council feed's address. A council id can be written
 *  with percent-codes in endless ways (/rss/council/%62risbane.xml); counted
 *  or cached as written, each would be a feed and a cache entry of its own. */
export function canonicalFeedPath(path: string): string {
  const m = /^\/rss\/council\/([^/]{1,360})\.xml$/.exec(path);
  if (!m) return path;
  try { return `/rss/council/${encodeURIComponent(decodeURIComponent(m[1]))}.xml`; } catch { return path; }
}

/** The edge cache key for a request: the path plus only the parameters that
 *  change the answer. Anything else in the query string is dropped, so adding
 *  made-up parameters cannot skip the cache and force a database read. */
export function cacheKey(url: URL, page: boolean): string {
  const path = canonicalFeedPath(url.pathname.replace(/\/+$/, "") || "/");
  const keep = new URLSearchParams();
  if (path === "/xrpc/app.bsky.feed.getFeedSkeleton") {
    const feed = url.searchParams.get("feed");
    const cursor = url.searchParams.get("cursor");
    if (feed) keep.set("feed", feed);
    if (cursor) keep.set("cursor", cursor);
    keep.set("limit", String(clampLimit(url.searchParams.get("limit"))));
  }
  if (page) keep.set("__page", PAGE_VERSION);
  const q = keep.toString();
  return `${url.origin}${path}${q ? `?${q}` : ""}`;
}

// ---- RSS -------------------------------------------------------------------

const XML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

export function xmlEscape(s: string): string {
  // Drop characters XML 1.0 does not allow, then escape the five specials.
  return String(s ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "")
    .replace(/[&<>"']/g, (c) => XML_ESCAPES[c]);
}

/** The date an item is shown under: the council's own date when it is
 *  plausible (not in the future, not long before it was relayed), otherwise
 *  the time the bot relayed it. */
export function itemDate(p: Post, now: Date = new Date()): Date {
  const posted = new Date(p.posted_at);
  if (p.published_at) {
    const pub = new Date(p.published_at);
    const ok = !isNaN(pub.getTime()) && pub.getTime() <= now.getTime()
      && posted.getTime() - pub.getTime() <= 30 * 86400e3;
    if (ok) return pub;
  }
  return posted;
}

export type Channel = { title: string; description: string; link: string; selfUrl: string };

/** Feed items are dated with the time we relayed them, not the council's own
 *  date. Readers that decide what is new by date (Microsoft's RSS connector,
 *  used by Teams and Power Automate, is one) skip any item dated earlier than
 *  the last one they saw, and most stories reach us hours or days after the
 *  date the council gave them. Relay times never repeat and only go forward. */
export function renderRss(ch: Channel, posts: Post[], now: Date = new Date()): string {
  const items = posts.map((p) => {
    const d = new Date(p.posted_at);
    return [
      "    <item>",
      `      <title>${xmlEscape(p.title)}</title>`,
      `      <link>${xmlEscape(p.url)}</link>`,
      `      <guid isPermaLink="true">${xmlEscape(p.url)}</guid>`,
      `      <pubDate>${d.toUTCString()}</pubDate>`,
      `      <dc:creator>${xmlEscape(p.council_name)}</dc:creator>`,
      `      <category>${xmlEscape(p.council_name)}</category>`,
      p.excerpt ? `      <description>${xmlEscape(p.excerpt)}</description>` : "",
      "    </item>",
    ].filter(Boolean).join("\n");
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">',
    "  <channel>",
    `    <title>${xmlEscape(ch.title)}</title>`,
    `    <link>${xmlEscape(ch.link)}</link>`,
    `    <description>${xmlEscape(ch.description)}</description>`,
    "    <language>en-au</language>",
    `    <lastBuildDate>${now.toUTCString()}</lastBuildDate>`,
    "    <ttl>30</ttl>",
    `    <atom:link href="${xmlEscape(ch.selfUrl)}" rel="self" type="application/rss+xml"/>`,
    ...items,
    "  </channel>",
    "</rss>",
    "",
  ].join("\n");
}

export type OpmlEntry = { title: string; xmlUrl: string; group: string };

export function renderOpml(title: string, entries: OpmlEntry[]): string {
  const groups = new Map<string, OpmlEntry[]>();
  for (const e of entries) groups.set(e.group, [...(groups.get(e.group) || []), e]);
  const body = [...groups].map(([g, es]) => [
    `    <outline text="${xmlEscape(g)}" title="${xmlEscape(g)}">`,
    ...es.map((e) => `      <outline type="rss" text="${xmlEscape(e.title)}" title="${xmlEscape(e.title)}" xmlUrl="${xmlEscape(e.xmlUrl)}"/>`),
    "    </outline>",
  ].join("\n"));
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<opml version="2.0">',
    `  <head><title>${xmlEscape(title)}</title></head>`, "  <body>", ...body, "  </body>", "</opml>", ""].join("\n");
}

// ---- Ingest validation -----------------------------------------------------

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** A post as sent by the bot, checked field by field. Returns null if unusable. */
export function cleanPost(x: any): Post | null {
  if (!x || typeof x !== "object") return null;
  const s = (v: any, max: number) => (typeof v === "string" ? v.slice(0, max) : null);
  const url = s(x.url, 2000), title = s(x.title, 500), council_id = s(x.council_id, 100);
  const council_name = s(x.council_name, 200), state = s(x.state, 10)?.toLowerCase() ?? null;
  const posted_at = s(x.posted_at, 40);
  if (!url || !/^https?:\/\//.test(url) || !title || !council_id || !council_name || !state || !posted_at) return null;
  if (!(STATES as readonly string[]).includes(state) || !ISO.test(posted_at)) return null;
  const uri = s(x.uri, 300);
  const published_at = s(x.published_at, 40);
  return {
    url, title, council_id, council_name, state, posted_at,
    uri: uri && uri.startsWith("at://") ? uri : null,
    excerpt: s(x.excerpt, 1000),
    published_at: published_at && ISO.test(published_at) ? published_at : null,
  };
}

// ---- Readable feed page (for people who open a feed in a browser) ----------

/** Shared look for the edge's HTML pages, matching councilnewswire.au. */
export const PAGE_CSS = `:root{--bg:#f7f4ef;--surface:#fff;--border:#e5ded3;--text:#141414;--text-2:#4a4a4a;--text-3:#6f6a62;--accent:#505B33;--on:#fff;--tint:#eef0e6;--wire:#F3541A;--h:Georgia,'Times New Roman',serif}
html[data-dark]{--bg:#0e0d0b;--surface:#1a1814;--border:#302c25;--text:#eeece8;--text-2:#a8a59f;--text-3:#8a867f;--accent:#CB9742;--on:#141414;--tint:#2a2614;--wire:#ff7a45}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 ui-sans-serif,-apple-system,'Segoe UI',system-ui,sans-serif}
a{color:var(--accent)}main{max-width:46rem;margin:0 auto;padding:.5rem 1rem 3rem}
a:focus-visible,button:focus-visible,summary:focus-visible,input:focus-visible{outline:3px solid var(--wire);outline-offset:2px}
.bar{background:var(--surface);border-bottom:2px solid var(--accent)}.bar div{max-width:46rem;margin:0 auto;padding:0 1rem;min-height:58px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.2rem .8rem}
.top{display:flex;align-items:center;gap:.4rem;font-weight:800;font-size:1.1rem;letter-spacing:-.01em;color:var(--accent);text-decoration:none;white-space:nowrap}.top img{width:24px;height:24px;border-radius:6px}.top span{color:var(--wire)}.bar .find{font-size:.85rem;white-space:nowrap}
h1{font-family:var(--h);font-size:1.7rem;line-height:1.2;margin:1rem 0 .3rem}.lead{color:var(--text-2);margin:0 0 1.25rem}
.box{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:1rem 1.1rem;margin-bottom:1.75rem}
.box h2{font-family:var(--h);font-size:1.05rem;margin:0 0 .35rem}.box p{margin:.2rem 0 .8rem;color:var(--text-2);font-size:.92rem}
.row{display:flex;gap:.5rem;flex-wrap:wrap}.row input{flex:1 1 16rem;min-width:0;font:inherit;font-size:.85rem;padding:.45rem .55rem;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text)}
.btn{display:inline-block;font:inherit;font-size:.88rem;font-weight:600;padding:.45rem .8rem;border-radius:6px;border:1px solid var(--accent);background:var(--accent);color:var(--on);text-decoration:none;cursor:pointer}
.btn.alt{background:transparent;color:var(--accent)}.apps{margin-top:.7rem}
.ways{padding-left:1.1rem;margin:.6rem 0 0;font-size:.92rem;color:var(--text-2)}.ways li{margin:.5rem 0}.ways b{color:var(--text)}
details{font-size:.92rem;color:var(--text-2)}summary{cursor:pointer;color:var(--text)}
[hidden]{display:none!important}
.follow{margin:0 0 .7rem}.follow h2{font-family:var(--h);font-size:1.05rem;margin:0 0 .5rem}
.way{background:var(--surface);border:1px solid var(--accent);border-radius:8px;margin-bottom:.45rem}
.way>summary{display:flex;align-items:center;justify-content:space-between;gap:1rem;min-height:46px;padding:.4rem .9rem;font-size:.95rem;font-weight:600;color:var(--accent);list-style:none;border-radius:7px}
.way>summary::-webkit-details-marker{display:none}.way>summary::after{content:"+";font-size:1.25rem;line-height:1}.way[open]>summary::after{content:"\\2212"}
.way.first>summary{background:var(--accent);color:var(--on)}.way>div{padding:.3rem .9rem 1rem}.way p{margin:.6rem 0}.way .btn{padding:.6rem 1rem}.way ol{margin:.6rem 0;padding-left:1.3rem}.way ol li{margin:.35rem 0}.way .steps>li{margin:.9rem 0}.steps .btn{margin-top:.45rem}
.note{background:var(--tint);border-left:3px solid var(--accent);border-radius:6px;padding:.75rem 1rem;margin:0 0 1.2rem;font-size:.92rem}.note p{margin:0}.note p+p{margin-top:.5rem}
.keep{font-size:.88rem;color:var(--text-2);margin:0 0 1.4rem}.keep .btn{margin-left:.3rem;padding:.2rem .6rem;font-size:.8rem}
.who{border-top:1px solid var(--border);margin-top:2rem;padding-top:1rem;font-size:.95rem;color:var(--text-2)}.who p{margin:0 0 .6rem}
.parts{margin-bottom:1rem}
.part{font-size:.92rem;color:var(--text-2);margin:0 0 1.2rem}.part.after{margin:1.4rem 0 0}.part .chips{margin-top:.4rem}
.latest{font-family:var(--h);font-size:1.15rem;margin:0 0 .6rem}.since{font-size:.85rem;color:var(--text-3);margin:-.3rem 0 .7rem}
.cards{list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:.85rem}
.card{background:var(--surface);border:1px solid var(--border);border-left:3px solid var(--accent);border-radius:6px;padding:.9rem 1.15rem .75rem;box-shadow:0 1px 4px rgba(0,0,0,.05)}
.ch{display:flex;flex-wrap:wrap;align-items:baseline;gap:.4em;font-size:.78rem;color:var(--text-3);line-height:1.3}
.cn{font-family:var(--h);font-weight:700;font-size:.9rem;color:var(--text)}
.new{display:none;margin-left:.2rem;font-size:.7rem;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--on);background:var(--accent);border-radius:999px;padding:.05rem .5rem}.is-new .new{display:inline-block}
.hl{display:block;margin-top:.5rem;font-family:var(--h);font-size:1.15rem;font-weight:700;line-height:1.3;color:var(--accent);text-decoration:none;text-wrap:balance}.hl:hover{text-decoration:underline}
.ex{margin:.45rem 0 0;font-family:var(--h);font-size:.95rem;line-height:1.55;color:var(--text-2)}
.cf{margin-top:.65rem;padding-top:.55rem;border-top:1px solid var(--border);display:flex;flex-wrap:wrap;gap:.4rem 1.2rem;font-size:.76rem}.cf a{color:var(--text-3);text-decoration:none}.cf a:hover{color:var(--accent)}
footer{margin-top:2rem;font-size:.85rem;color:var(--text-3)}

.st{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:1rem 1.1rem;margin-bottom:1rem}
.st h2{font-family:var(--h);font-size:1.15rem;margin:0 0 .6rem}
.chips{display:flex;flex-wrap:wrap;gap:.4rem;margin:0;padding:0;list-style:none}
.chips a{display:inline-block;font-size:.88rem;padding:.45rem .8rem;border-radius:999px;border:1px solid var(--border);color:var(--text);text-decoration:none;background:var(--bg)}
.chips a:hover{border-color:var(--accent);color:var(--accent)}.chips a.all{border-color:var(--accent);color:var(--accent);font-weight:600}
.st details{margin-top:.75rem}.cl{columns:2 14rem;font-size:.88rem;padding-left:1.1rem;margin:.5rem 0 0}.cl a{color:var(--text)}
`;

/** True when a person is opening the address in a browser tab. Browsers mark
 *  page navigations with Sec-Fetch-Dest: document; feed readers fetch from
 *  their own servers and never send it, so they keep getting RSS. ?view=html
 *  and ?view=rss force either. */
export function wantsFeedPage(headers: { get(name: string): string | null }, view: string | null): boolean {
  if (view === "html") return true;
  if (view === "rss") return false;
  return headers.get("sec-fetch-dest") === "document" && headers.get("sec-fetch-mode") === "navigate";
}

// Microsoft's Power Automate template that emails each new item of an RSS
// feed to the signed-in Microsoft 365 user.
const PA_RSS_EMAIL = "https://make.powerautomate.com/templates/details/abd158fa332542ea89f822a590a75a9c";

/** The bsky.app address of a post, from its at:// uri. */
export function bskyWebUrl(uri: string | null): string | null {
  const m = uri ? /^at:\/\/(did:[a-z]+:[A-Za-z0-9._:-]+)\/app\.bsky\.feed\.post\/([A-Za-z0-9]+)$/.exec(uri) : null;
  return m ? `https://bsky.app/profile/${m[1]}/post/${m[2]}` : null;
}

/** Name for a home-screen icon: "Greater Sydney council news" -> "Greater Sydney",
 *  "Wollongong City Council news" -> "Wollongong City Council". Case matters:
 *  group feeds say "council news", council names end in "Council". */
export function shortName(title: string): string {
  return title.replace(/ council news$/, "").replace(/ news$/, "").trim() || title;
}

/** Web app manifest, so a feed page can be added to a phone's home screen
 *  and open straight to that feed. */
export function renderManifest(ch: Channel): string {
  const path = pagePath(new URL(ch.selfUrl).pathname);
  return JSON.stringify({
    id: path,
    name: ch.title,
    short_name: shortName(ch.title),
    description: ch.description,
    start_url: path,
    scope: path,
    display: "standalone",
    background_color: "#f7f4ef",
    theme_color: "#505B33",
    icons: [
      { src: "/rss/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/rss/icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/rss/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  });
}

/** The choice of light or dark made on the website, or else the device's, set
 *  before the page paints. Both share one origin, so they share the setting. */
export const THEME_JS = `(function(){var v=null;try{v=localStorage.getItem("lgnb_dark")}catch(e){}
if(v==="1"||(v===null&&window.matchMedia&&matchMedia("(prefers-color-scheme: dark)").matches))document.documentElement.setAttribute("data-dark","")})()`;

/** The site's wordmark and a way back to the search, on every edge page. */
export function pageHeader(site: string): string {
  return `<header class="bar"><div><a class="top" href="${xmlEscape(site)}/"><img src="/rss/icon-192.png" alt="" width="24" height="24">Council News <span>Wire</span></a><a class="find" href="${xmlEscape(site)}/">Find another area</a></div></header>`;
}

/** Shown when a person opens an address that isn't a feed. */
export function renderNotFound(site: string): string {
  return `<!doctype html><html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Page not found · Council News Wire</title><meta name="robots" content="noindex"><script>${THEME_JS}</script><style>${PAGE_CSS}</style></head><body>${pageHeader(site)}<main>
<h1>We don't have that page</h1><p class="lead">The address may be mistyped, or the area may have been renamed.</p>
<p><a class="btn" href="${xmlEscape(site)}/">Search for your council or region</a></p><p><a href="/rss/">See every region, council and state</a></p>
</main></body></html>`;
}

/** Councils with no page here, and why. Shown in the search and the index, so
 *  someone looking for theirs gets an answer instead of "no match". */
export const NOT_COVERED = [
  { name: "Pormpuraaw Aboriginal Shire Council", state: "qld", site: "https://www.pormpuraaw.qld.gov.au/", why: "Its website has short undated notices rather than news stories, so there is nothing we can link to." },
  { name: "Yarrabah Aboriginal Shire Council", state: "qld", site: "https://www.yarrabah.qld.gov.au/", why: "It posts its news as pictures with no text, so there is no headline we can carry." },
];

export const QUIET_DAYS = 30;

/** An explanation for a council page whose newest story is old, or null. */
export function quietNote(name: string, newsUrl: string, posts: Post[], now: Date = new Date()): string | null {
  const newest = posts.reduce((t, p) => Math.max(t, itemDate(p, now).getTime()), 0);
  if (newest && now.getTime() - newest <= QUIET_DAYS * 86400e3) return null;
  const when = newest ? new Date(newest).toLocaleDateString("en-AU", { day: "numeric", month: "long", year: "numeric", timeZone: "Australia/Sydney" }) : "";
  let home = newsUrl; // some news addresses are feeds, which are no use to a person
  try { home = new URL(newsUrl).origin + "/"; } catch { /* keep as is */ }
  return `<div class="note"><p><b>${when ? `Our latest story from ${xmlEscape(name)} is from ${when}.` : `We have no stories from ${xmlEscape(name)} yet.`}</b> We check for news every day. Either the council hasn't published any since, or its website isn't letting our check through. You can <a href="${xmlEscape(home)}">look on its own website</a>.</p><p>You can still follow it: anything new will reach you when it appears here.</p></div>`;
}

// In-page script: relative times, "New since your last visit" (remembered only
// in this browser), the areas opened here so the home page can offer them again (also
// only in this browser), sharing, and an Install button where the browser offers one. Every storage call is guarded:
// private windows and blocked storage just skip the extras.
const FEED_PAGE_JS = `(function(){
var d=document,k="lgn-seen:"+d.body.getAttribute("data-feed"),last=null,top="";
try{last=localStorage.getItem(k)}catch(e){}
var cards=d.querySelectorAll(".card"),n=0;
cards.forEach(function(c){var a=c.getAttribute("data-at");if(a>top)top=a;
  if(last&&a>last){c.classList.add("is-new");n++}
  var t=c.querySelector("time"),s=(Date.now()-Date.parse(t.getAttribute("datetime")))/1000;
  if(s>=0&&s<604800){t.title=t.textContent;t.textContent=s<3600?Math.max(1,Math.round(s/60))+" min ago":s<86400?Math.round(s/3600)+" h ago":Math.round(s/86400)+" d ago"}});
if(last){var w=d.getElementById("since");if(w){w.textContent=n?n+(n==1?" new story":" new stories")+" since your last visit":"Nothing new since your last visit";w.hidden=false}}
try{if(top)localStorage.setItem(k,top)}catch(e){}
var ev,ib=d.getElementById("install");
addEventListener("beforeinstallprompt",function(e){e.preventDefault();ev=e;ib.hidden=false});
ib.onclick=function(){if(ev){ev.prompt();ev=null;ib.hidden=true}};
try{var A=JSON.parse(localStorage.getItem("cnw-areas")||"[]"),me={p:location.pathname,n:d.body.getAttribute("data-name")};
A=[me].concat(A.filter(function(x){return x&&x.p!==me.p&&x.n!==me.n})).slice(0,4);localStorage.setItem("cnw-areas",JSON.stringify(A))}catch(e){}
if(navigator.share)d.querySelectorAll(".send").forEach(function(s){s.addEventListener("click",function(e){e.preventDefault();navigator.share({title:d.title,url:d.querySelector("link[rel=canonical]").href}).catch(function(){})})});
var told={};function tell(w){if(told[w])return;told[w]=1;try{navigator.sendBeacon("/edge/follow",d.body.getAttribute("data-feed")+" "+w)}catch(e){}}
try{var rh="";try{rh=new URL(d.referrer).hostname}catch(e){}var vq=/[?&]via=([a-z0-9-]{1,20})(&|$)/.exec(location.search);navigator.sendBeacon("/edge/visit",location.pathname+" "+(rh||"-")+" "+(vq?vq[1]:"-"))}catch(e){}
d.querySelectorAll("[data-way]").forEach(function(w){w.addEventListener("toggle",function(){if(w.open)tell(w.getAttribute("data-way"))})});
d.querySelectorAll("[data-do]").forEach(function(x){x.addEventListener("click",function(){tell(x.getAttribute("data-do"))})});
d.querySelectorAll(".copy").forEach(function(c){c.onclick=function(){var b=this,i=b.parentNode.querySelector("input");(navigator.clipboard?navigator.clipboard.writeText(i.value):Promise.reject()).then(function(){b.textContent="Copied"},function(){i.select();d.execCommand("copy");b.textContent="Copied"})}});
})()`;

/** How an area can be followed on Bluesky. Regions have a custom feed, states
 *  have an account, and a single council has neither: it is pointed at the
 *  regions that include it. */
export type BlueskyOption =
  | { kind: "feed"; url: string }
  | { kind: "account"; url: string; pack: string } // pack: the state's starter pack
  | { kind: "regions"; regions: { name: string; path: string }[] };

function renderBlueskyOption(name: string, b?: BlueskyOption): string {
  if (!b) return "";
  const n = xmlEscape(name);
  const open = (body: string) => `<details class="way" name="follow" data-way="bluesky"><summary>On Bluesky</summary><div>${body}</div></details>`;
  if (b.kind === "regions") {
    // A single council has no feed of its own on Bluesky, only its regions do.
    if (!b.regions.length) return "";
    return open(`
    <p>Bluesky has no feed for one council on its own. Stories from ${n} are in ${b.regions.length === 1 ? "this region's feed" : "these regions' feeds"}, with its neighbours:</p>
    <ul class="chips">${b.regions.map((r) => `<li><a data-do="bluesky-region" href="${xmlEscape(r.path)}">${xmlEscape(r.name)}</a></li>`).join("")}</ul>
    <p>Choose one, then open "On Bluesky" on its page.</p>`);
  }
  const button = `<a class="btn" data-do="bluesky-open" href="${xmlEscape(b.url)}" target="_blank" rel="noopener">Open ${n} on Bluesky</a>`;
  if (b.kind === "account") {
    return open(`
    <p>Stories from every council in ${n} appear in your Bluesky app, among the posts from accounts you follow.</p>
    <ol class="steps"><li>${button}</li><li>Tap <b>Follow</b>.</li></ol>
    <p><b>New to Bluesky?</b> Join through the <a href="${xmlEscape(b.pack)}" target="_blank" rel="noopener">${n} starter pack</a>. It follows this account and the LG News Roundup podcast for you, and pins some region feeds.</p>`);
  }
  return open(`
    <p>Stories from ${n} appear as their own feed in your Bluesky app.</p>
    <ol class="steps"><li>${button}</li><li>Tap the <b>pin</b> at the top. ${n} then sits beside your Following feed.</li></ol>
    <p><b>New to Bluesky?</b> It takes two visits. <a href="https://bsky.app/" target="_blank" rel="noopener">Create a free account</a> first, then come back to this page and press the button: Bluesky won't remember the feed while you sign up.</p>`);
}

/** Email by Feedrabbit, with the area filled in. Only works for someone with
 *  an account: Feedrabbit drops the area while a new person signs up, so the
 *  page has them create the account first. */
export const emailUrl = (feed: string) => `https://feedrabbit.com/subscriptions/new?url=${encodeURIComponent(feed)}`;

/** The regions and councils inside a state, offered on that state's page. */
export type Parts = { regions: { name: string; path: string }[]; councils: { name: string; path: string }[] };

function renderParts(name: string, parts?: Parts): string {
  if (!parts) return "";
  const chips = parts.regions.map((r) => `<li><a href="${xmlEscape(r.path)}">${xmlEscape(r.name)}</a></li>`).join("");
  const list = parts.councils.map((c) => `<li><a href="${xmlEscape(c.path)}">${xmlEscape(c.name)}</a></li>`).join("");
  return `<details class="way parts"><summary>Choose your region or council</summary><div>
    <p><b>Regions in ${xmlEscape(name)}</b></p><ul class="chips">${chips}</ul>
    <p><b>Councils</b></p><ul class="cl">${list}</ul></div></details>`;
}

/** The feed's address with a button that copies it. */
const copyRow = (feed: string, what: FollowStep): string =>
  `<div class="row"><input value="${xmlEscape(feed)}" readonly aria-label="Feed address" onclick="this.select()"><button class="btn copy" data-do="${what}" type="button">Copy address</button></div>`;

/** The ways to follow and the steps in them that are counted: which are opened
 *  and where people stop. Anything else sent to /edge/follow is ignored. */
export const FOLLOW_STEPS = ["email", "email-account", "email-add", "bluesky", "bluesky-open", "bluesky-region", "teams", "teams-copy", "teams-send",
  "reader", "reader-copy", "send"] as const;
export type FollowStep = (typeof FOLLOW_STEPS)[number];

/** Read a count sent by an area page: "<feed address> <step>". */
export function parseFollow(body: string): { feed: string; step: FollowStep } | null {
  const m = /^(\/rss\/[^\s]{1,120}\.xml) ([a-z-]{1,20})$/.exec(body);
  return m && (FOLLOW_STEPS as readonly string[]).includes(m[2]) ? { feed: m[1], step: m[2] as FollowStep } : null;
}

export function renderFeedPage(ch: Channel & { bluesky?: BlueskyOption; parts?: Parts }, posts: Post[], site: string, now: Date = new Date()): string {
  const enc = encodeURIComponent(ch.selfUrl);
  const fmt = (d: Date) => d.toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: "Australia/Sydney" });
  const host = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return "council site"; } };
  const cards = posts.map((p) => {
    const d = itemDate(p, now);
    const bsky = bskyWebUrl(p.uri);
    const ex = p.excerpt ? (p.excerpt.length > 260 ? p.excerpt.slice(0, 257).trimEnd() + "…" : p.excerpt) : "";
    return `
      <li class="card" data-at="${xmlEscape(p.posted_at)}">
        <div class="ch"><span class="cn">${xmlEscape(p.council_name)}</span><span class="dot">·</span><time datetime="${d.toISOString()}">${fmt(d)}</time><span class="new">New</span></div>
        <a class="hl" href="${xmlEscape(p.url)}">${xmlEscape(p.title)}</a>
        ${ex ? `<p class="ex">${xmlEscape(ex)}</p>` : ""}
        <div class="cf"><a href="${xmlEscape(p.url)}">Read on ${xmlEscape(host(p.url))}</a>${bsky ? `<a href="${bsky}">View on Bluesky</a>` : ""}</div>
      </li>`;
  }).join("");
  const name = shortName(ch.title);
  const bluesky = renderBlueskyOption(name, ch.bluesky);
  const regions = ch.bluesky?.kind === "regions" ? ch.bluesky.regions : [];
  const isCouncil = ch.bluesky?.kind === "regions";
  const quiet = isCouncil ? quietNote(name, ch.link, posts, now) : null;
  const self = new URL(ch.selfUrl);
  const pageUrl = self.origin + pagePath(self.pathname);
  const mail = `mailto:?subject=${encodeURIComponent(ch.title)}&body=${encodeURIComponent(`Latest stories, and how to follow them: ${pageUrl}`)}`;
  const manifest = `${ch.selfUrl}?view=manifest`;
  return `<!doctype html><html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${xmlEscape(ch.title)} · Council News Wire</title>
<meta name="description" content="${xmlEscape(ch.description)}">
<link rel="canonical" href="${xmlEscape(pageUrl)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="Council News Wire">
<meta property="og:title" content="${xmlEscape(ch.title)}"><meta property="og:description" content="${xmlEscape(ch.description)}">
<meta property="og:url" content="${xmlEscape(pageUrl)}"><meta property="og:image" content="${xmlEscape(site)}/brand/og.jpg">
<meta name="twitter:card" content="summary_large_image">
<link rel="alternate" type="application/rss+xml" title="${xmlEscape(ch.title)}" href="${xmlEscape(ch.selfUrl)}">
<link rel="manifest" href="${xmlEscape(manifest)}">
<link rel="icon" href="/rss/icon-192.png" type="image/png">
<link rel="apple-touch-icon" href="/rss/icon-180.png">
<meta name="apple-mobile-web-app-title" content="${xmlEscape(shortName(ch.title))}">
<meta name="theme-color" content="#505B33">
<script>${THEME_JS}</script>
<style>${PAGE_CSS}</style></head><body data-name="${xmlEscape(name)}" data-feed="${xmlEscape(self.pathname)}">${pageHeader(site)}<main>
<h1>${xmlEscape(ch.title)}</h1>
<p class="lead">${xmlEscape(ch.description)}</p>
${renderParts(name, ch.parts)}
<section class="follow" id="follow" aria-labelledby="fh"><h2 id="fh">Follow ${xmlEscape(name)}</h2>
  <details class="way first" name="follow" data-way="email"><summary>By email</summary><div>
    <p>Feedrabbit, a separate service made in Brisbane, emails you the new stories. It's free and has no ads.</p>
    <ol class="steps"><li><b>New to Feedrabbit?</b> Create an account first. It only asks for your email address. <b>Then open the email Feedrabbit sends you and click the link in it</b>: nothing arrives until you do. Then come back to this page for step 2. If you lose it, go to councilnewswire.au and search for ${xmlEscape(name)}.<br>
      <a class="btn" data-do="email-account" href="https://feedrabbit.com/signup" target="_blank" rel="noopener">Create a free account</a></li>
      <li><b>Got an account?</b> Add this area, then press <b>Subscribe</b> on the page that opens. That's it.<br>
      <a class="btn alt" data-do="email-add" href="${xmlEscape(emailUrl(ch.selfUrl))}" target="_blank" rel="noopener">Add ${xmlEscape(name)}</a></li></ol>
    <p>For one email a day, set Schedule to Digest after you subscribe, and press Save. The free plan covers 10 areas and up to 20 emails a day.</p>
  </div></details>
  ${bluesky}
  <details class="way" name="follow" data-way="teams"><summary>In Teams or Slack</summary><div>
    <p>One person sets this up, and everyone in the channel sees the new stories. It's easiest on a computer: <a class="send" data-do="teams-send" href="${xmlEscape(mail)}">send this page to yourself</a> if you're on your phone.</p>
    <p><b>First, copy this address.</b></p>
    ${copyRow(ch.selfUrl, "teams-copy")}
    <p><b>Microsoft Teams</b></p>
    <ol><li>Go to the channel, open its <b>•••</b> menu and choose <b>Workflows</b>.</li>
      <li>Search for <b>RSS</b> and pick the workflow that posts to a channel.</li>
      <li>Paste the address, choose your team and channel, and save.</li></ol>
    <p>No Workflows, or nothing for RSS? Your IT team may have turned it off. Send them this page.</p>
    <p><b>Slack</b></p>
    <ol><li>In the channel, type <code>/feed subscribe</code> and a space, then paste the address and send.</li>
      <li>If Slack doesn't know <code>/feed</code>, ask whoever runs your Slack to add its RSS app.</li></ol>
  </div></details>
  <details class="way" name="follow" data-way="reader"><summary>In Outlook or a feed reader (RSS)</summary><div>
    <p>Copy this address, then paste it where you read.</p>
    ${copyRow(ch.selfUrl, "reader-copy")}
    <ul class="ways">
    <li><b>A feed reader</b> (Feedly, NetNewsWire, Reeder, Thunderbird and others): add a new feed and paste the address. Or <a href="https://www.inoreader.com/?add_feed=${enc}" target="_blank" rel="noopener">add it to Inoreader</a>.</li>
    <li><b>Outlook (classic, Windows):</b> right-click RSS Subscriptions, choose Add a New RSS Feed, and paste the address. The new Outlook does not read feeds; use email above instead.</li>
    <li><b>Work email (Microsoft 365):</b> open Microsoft's <a href="${PA_RSS_EMAIL}" target="_blank" rel="noopener">RSS feed to send e-mail</a> template, sign in with your work account and paste the address. Some organisations need IT to allow Power Automate first.</li>
    <li><b>Media monitoring tools:</b> most accept an RSS address as a source.</li>
  </ul></div></details>
</section>
<p class="keep">Not now? <a class="send" data-do="send" href="${xmlEscape(mail)}">Send this page to yourself</a> or a colleague, or bookmark it. <button class="btn alt" id="install" type="button" hidden>Install</button></p>
${quiet ?? ""}
<h2 class="latest">Latest stories</h2>
<p class="since" id="since" hidden></p>
<ol class="cards">${cards || "<li>No stories yet.</li>"}</ol>
${regions.length ? `<div class="part after">Want neighbouring councils too? Choose a region:<ul class="chips">${regions.map((r) => `<li><a href="${xmlEscape(r.path)}">${xmlEscape(r.name)}</a></li>`).join("")}</ul></div>` : ""}
<aside class="who"><p>Hello, I'm Jonathon. I was a councillor for eight years and could rarely see what other councils were doing, so I built this. The stories are each council's own, and I don't choose them: <a href="https://github.com/jonathonmarsden/council-news-wire/blob/master/docs/WHAT_IS_NOT_CARRIED.md" target="_blank" rel="noopener">the rules are published</a>.</p>
<p>I run it as a public service, to help people take part in the life of their city or shire.</p>
<p>Something wrong or missing? <a href="mailto:hello@councilnewswire.au">hello@councilnewswire.au</a> comes to me.</p></aside>
<footer><p>${posts.length ? "These are the latest stories. " : ""}<a href="#follow">Follow ${xmlEscape(name)}</a> to get new ones.</p>
<a href="${xmlEscape(site)}/">Find another area</a> · <a href="/rss/">Every region, council and state</a></footer>
</main>
<script>${FEED_PAGE_JS}</script>
</body></html>
`;
}

// ---- Visits ----------------------------------------------------------------
// A page tells us once that it was opened, from its own script, with the site
// the visitor came from. Two things follow. Programs that fetch pages without
// running them (most crawlers, whatever they call themselves) are not counted
// as visitors. And we can see which places send people: only the other site's
// host name is sent, never the address of the page they were on.

/** Where a visit came from, as a short fixed word. Takes a host name, or the
 *  reversed app name Android sends when a link is opened from inside an app
 *  (com.linkedin.android). */
export function classifySource(host: string, ownHosts: readonly string[]): string {
  const h = host.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  if (!h) return "direct";
  if (ownHosts.some((o) => h === o.replace(/^www\./, ""))) return "self";
  if (/(^|\.)linkedin\.com$|^lnkd\.in$|^com\.linkedin\./.test(h)) return "linkedin";
  if (/(^|\.)bsky\.(app|social)$|^xyz\.blueskyweb\./.test(h)) return "bluesky";
  if (/(^|\.)(facebook|instagram|threads)\.(com|net)$|(^|\.)fb\.(com|me)$|^com\.(facebook|instagram)\./.test(h)) return "meta";
  if (/^(mail\.google\.com|mail\.yahoo\.com|outlook\.(live|office|office365)\.com|com\.google\.android\.gm|com\.microsoft\.office\.outlook)$/.test(h)) return "email";
  // Only the search pages themselves: docs.google.com or a look-alike is not a search.
  if (/^(search\.)?(google|bing|duckduckgo|yahoo|ecosia|startpage|brave)\.(com|org|com\.[a-z]{2}|co\.[a-z]{2}|[a-z]{2})$|^com\.google\.android\.googlequicksearchbox$/.test(h)) return "search";
  if (/\.gov\.au$/.test(h)) return "gov-au";
  return "other";
}

/** The part of a referring site's name that is kept, or "" for none. Kept
 *  only where a word doesn't say enough (a government site, or one we have no
 *  word for), and never a name that only means something inside one
 *  organisation: no bare machine names, addresses or intranet names, and only
 *  the organisation's own part of a longer name (intranet.shire.nsw.gov.au
 *  becomes shire.nsw.gov.au). */
export function storedHost(host: string, source: string): string {
  if (source !== "other" && source !== "gov-au") return "";
  const h = host.toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) || /^[0-9.]+$/.test(h)) return "";
  if (/\.(local|localdomain|internal|intranet|lan|corp|home|localhost|test|invalid)$/.test(h)) return "";
  const parts = h.split(".");
  // An app's reversed name (com.example.reader): the app, not a site.
  if (/^(com|org|net|io|app|au|xyz)$/.test(parts[0])) return parts.slice(0, 3).join(".");
  if (/\.gov\.au$/.test(h)) return parts.slice(-4).join(".");
  const twoPart = parts.length > 2 && parts[parts.length - 1].length === 2 && /^(com|net|org|gov|edu|co|ac|asn|id)$/.test(parts[parts.length - 2]);
  return parts.slice(twoPart ? -3 : -2).join(".");
}

/** Read what a page sends to /edge/visit: "<its path> <host it was reached from, or -> <via tag, or ->".
 *  The via tag is the ?via= on a link we shared ourselves, for places that hide
 *  where a visitor came from (apps mostly do). A host or tag we can't read is
 *  dropped; the visit still counts. */
export function parseVisit(body: string): { page: string; host: string; via: string } | null {
  const m = /^(\/[A-Za-z0-9/_%&.~-]{0,120}) (\S{1,120}) (\S{1,40})$/.exec(body);
  if (!m) return null;
  let page = m[1];
  try { page = decodeURIComponent(page); } catch { return null; }
  if (!/^\/[A-Za-z0-9/_&.~-]*$/.test(page)) return null;
  const host = m[2] !== "-" && /^[a-z0-9.-]{1,80}$/.test(m[2]) ? m[2].replace(/\.$/, "") : "";
  const via = m[3] !== "-" && /^[a-z0-9-]{1,20}$/.test(m[3]) ? m[3] : "";
  return { page: page.replace(/\/+$/, "") || "/", host, via };
}

/** The ?via= tag on an address, if it is one we would store. */
export function viaTag(search: string): string {
  const m = /[?&]via=([a-z0-9-]{1,20})(&|$)/.exec(search);
  return m ? m[1] : "";
}

/** Whether a count sent by one of our pages should be read: only from our own
 *  origin, only small, and only with a stated length (so nothing is read that
 *  wasn't measured first). A browser also says where the request came from;
 *  when it does, it must be us. None of this stops a program that sets the
 *  same headers by hand: it keeps other sites and accidents out. */
export function countable(headers: { get(name: string): string | null }, origin: string): boolean {
  const len = Number(headers.get("content-length"));
  const site = headers.get("sec-fetch-site");
  return headers.get("origin") === origin && len > 0 && len <= 200 && (site === null || site === "same-origin");
}

// ---- Usage counts ----------------------------------------------------------
// One anonymous data point per feed or RSS request, so we can tell which feeds
// people read. No IP address, account or user agent string is stored: only a
// coarse client class and a keyed hash that cannot be reversed.

const READERS: [RegExp, string][] = [
  [/feedly/i, "feedly"], [/inoreader/i, "inoreader"], [/netnewswire/i, "netnewswire"],
  [/feedbin/i, "feedbin"], [/newsblur/i, "newsblur"], [/old ?reader/i, "theoldreader"],
  [/miniflux/i, "miniflux"], [/freshrss/i, "freshrss"], [/tiny tiny rss|tt-rss/i, "ttrss"],
  [/reeder/i, "reeder"], [/feeder/i, "feeder"], [/feedspot/i, "feedspot"], [/blogtrottr/i, "blogtrottr"], [/feedrabbit/i, "feedrabbit"],
  [/zapier/i, "zapier"], [/ifttt/i, "ifttt"], [/slack/i, "slack"], [/microsoft|teams|outlook|power ?automate/i, "microsoft"],
  [/thunderbird/i, "thunderbird"], [/feedburner|feedfetcher|feed-fetcher|rss reader|podcast/i, "reader-other"],
];
const BOT = /bot\b|bot\/|crawl|spider|externalhit|meta-|elevenlabs|shapbot|indexer|scrap|python|curl|wget|go-http|node-fetch|axios|okhttp|java\/|httpclient|headless|nginx/i;
const INDEXER = /protoverse|skyfeed/i;

export type Client = { client: string; subscribers: number };

/** A coarse, privacy-safe class for whoever made the request. */
export function classifyClient(ua: string | null): Client {
  const u = (ua || "").trim();
  const subs = /(\d+)\s+subscribers?/i.exec(u);
  const subscribers = subs ? Math.min(Number(subs[1]), 1_000_000) : 0;
  if (!u) return { client: "blank", subscribers };
  if (/^lgnews-/i.test(u)) return { client: "test", subscribers };
  if (/bskyappview/i.test(u)) return { client: "bsky-appview", subscribers };
  if (INDEXER.test(u)) return { client: "indexer", subscribers };
  for (const [re, name] of READERS) if (re.test(u)) return { client: `reader:${name}`, subscribers };
  if (BOT.test(u)) return { client: "bot", subscribers };
  if (/^mozilla\//i.test(u)) return { client: "browser", subscribers };
  // A program we do not know yet: keep only the name it gives itself (the
  // first word of its user agent), so the report can show which service it is
  // and it can be added to READERS. No version, no address, nothing else.
  const named = /^([a-z][a-z0-9_-]{1,23})(?=[\/ (;]|$)/i.exec(u);
  return { client: named ? `other:${named[1].toLowerCase()}` : "other", subscribers };
}

/** The Bluesky account asking for a feed, from the service token Bluesky sends
 *  when a signed-in person opens it. Unverified: good enough for counting, never
 *  used for anything else. */
export function viewerDid(authorization: string | null): string | null {
  const m = /^Bearer\s+[\w-]+\.([\w-]+)\.[\w-]*$/.exec(authorization || "");
  if (!m) return null;
  try {
    const b64 = m[1].replace(/-/g, "+").replace(/_/g, "/");
    const iss = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)))?.iss;
    return typeof iss === "string" && /^did:[a-z]+:[\w.:%-]{1,200}(#.*)?$/.test(iss) ? iss.split("#")[0] : null;
  } catch { return null; }
}

/** Keyed hash, truncated: equal inputs give equal ids, but the input cannot be
 *  recovered without the key. */
export async function hashId(key: string, text: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(text)));
  return Array.from(sig.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}


/** Where an old-host request should go once the public site has moved, or null.
 *
 * FEED_HOST keeps serving what machines depend on: the Bluesky feed service
 * (did.json and /xrpc), the bot's /ingest and /edge. Everything people read
 * (the site and RSS) moves to PUBLIC_HOST, path and query intact. Only GET and
 * HEAD are redirected: a redirected POST would silently lose its body. */
export function legacyRedirect(url: URL, method: string, feedHost: string, publicHost: string): string | null {
  if (!publicHost || publicHost === feedHost || url.hostname !== feedHost) return null;
  if (method !== "GET" && method !== "HEAD") return null;
  const p = url.pathname;
  if (p === "/.well-known/did.json" || p.startsWith("/xrpc/") || p === "/ingest" || p.startsWith("/edge/")) return null;
  return `https://${publicHost}${p}${url.search}`;
}

/** Every region and council with the links between them, so the site can take
 *  someone from their council's name to the regions that include it. */
export function buildAreas(feeds: Feed[], councils: { id: string; name: string; state: string }[]) {
  const regionsOf = new Map<string, string[]>();
  for (const f of feeds) for (const id of f.council_ids) regionsOf.set(id, [...(regionsOf.get(id) ?? []), f.id]);
  const size = new Map(feeds.map((f) => [f.id, f.council_ids.length]));
  return {
    regions: feeds.map((f) => ({ id: f.id, name: f.name, state: f.state.toLowerCase(), councils: f.council_ids.length })),
    missing: NOT_COVERED.map(({ name, state, site, why }) => ({ name, state, site, why })),
    councils: councils.map((c) => ({
      id: c.id, name: c.name, state: c.state.toLowerCase(),
      // Smallest first: the closest match to "my area" leads.
      regions: (regionsOf.get(c.id) ?? []).sort((a, b) => size.get(a)! - size.get(b)!),
    })),
  };
}

// ---- Mailbox (media releases sent by councils) ------------------------------

/** Most of a message the mailbox keeps. A release with its HTML is well under
 *  this; attachments come after the text in a message, so they are what is cut. */
export const INBOX_MAX_BYTES = 256 * 1024;

/** Reads at most `max` bytes of a stream and says whether more was left. */
export async function readCapped(stream: ReadableStream<Uint8Array>, max: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const reader = stream.getReader();
  const out = new Uint8Array(max);
  let n = 0, truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > max) {
      out.set(value.subarray(0, max - n), n);
      n = max; truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    out.set(value, n); n += value.length;
  }
  return { bytes: out.subarray(0, n), truncated };
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** The domain of the address in a From header, lower case, or "" when there
 *  is not exactly one readable address. Only used to file the message; the
 *  bot checks the sender properly when it reads the message. */
export function fromDomain(header: string | null): string {
  if (!header) return "";
  const angle = [...header.matchAll(/<([^<>\s]+)>/g)].map((m) => m[1]);
  const addr = angle.length === 1 ? angle[0] : angle.length === 0 ? header.trim() : "";
  const m = /^[^@\s]+@([a-z0-9.-]+\.[a-z]{2,})$/i.exec(addr);
  return m ? m[1].toLowerCase() : "";
}

/** A domain asked for on /edge/inbox: letters, digits, dots and hyphens only. */
export function cleanDomain(s: string | null): string {
  const d = (s || "").trim().toLowerCase();
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) && d.length <= 100 ? d : "";
}

// ---- The week in numbers -----------------------------------------------------

/** Seven editions, one published each day of the week: the six states in the
 *  order the site lists them, then the two territories together. An edition
 *  covers the seven days before its day, so each is fresh when it comes out.
 *  `day` counts from Monday (0). `path` is where its readers pick a region. */
export type Edition = { key: string; name: string; states: string[]; day: number; path: string };
export const EDITIONS: Edition[] = [
  { key: "nsw", name: STATE_NAMES.nsw, states: ["nsw"], day: 0, path: "/nsw" },
  { key: "vic", name: STATE_NAMES.vic, states: ["vic"], day: 1, path: "/vic" },
  { key: "qld", name: STATE_NAMES.qld, states: ["qld"], day: 2, path: "/qld" },
  { key: "wa", name: STATE_NAMES.wa, states: ["wa"], day: 3, path: "/wa" },
  { key: "sa", name: STATE_NAMES.sa, states: ["sa"], day: 4, path: "/sa" },
  { key: "tas", name: STATE_NAMES.tas, states: ["tas"], day: 5, path: "/tas" },
  { key: "territories", name: "ACT and Northern Territory", states: ["act", "nt"], day: 6, path: "/" },
];
export const editionOf = (key: string) => EDITIONS.find((e) => e.key === key);

/** Days are cut in Australian Eastern Standard Time (UTC+10, no daylight
 *  saving), the same for every edition. */
const AEST_MS = 10 * 3600_000;
const WEEK_MS = 7 * 86400_000;
export const DIGEST_WEEKS = 4;

/** The start, in UTC milliseconds, of the seven days that hold `at` and begin
 *  on weekday `day` (0 is Monday). */
export function weekStart(at: number, day = 0): number {
  const local = at + AEST_MS;
  const n = Math.floor(local / 86400_000);
  const since = (((n + 3 - day) % 7) + 7) % 7; // 1 Jan 1970 was a Thursday
  return (n - since) * 86400_000 - AEST_MS;
}

/** "2026-12-14" for the day a week starts on. */
export function weekKey(start: number): string {
  return new Date(start + AEST_MS).toISOString().slice(0, 10);
}

/** The start of the week named by a key, or null if the key is not a real
 *  date falling on weekday `day`. */
export function weekFromKey(key: string, day = 0): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return null;
  const ms = Date.parse(`${key}T00:00:00Z`);
  if (Number.isNaN(ms)) return null;
  const start = ms - AEST_MS;
  return weekStart(start, day) === start && weekKey(start) === key ? start : null;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** "14 to 20 December 2026", or "28 December 2026 to 3 January 2027". */
export function weekLabel(start: number): string {
  const a = new Date(start + AEST_MS), b = new Date(start + AEST_MS + 6 * 86400_000);
  const d = (x: Date, month: boolean, year: boolean) =>
    `${x.getUTCDate()}${month ? ` ${MONTHS[x.getUTCMonth()]}` : ""}${year ? ` ${x.getUTCFullYear()}` : ""}`;
  const sameYear = a.getUTCFullYear() === b.getUTCFullYear(), sameMonth = sameYear && a.getUTCMonth() === b.getUTCMonth();
  return `${d(a, !sameMonth, !sameYear)} to ${d(b, true, true)}`;
}

export type DigestRegion = { id: string; name: string; stories: number; councils: number };
export type Digest = {
  edition: Edition; week: string; start: number; label: string;
  stories: number; councils: number; councilsCarried: number; regions: DigestRegion[];
};

/** The councils whose stories an edition needs: its own, and those of its
 *  regions (a region can reach over a border). */
export function digestCouncilIds(ed: Edition, feeds: Feed[], councils: { id: string; state: string }[]): string[] {
  const ids = new Set(councils.filter((c) => ed.states.includes(c.state)).map((c) => c.id));
  for (const f of feeds) if (ed.states.includes(f.state.toLowerCase())) for (const id of f.council_ids) ids.add(id);
  return [...ids];
}

/** One digest per finished week, newest first. `rows` are the stories relayed
 *  in those weeks. Regions keep the order they have in the feed list, so a
 *  region sits in the same place every week. */
export function buildDigests(
  ed: Edition, rows: { council_id: string; posted_at: string }[], feeds: Feed[],
  councils: { id: string; state: string }[], now: number, weeks = DIGEST_WEEKS,
): Digest[] {
  const thisWeek = weekStart(now, ed.day);
  const own = new Set(councils.filter((c) => ed.states.includes(c.state)).map((c) => c.id));
  const regions = feeds.filter((f) => ed.states.includes(f.state.toLowerCase()) && f.kind === "region");
  const out: Digest[] = [];
  for (let i = 1; i <= weeks; i++) {
    const start = thisWeek - i * WEEK_MS, end = start + WEEK_MS;
    const count = new Map<string, number>();
    for (const r of rows) {
      const at = Date.parse(r.posted_at);
      if (at >= start && at < end) count.set(r.council_id, (count.get(r.council_id) ?? 0) + 1);
    }
    let stories = 0, active = 0;
    for (const [id, n] of count) if (own.has(id)) { stories += n; active++; }
    out.push({
      edition: ed, week: weekKey(start), start, label: weekLabel(start), stories, councils: active, councilsCarried: own.size,
      regions: regions.map((f) => ({
        id: f.id, name: f.name,
        stories: f.council_ids.reduce((s, id) => s + (count.get(id) ?? 0), 0),
        councils: f.council_ids.filter((id) => count.has(id)).length,
      })),
    });
  }
  return out;
}

/** Regions share councils and some reach over a border, so their counts need
 *  not add up to the edition's. */
const OVERLAP_NOTE = "Regions share councils and some cross a border, so they do not add up to the total.";
const regionsOverlap = (d: Digest) => d.regions.reduce((s, r) => s + r.stories, 0) !== d.stories;
/** The ACT has no councils: its stories come from the territory government. */
const sourceNoun = (ed: Edition) => (ed.states.includes("act") ? "source" : "council");
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-AU")} ${n === 1 ? one : many}`;

/** The weekly feed for one edition: one item a week, linking to the page where
 *  a reader picks a region. `via` tags the link so arrivals can be counted. */
export function renderDigestRss(ed: Edition, digests: Digest[], site: string, via: string, now: Date = new Date()): string {
  const items = digests.filter((d) => d.stories > 0).map((d) => {
    const lines = d.regions.map((r) => `${r.name}: ${r.stories}`).join("; ");
    const overlap = regionsOverlap(d) ? ` ${OVERLAP_NOTE}` : "";
    return [
      "    <item>",
      `      <title>${xmlEscape(`${ed.name}: ${plural(d.stories, "council news story", "council news stories")}, ${d.label}`)}</title>`,
      `      <link>${xmlEscape(`${site}${ed.path}?via=${via}&w=${d.week}`)}</link>`,
      `      <guid isPermaLink="false">digest:${ed.key}:${d.week}</guid>`,
      `      <pubDate>${new Date(d.start + WEEK_MS).toUTCString()}</pubDate>`,
      `      <description>${xmlEscape(`${plural(d.stories, "story", "stories")} from ${d.councils} of ${plural(d.councilsCarried, sourceNoun(ed))} in the week of ${d.label}. By region: ${lines}.${overlap}`)}</description>`,
      `      <enclosure url="${xmlEscape(`${site}/rss/digest/${ed.key}/${d.week}.svg`)}" type="image/svg+xml" length="0"/>`,
      "    </item>",
    ].join("\n");
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    "  <channel>",
    `    <title>${xmlEscape(`${ed.name} council news: the week in numbers`)}</title>`,
    `    <link>${xmlEscape(`${site}${ed.path}`)}</link>`,
    `    <description>${xmlEscape(`How many stories each region of ${ed.name} carried each week. One item a week.`)}</description>`,
    "    <language>en-au</language>",
    `    <lastBuildDate>${now.toUTCString()}</lastBuildDate>`,
    "    <ttl>360</ttl>",
    `    <atom:link href="${xmlEscape(`${site}/rss/digest/${ed.key}.xml`)}" rel="self" type="application/rss+xml"/>`,
    ...items,
    "  </channel>",
    "</rss>",
    "",
  ].join("\n");
}

/** The week as a picture, 1080 wide and up to 1350 tall: every region with its
 *  story count, and where to go to follow one. Drawn as SVG so it is plain
 *  text here; whatever posts it turns it into a PNG. `markPng` is the brand
 *  mark as base64 PNG, drawn top right when given. */
export function renderDigestTile(d: Digest, site: string, markPng = ""): string {
  const W = 1080, MAX_H = 1350, L = 72, R = W - 72;
  const INK = "#141414", INK2 = "#4a4a4a", INK3 = "#6f6a62", BG = "#f7f4ef", RULE = "#e5ded3", BAR = "#505B33", WIRE = "#F3541A";
  const SERIF = "Georgia, 'Times New Roman', 'DejaVu Serif', serif";
  const SANS = "-apple-system, 'Segoe UI', 'Helvetica Neue', Arial, 'DejaVu Sans', sans-serif";
  const e = xmlEscape;
  // As tall as its regions need, up to 4:5: an edition with four regions is a
  // short picture, not a tall one that is mostly empty.
  const top = 388, foot = 190;
  const n = Math.max(1, d.regions.length);
  const row = Math.min(64, (MAX_H - foot - top) / n);
  const H = Math.round(top + n * row + foot);
  const font = Math.round(Math.min(30, row * 0.56));
  const barH = Math.max(6, Math.round(row * 0.22));
  const labelW = 430, barX = L + labelW, barMax = R - 96 - barX;
  const max = Math.max(1, ...d.regions.map((r) => r.stories));
  const rows = d.regions.map((r, i) => {
    const y = top + i * row + row / 2;
    const w = r.stories ? Math.max(4, Math.round((r.stories / max) * barMax)) : 0;
    return [
      `<text x="${L}" y="${(y + font * 0.35).toFixed(1)}" font-family="${SANS}" font-size="${font}" fill="${INK}">${e(r.name)}</text>`,
      w ? `<rect x="${barX}" y="${(y - barH / 2).toFixed(1)}" width="${w}" height="${barH}" rx="${Math.min(4, barH / 2)}" fill="${BAR}"/>` : "",
      `<text x="${R}" y="${(y + font * 0.35).toFixed(1)}" font-family="${SANS}" font-size="${font}" font-weight="600" fill="${INK}" text-anchor="end">${r.stories}</text>`,
    ].join("");
  }).join("\n");
  const host = site.replace(/^https?:\/\//, "");
  const MARK = 132; // the brand mark, top right; the name is kept clear of it
  const name = d.edition.name;
  const nameW = R - L - (markPng ? MARK + 28 : 0);
  const nameSize = Math.min(76, Math.floor(nameW / (name.length * 0.56)));
  const where = `${host}${d.edition.path === "/" ? "" : d.edition.path}`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${e(`${name} council news, ${d.label}: ${d.stories} stories`)}">`,
    `<rect width="${W}" height="${H}" fill="${BG}"/>`,
    markPng && /^[A-Za-z0-9+/=]+$/.test(markPng)
      ? `<clipPath id="m"><rect x="${R - MARK}" y="56" width="${MARK}" height="${MARK}" rx="24"/></clipPath><image x="${R - MARK}" y="56" width="${MARK}" height="${MARK}" clip-path="url(#m)" href="data:image/png;base64,${markPng}"/>`
      : "",
    `<rect x="${L}" y="70" width="14" height="14" fill="${WIRE}"/>`,
    `<text x="${L + 28}" y="84" font-family="${SANS}" font-size="22" font-weight="600" letter-spacing="3" fill="${INK2}">COUNCIL NEWS WIRE</text>`,
    `<text x="${L}" y="176" font-family="${SERIF}" font-size="${nameSize}" font-weight="700" fill="${INK}">${e(name)}</text>`,
    `<text x="${L}" y="226" font-family="${SANS}" font-size="30" fill="${INK2}">Council news, ${e(d.label)}</text>`,
    `<text x="${L}" y="312" font-family="${SERIF}" font-size="52" font-weight="700" fill="${INK}">${e(plural(d.stories, "story", "stories"))}</text>`,
    `<text x="${R}" y="312" font-family="${SANS}" font-size="28" fill="${INK2}" text-anchor="end">from ${d.councils} of ${e(plural(d.councilsCarried, sourceNoun(d.edition)))}</text>`,
    `<rect x="${L}" y="344" width="${R - L}" height="2" fill="${RULE}"/>`,
    `<text x="${L}" y="${top - 14}" font-family="${SANS}" font-size="20" letter-spacing="2" fill="${INK3}">STORIES BY REGION</text>`,
    rows,
    `<rect x="${L}" y="${H - 168}" width="${R - L}" height="2" fill="${RULE}"/>`,
    regionsOverlap(d) ? `<text x="${L}" y="${H - 124}" font-family="${SANS}" font-size="22" fill="${INK3}">${e(OVERLAP_NOTE)}</text>` : "",
    `<text x="${L}" y="${H - 70}" font-family="${SANS}" font-size="30" fill="${INK}">Follow your region: <tspan font-weight="700" fill="${BAR}">${e(where)}</tspan></text>`,
    "</svg>",
    "",
  ].filter(Boolean).join("\n");
}
