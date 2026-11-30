"""
Article processing and posting pipeline for Council News Bot.

Handles content quality filtering, staleness checks, database persistence,
and BlueSky posting.
"""

from __future__ import annotations

import os
import time
from datetime import datetime, timedelta
from typing import Dict, List, Optional

from dateutil import parser as date_parser

from core.database import Database
from core.exceptions import TransientPostError
from core.poster import BlueSkyPoster
from core.validator import REASONS, invalid_reason
from core.utils import max_article_age_days
from core.scrapers.base import NewsArticle

# Kept as a name for callers that import it; the live value comes from
# core.utils.max_article_age_days() so MAX_ARTICLE_AGE_DAYS in the
# environment can widen the window after an outage.
MAX_ARTICLE_AGE_DAYS = 7

# Optional Discord logging
try:
    from discord_logger import current_run
    DISCORD_LOGGING = True
except ImportError:
    DISCORD_LOGGING = False


def process_articles(
    articles: List[NewsArticle],
    db: Database,
    state_code: str,
    force_fresh: bool = False,
) -> List[Dict]:
    """
    Filter, validate, and persist scraped articles.

    Steps:
    1. Reject garbage/non-news content via is_valid_article()
    2. Separate fresh articles (within MAX_ARTICLE_AGE_DAYS) from archived ones
    3. Bulk-upsert both groups to the database
    4. Return the current unposted queue for this state

    Args:
        articles: Raw scraped articles from scrape_councils()
        db: Database instance
        state_code: Two-letter state code (e.g. 'VIC')
        force_fresh: If True, bypass the staleness check

    Returns:
        List of unposted article dicts from the database
    """
    now = datetime.now()
    max_age = max_article_age_days()
    cutoff_date = now - timedelta(days=max_age)
    fresh_articles = []
    archived_articles = []

    # Every item left out is recorded with the rule that left it out, so
    # "what was not carried, and why" can be answered from the database.
    uncarried: List[Dict] = []
    valid_articles = []
    for a in articles:
        reason = invalid_reason(a)
        if reason is None:
            valid_articles.append(a)
        else:
            uncarried.append({**a.to_dict(), "reason": reason})
    rejected_count = len(articles) - len(valid_articles)
    if rejected_count > 0:
        print(f"  Rejected {rejected_count} articles as invalid garbage content.")

    dateless_by_council: Dict[str, int] = {}
    for article in valid_articles:
        is_fresh = False
        if force_fresh:
            is_fresh = True
        elif article.date is None:
            # No date — treat as fresh (first_seen_at governs downstream,
            # matching get_unposted_articles). Archiving these silently
            # stopped a council posting whenever its date_selector broke,
            # while every health signal stayed green.
            is_fresh = True
            dateless_by_council[article.council_id] = dateless_by_council.get(article.council_id, 0) + 1
        elif article.date:
            check_date = article.date
            check_cutoff = cutoff_date
            if check_date.tzinfo is not None and check_date.tzinfo.utcoffset(check_date) is not None:
                check_cutoff = datetime.now(check_date.tzinfo) - timedelta(days=max_age)
            is_fresh = check_date >= check_cutoff

        if is_fresh:
            fresh_articles.append(article)
        else:
            archived_articles.append(article)

    duplicate_titles: List[Dict] = []
    saved_fresh: List[Dict] = []

    fresh_data = [a.to_dict() for a in fresh_articles]
    new_fresh_count = db.add_articles_bulk(
        fresh_data, state_code, status='new',
        duplicate_titles=duplicate_titles, saved=saved_fresh)

    archived_data = [a.to_dict() for a in archived_articles]
    new_archived_count = db.add_articles_bulk(
        archived_data, state_code, status='archived',
        status_reason=f"already more than {max_age} days old when first seen",
        duplicate_titles=duplicate_titles)

    uncarried.extend({**a, "reason": "duplicate_title"} for a in duplicate_titles)
    db.record_uncarried(uncarried, state_code)

    # New stories queued, per council that returned anything: the number
    # that says whether a scraper is still producing news, which "items
    # found" cannot.
    saved_by_council: Dict[str, int] = {a.council_id: 0 for a in articles}
    for a in saved_fresh:
        saved_by_council[a['council_id']] = saved_by_council.get(a['council_id'], 0) + 1
    db.set_articles_saved(saved_by_council)

    total_found = len(articles)
    total_new_db = new_fresh_count + new_archived_count
    duplicates = total_found - total_new_db

    print(f"Processing Summary: Found {total_found} total")
    print(f"  - {new_fresh_count} new fresh articles (queued)")
    print(f"  - {new_archived_count} new archived articles (too old)")
    print(f"  - {duplicates} duplicates (already known)")
    if uncarried:
        by_reason: Dict[str, int] = {}
        for u in uncarried:
            by_reason[u['reason']] = by_reason.get(u['reason'], 0) + 1
        shown = ", ".join(f"{r} {n}" for r, n in sorted(by_reason.items()))
        print(f"  - {len(uncarried)} not carried ({shown})")
    if dateless_by_council:
        shown = ", ".join(f"{c}({n})" for c, n in sorted(dateless_by_council.items()))
        print(f"  ⚠️ Dateless articles (check date_selector for): {shown}")

    return db.get_unposted_articles(state_code, suppress_stale=not force_fresh)


def post_articles(
    articles: List[Dict],
    poster: BlueSkyPoster,
    db: Database,
    council_lookup: Dict[str, Dict],
    hashtags: List[str],
    council_hashtag_map: Dict[str, str],
    limit: int = 0,
    dry_run: bool = False,
    max_per_council: int = 5,
) -> None:
    """
    Post a list of articles to BlueSky.

    Applies per-council rate limiting (max_per_council), validates each article
    before posting, and marks permanently-rejected articles to prevent retry loops.

    Args:
        articles: Unposted article dicts from the database
        poster: Authenticated BlueSkyPoster instance
        db: Database instance
        council_lookup: Dict mapping council_id -> council config
        hashtags: Base state hashtags to include on every post
        council_hashtag_map: Dict mapping council_id -> canonical council hashtag
        limit: Total post cap for this run (0 = unlimited)
        dry_run: If True, print what would be posted without posting
        max_per_council: Maximum posts per council per run
    """
    if not articles:
        print("No articles to post")
        return

    print(f"Found {len(articles)} unposted articles")

    if limit > 0:
        articles = articles[:limit]
        print(f"Limiting to {limit} posts total")

    if dry_run:
        print("\nDry run - would post:")
        council_counts: Dict[str, int] = {}
        for article in articles:
            c_id = article['council_id']
            if council_counts.get(c_id, 0) >= max_per_council:
                continue
            council_counts[c_id] = council_counts.get(c_id, 0) + 1
            council_name = council_lookup.get(c_id, {}).get('name', c_id)
            print(f"  📰 {council_name}: {article['title']}")
        return

    if not poster.authenticate():
        print("Failed to authenticate with BlueSky")
        return

    posted_count = 0
    council_counts: Dict[str, int] = {}

    for article in articles:
        c_id = article['council_id']
        if council_counts.get(c_id, 0) >= max_per_council:
            print(f"  ⚠️ Skipping {article['title'][:30]}... (Max {max_per_council} posts reached for {c_id})")
            continue

        article_date = None
        if article.get('date'):
            d = article['date']
            if isinstance(d, datetime):
                article_date = d
            else:
                try:
                    article_date = date_parser.parse(str(d))
                except (ValueError, TypeError) as e:
                    print(f"Warning: Failed to parse date '{d}': {e}")

        reason = invalid_reason(article)
        if reason is not None:
            print(f"⚠️ Skipping invalid article (metadata/garbage): {article.get('title', 'Unknown')}")
            db.mark_as_rejected(article['url'], "REJECTED_VALIDATION", REASONS[reason])
            continue

        council_config = council_lookup.get(c_id, {})
        council_name = council_config.get('name', c_id)
        council_tag = council_hashtag_map.get(c_id)

        excerpt = article['excerpt']
        if council_config.get('skip_excerpt'):
            excerpt = None

        tags_for_post = list(hashtags) if hashtags else []
        if council_tag and council_tag not in tags_for_post:
            tags_for_post.append(council_tag)

        # Atomic claim so a concurrent posting process can't send the same
        # article; confirmed by mark_as_posted, rolled back by release_claim.
        if not db.claim_article(article['url']):
            print(f"  ⚠️ Skipping {article['title'][:30]}... (claimed by another process)")
            continue

        try:
            post_uri = poster.post_article(
                council_name,
                article['title'],
                article['url'],
                date=article_date,
                excerpt=excerpt,
                hashtags=tags_for_post,
                council_hashtag=council_tag,
                description_is_recurring=lambda d, _c=c_id: db.is_recurring_description(_c, d),
            )
        except TransientPostError as e:
            dead_lettered = db.release_claim(article['url'])
            if dead_lettered:
                print(f"❌ Dead-lettered after {db.MAX_POST_ATTEMPTS} attempts: {article['title'][:50]}")
            print(f"⚠️ Transient posting failure ({e}); stopping this batch — articles stay queued.")
            break

        if post_uri:
            db.mark_as_posted(article['url'], poster.handle,
                              getattr(poster, 'last_post_meta', None))
            posted_count += 1
            council_counts[c_id] = council_counts.get(c_id, 0) + 1
            print(f"✅ Posted: {article['title'][:50]}...")

            if DISCORD_LOGGING:
                try:
                    current_run.log_posted(1)
                except (AttributeError, KeyError, TypeError) as log_err:
                    print(f"Warning: Failed to log run post stats: {log_err}")

            if posted_count < len(articles):
                time.sleep(2)
        else:
            print(f"⚠️ Rejected: {article['title'][:30]}... (permanently skipping)")
            db.mark_as_rejected(article['url'], "REJECTED_POSTER_VALIDATION",
                                getattr(poster, 'last_reject_reason', None))

    print(f"\n✅ Posted {posted_count} articles")
