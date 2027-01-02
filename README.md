# Council News Wire

Collects publicly published news from Australia's local councils and
links to it, with attribution, in one place: a website, RSS feeds, email
and Bluesky. You can follow a single council, one of 89 regions, or a whole
state or territory.

**Read and follow:** <https://councilnewswire.au>
**About the crawler:** <https://councilnewswire.au/bot.html>

[![Tests](https://github.com/jonathonmarsden/council-news-wire/actions/workflows/test.yml/badge.svg)](https://github.com/jonathonmarsden/council-news-wire/actions/workflows/test.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Python](https://img.shields.io/badge/python-3.12%20%7C%203.13-blue)](requirements.txt)

---

## Why this exists

Most Australians never see news from their local council unless they go
looking for it. Road closures, grant rounds, meeting notices and community
programs are published across 500+ separate council websites that few
residents visit.

This project closes that gap. It reads each council's public news page once a
day and publishes the headline and opening lines, with a link back to the
council's own site, on a free page and feed for that council, its region and
its state. It links to council news; it does not republish it: the story
itself stays on the council's website. There is no
paywall and no advertising, and
nobody picks the stories: the rules for what is left out are
[published](docs/WHAT_IS_NOT_CARRIED.md). Every post sends readers to the
council.

It is the companion data service to
[LG News Roundup](https://lgnewsroundup.com), Chris Eddy's local government
podcast, sponsored by the Victorian Local Governance Association.

**Coverage:** 536 of Australia's 538 councils (the ALGA count), plus the ACT Government, which has no councils. Not covered: Pormpuraaw and Yarrabah, which publish nothing that can be collected.

## How it works

```
councils' news pages ──▶ collectors ──▶ PostgreSQL ──▶ paced queue ──▶ 8 state Bluesky accounts
    (once daily)       (HTML/RSS/JSON)  (dedup by URL)  (<=18 posts/hr)           │
                                                                                  ▼
                                               edge service: pages, RSS and 89 region feeds
```

1. **Schedule** — councils are spread evenly across 24 hours so no shared
   platform ever sees a burst of requests.
2. **Collect** — per-council configuration selects a strategy (HTML selectors,
   RSS, or a public JSON endpoint) and extracts headline, link and date. A
   failing collector fails loudly and in isolation.
3. **Store** — every article is keyed by URL, which is what guarantees each
   story is published exactly once.
4. **Publish** — a paced queue posts to the state accounts well below platform
   rate limits, using an atomic claim so a crash can never double-post.
5. **Serve** — a small edge service ([`edge/`](edge/README.md)) keeps a copy of
   what has been published and serves it as a page and an RSS feed for every
   council, region and state, and as the region feeds on Bluesky. Email comes
   through a separate service that reads the RSS.

Councils are configuration, not code: adding one is a JSON entry in
`states/<state>/councils.json`. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Design principles

- **Fail loudly.** A fetch failure and an empty page are different events and
  are recorded differently. Silent degradation is treated as the primary bug
  class, because it is the one that hides for months.
- **Exactly once.** Articles are claimed atomically before publishing.
- **Data minimisation.** Headline, URL, date and a short excerpt, plus the
  story page's own link-preview image and description. Nothing else is
  collected or stored.
- **Polite by default.** One pass per council per day, capped retries, and an
  identifiable User-Agent for councils that ask for one.
- **Small attack surface.** No inbound network exposure, no accounts, no user
  input. See [SECURITY.md](SECURITY.md).

## Quick start

Requires Python 3.12+ and Docker (for PostgreSQL).

```bash
git clone https://github.com/jonathonmarsden/council-news-wire.git
cd council-news-wire
cp .env.example .env          # set DATABASE_URL; Bluesky credentials only if posting
pip install -r requirements.txt -r requirements-dev.txt
docker compose up -d db
alembic upgrade head

# scrape a single council and print results without posting
python3 main.py --council ballarat --dry-run

# scrape one state, save to the database, post nothing
python3 main.py --state vic --scrape-only
```

Run the tests:

```bash
pytest tests/
```

## Repository layout

| Path | Contents |
|---|---|
| `main.py` | CLI entry point: scrape and publish pipeline |
| `core/scrapers/` | Collector strategies (HTML, RSS, JSON, browser, CMS-specific) |
| `core/` | Database models, publishing, validation, processing |
| `states/` | Per-state council configuration (JSON) |
| `edge/` | The edge service: pages, RSS and the Bluesky region feeds |
| `scripts/` | Operations, monitoring and analysis tooling |
| `docs/` | Architecture, operations runbooks, and project reports |
| `tests/` | Test suite |

## Operating it

Production runs in containers on a small dedicated host, deployed by pulling
approved changes from `master`. Monitoring is quiet by default: it reports
only genuine problems, plus one daily digest, and an independent watchdog
checks the public feeds from outside the host so that total host failure is
still detected. See [docs/](docs/) for runbooks.

## For council web administrators

The crawler reads only your public news listing and links back to you. Full
details of what it requests and how often are published at
<https://councilnewswire.au/bot.html>. If you would like it to use an
RSS feed or API instead, or have any question, email
**hello@councilnewswire.au** and it will be actioned promptly.

## Licence and contact

Apache-2.0 — see [LICENSE](LICENSE).

Built and maintained by Jonathon Marsden — software developer, former Mayor,
and postgraduate cyber security student. Contact:
**hello@councilnewswire.au**
