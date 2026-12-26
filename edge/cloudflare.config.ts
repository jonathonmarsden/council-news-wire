// Cloudflare configuration for the edge service (cf CLI; see README.md).
//
// Two hostnames:
// - PUBLIC_HOST (councilnewswire.au) serves everything: the site and RSS, the
//   Bluesky feed service as did:web:councilnewswire.au, the bot's /ingest and
//   /edge/health.
// - FEED_HOST (lgnews.jonathonmarsden.com) is the old host. It still answers
//   the feed service (as did:web:lgnews.jonathonmarsden.com, for feed records
//   or caches that haven't moved), /ingest and /edge, and 301-redirects
//   everything else to PUBLIC_HOST. Once nothing calls it, it can become a
//   pure redirect.
import { bindings, defineConfig, triggers } from "cf/config";

const FEED_HOST = "lgnews.jonathonmarsden.com";
const FEED_ZONE = "jonathonmarsden.com";
const PUBLIC_HOST = "councilnewswire.au";
const PUBLIC_ZONE = "councilnewswire.au";
const moved = PUBLIC_HOST !== FEED_HOST;

const on = (host: string, zone: string) => (path: string) => triggers.fetch({ pattern: `${host}${path}`, zone });
const feed = on(FEED_HOST, FEED_ZONE);
const pub = on(PUBLIC_HOST, PUBLIC_ZONE);

export default defineConfig({
  worker: {
    name: "council-news-edge",
    compatibilityDate: "2026-10-01",
    entrypoint: "./src/index.ts",
    env: {
      DB: bindings.d1({ name: "council-news-edge" }),
      FEED_HOST: bindings.text(FEED_HOST),
      PUBLIC_HOST: bindings.text(PUBLIC_HOST),
      // DID of the Bluesky account that publishes the feed records. Set it in
      // the environment when deploying: PUBLISHER_DID=did:plc:... cf deploy
      PUBLISHER_DID: bindings.text(process.env.PUBLISHER_DID ?? ""),
      INGEST_TOKEN: bindings.secret(),
      // Lets the bot's scrape jobs read the mailbox (/edge/inbox) and nothing else.
      MAILBOX_TOKEN: bindings.secret(),
      // Anonymous usage counts per feed (see recordUsage in src/index.ts).
      USAGE: bindings.analyticsEngineDataset({ name: "council_news_edge_usage" }),
      // At most 30 counts a minute from one address to /edge/visit and
      // /edge/follow. A person sends one per page opened and one per follow
      // step; past the limit the extra counts are dropped silently.
      COUNT_LIMIT: bindings.rateLimit({ namespace: "1001", simple: { limit: 30, period: 60 } }),
      // A verified Email Routing address that also gets a copy of mail sent to
      // the releases address, so a person sees sign-up confirmations. Set it in
      // the environment when deploying (FORWARD_TO=...); empty means no copy.
      FORWARD_TO: bindings.text(process.env.FORWARD_TO ?? ""),
    },
    triggers: [
      // Councils send media releases here (see "Mailbox" in README.md).
      triggers.email({ addresses: [`releases@${PUBLIC_ZONE}`] }),
      feed("/.well-known/did.json"),
      feed("/xrpc/app.bsky.feed.*"),
      feed("/ingest"),
      feed("/edge/*"),
      ...(moved
        ? [feed("/*"), pub("/.well-known/did.json"), pub("/xrpc/app.bsky.feed.*"), pub("/ingest"),
           pub("/rss"), pub("/rss/*"), pub("/edge/*"),
           // Pages for people. The trailing * lets a query string through.
           pub("/area/*"), pub("/council/*"),
           ...["nsw", "vic", "qld", "wa", "sa", "tas", "nt", "act"].map((st) => pub(`/${st}*`))]
        : [feed("/rss"), feed("/rss/*")]),
    ],
  },
});
