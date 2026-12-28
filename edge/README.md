# Edge service: Bluesky custom feeds and RSS

A small Cloudflare Worker that serves two read-only views of the stories the
bot has already published:

- **Bluesky custom feeds**, one per group of councils in
  [`config/feeds.json`](../config/feeds.json) (for example "M9 inner
  Melbourne", "Hunter", "Pilbara"). The Worker is the feed generator: Bluesky
  asks it which posts belong in a feed, and it answers with posts the state
  accounts have already made. It adds no new posts.
- **RSS** for every region feed, every council, every state and all of
  Australia, plus an OPML file to subscribe to many at once. Each item links
  straight to the council's own story.

The bot sends newly posted stories to the Worker every ten minutes
(`scripts/cron/sync_edge.py`). The Worker keeps its own copy in D1, so feeds
and RSS keep serving if the bot's host is down; they simply stop gaining items
until it is back.

## Paths

Everything is served on `councilnewswire.au`: the site and RSS, the Bluesky
feed service (`/.well-known/did.json` and `/xrpc/...`, as
`did:web:councilnewswire.au`, which all 89 feed records point at), the bot's
`/ingest` and `/edge/*`. The previous host still answers the feed service,
`/ingest` and `/edge/*` for anything that hasn't caught up, and 301-redirects
everything else to the same path on `councilnewswire.au` (see
`legacyRedirect`).

| Path | What |
|---|---|
| `/rss/` | Human index of every RSS feed |
| `/rss/all.xml` | Every council |
| `/rss/state/<state>.xml` | One state or territory (`nsw`, `vic`, …) |
| `/rss/<feed-id>.xml` | One region feed, e.g. `/rss/vic-m9.xml` |
| `/rss/council/<council-id>.xml` | One council, e.g. `/rss/council/brisbane.xml` |
| `/vic`, `/area/<feed-id>`, `/council/<council-id>` | The page for people: latest stories and how to follow. Opening an `/rss/….xml` address in a browser goes there |
| `/rss/areas.json` | Every region and council, for the website's search |
| `/rss/feeds.opml` | All of the above, for importing into a reader |
| `/rss/digest/<edition>.xml` | A state's week in numbers: one item per finished week, with stories per region. Editions: `nsw`, `vic`, `qld`, `wa`, `sa`, `tas`, `territories` |
| `/rss/digest/<edition>/<first day>.svg` | That week as a picture, e.g. `/rss/digest/vic/2026-12-15.svg` |
| `/.well-known/did.json` | The feed generator's `did:web` document |
| `/xrpc/app.bsky.feed.describeFeedGenerator` | The feeds this service offers |
| `/xrpc/app.bsky.feed.getFeedSkeleton` | A feed's posts (called by Bluesky) |
| `/ingest` | Where the bot sends new stories (bearer token) |
| `/edge/health` | Row count and newest story, for monitoring |
| `/edge/follow` | Takes the anonymous follow counts area pages send |
| `/edge/visit` | Takes the one anonymous visit count a page sends when it is opened |
| `/edge/inbox` | Mail councils sent to the releases address, for the bot (its own read-only token) |

## Usage counts

Each feed and RSS request writes one anonymous data point to the Analytics
Engine dataset `council_news_edge_usage`, so we can see which feeds people
read. It is written after the response and never delays or fails a request.

Stored per request: which feed, a coarse client class (Bluesky, a named feed
reader, browser, bot), the subscriber count a reader reports, whether it was
the first page, and a keyed hash that includes the day. For Bluesky the hash
is of the signed-in account asking for the feed and the day; for RSS it is of
address, user agent and day. So people can be counted within a day but not
followed from one day to the next, and a day's hashes can't be matched against
the public follower lists on another day. No IP address, account or user agent
string is stored. The one thing kept from a user agent is the program's name:
a known reader such as Feedly, or for a program we don't know yet (never a
browser) the first word it gives itself, so we can tell which services fetch
the feeds. Analytics Engine keeps data for three months.

Each day's totals are kept after that: how many people, by page, feed, way of
following and the site they came from. No hashes are kept with them, and a
page, feed or site is named only when at least three people are behind its
number; smaller groups are added together unnamed.

(Until 10 Nov 2026 the Bluesky hash had no day in it, which made it a lasting
pseudonymous ID. Those points expire by Feb 2027.)

Query it with the [SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/)
using a token with Account Analytics Read; `recordUsage` in `src/index.ts`
lists the fields.

Area pages also send one count when someone opens a way to follow (email,
Bluesky, Teams or Slack, feed reader) or uses a button in it, so we can see
which ways people choose and where they stop. It holds the feed, the step
(`FOLLOW_STEPS` in `src/lib.ts`) and the same daily hash, at most once per step
each time the page is opened. It can't tell whether someone finished on another service.

Each page also sends one count when it is opened, from its own script
(`/edge/visit`). Programs that fetch pages without running them, which is most
crawlers whatever they call themselves, send nothing, so this is the better
count of visitors; the per-request `page` count includes them. It is not
tamper-proof: a program can send the same message a page does. One address
may send at most 30 counts a minute (`COUNT_LIMIT`), and a second
hash of the address alone is kept with each visit, and many "visitors" behind
one address shows up as that. It holds the
page, the same daily hash, and where the visitor came from as one fixed word
(`classifySource` in `src/lib.ts`: direct, linkedin, bluesky, search, email,
gov-au and so on). Only the other site's host name ever leaves the browser,
never the address of the page the visitor was on. It is stored only when it is
a government site or one there is no word for, and then only the
organisation's part of it (`storedHost`): no machine or intranet names. A link we share ourselves can end
in `?via=<tag>` (letters, digits and hyphens), which is stored with the count:
apps such as LinkedIn's usually hide where a visitor came from.

## Data

`src/data.json` is a snapshot of the feeds and the enabled councils, because
the Worker cannot read the repository at run time. Regenerate it after
changing either, then redeploy:

```sh
python3 scripts/deployment/build_edge_data.py
```

`tests/test_edge_data.py` fails while the snapshot is stale.

The D1 table is created by the Worker on the first ingest (`src/schema.ts`),
so a new database needs no migration step.

## Develop and test

Requires Node.js 22.18 or later and the [`cf` CLI](https://developers.cloudflare.com/cf/).

```sh
cd edge
npm install
npm test                                   # logic tests, no Workers runtime
echo INGEST_TOKEN=local > .dev.vars
PUBLISHER_DID=did:plc:example cf dev       # http://localhost:5173 with a local D1
```

## The week in numbers

Seven editions, one for each day of the week: New South Wales on Monday, then
Victoria, Queensland, Western Australia, South Australia and Tasmania, and the
ACT and Northern Territory together on Sunday (`territories`).

`/rss/digest/<edition>.xml` has one item for each of the last four finished
weeks: how many stories the edition's councils published and how many each
region carried. It exists for places that suit one post a week per state, not
one per story. Each item links to the page where a reader picks a region to
follow, with `?via=li` on the link so arrivals can be counted.

- An edition's week is the seven days before its day, cut in UTC+10, so each
  is fresh when it comes out.
- Regions are listed in the order of `config/feeds.json`, so a region sits in
  the same place every week. Nothing is ranked or chosen.
- Regions share councils and some reach over a border, so their counts need
  not add up to the edition's. The feed and the picture both say so.
- The picture is SVG, 1080 wide and as tall as the regions need (at most
  1350), with the brand mark top right. Whatever posts it somewhere that
  wants a PNG converts it.

## Mailbox

Some council websites refuse every automated visitor. Such a council can add
`releases@councilnewswire.au` to its media list instead, and its releases
reach the feeds by email.

- Cloudflare Email Routing hands mail for that address to this Worker
  (`triggers.email` in `cloudflare.config.ts`). Cloudflare refuses mail that
  fails both SPF and DKIM before the Worker sees it.
- The Worker stores each message as received, up to 256 KiB of it, in the
  `inbox` table, and deletes it after 30 days. It takes at most 300 messages
  a day. If `FORWARD_TO` is set, a person gets a copy too, which is how a
  mailing list's "confirm your subscription" message gets seen.
- The bot reads the mailbox at `/edge/inbox?after=<id>&domain=<sender domain>`
  with `MAILBOX_TOKEN`. That token can read the mailbox and nothing else, so
  the bot's scrape jobs can hold it without holding `INGEST_TOKEN`.
- `core/mailbox.py` decides what is a story. A message counts only when
  Cloudflare's own check result says the sender passed DMARC and the From
  address is at the council's domain; a link counts only when it leads to the
  council's domain. Anyone can write to the address; only the council can put
  a story in a feed, and only one that is on its own website.

To take a council's news this way, set `"scraper": "email_scraper"` on it.
`news_url` stays the council's news page: its domain is the one checked. Add
`"email_domains": [...]` when the council's mail or stories use another
domain. A release with no link to the council's site produces nothing.

Setting it up once:

```sh
echo "MAILBOX_TOKEN=$(openssl rand -hex 24)" > secrets.env
FORWARD_TO=<a verified Email Routing address> PUBLISHER_DID=did:plc:... cf deploy --secrets-file secrets.env
```

then put the same `MAILBOX_TOKEN` in the bot's `.env` and run
`scripts/deployment/make_scrape_env.sh`.

## Deploy

1. Sign in: `cf auth login`.
2. Create the database once: `cf d1 create --name council-news-edge`.
3. Publish the feed records from the account that will offer the feeds
   (`scripts/feeds/publish_feed_records.py --write`, with `FEEDS_HANDLE` and
   `FEEDS_APP_PASSWORD`). It prints the account's DID.
4. Deploy with that DID and a random ingest token:

   ```sh
   echo "INGEST_TOKEN=$(openssl rand -hex 24)" > secrets.env
   PUBLISHER_DID=did:plc:... cf deploy --secrets-file secrets.env
   ```

5. Give the bot the same token as `EDGE_INGEST_TOKEN` in its environment and
   install the crontab, which runs the sync every ten minutes. The first sync
   sends the last 90 days.

Feed records only need publishing again when a feed's name or description
changes, or a feed is added or retired (`--prune`).
