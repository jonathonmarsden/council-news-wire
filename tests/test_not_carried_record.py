"""Every item left out is recorded with the rule that left it out.

The November 2026 review found four rules dropping items with no trace, so
nobody could say what had been left out or notice a rule dropping real
stories. These tests pin the record.
"""
from datetime import datetime, timedelta

from core.models import Article, ScraperStats, UncarriedItem
from core.processing import post_articles, process_articles
from core.scrapers.base import NewsArticle
from core.validator import REASONS, invalid_reason, is_valid_article


def item(title, url, council="testville", date=None):
    return NewsArticle(council_id=council, council_name="Testville", title=title,
                       url=url, date=date or datetime.now())


def uncarried(db):
    with db.get_session() as s:
        return {u.url: u for u in s.query(UncarriedItem).all()}


def test_every_title_rule_has_a_published_reason():
    cases = {
        "": "title_missing", "Hi": "title_too_short", "2026-27": "title_numeric",
        "Contact Us": "title_navigation",
        "Posted 04 December 2025": "title_metadata",
        "© 2025 Shire of Example": "title_copyright", "Untitled": "title_placeholder",
    }
    for title, reason in cases.items():
        assert invalid_reason({"title": title}) == reason
        assert reason in REASONS
        assert is_valid_article({"title": title}) is False
    assert invalid_reason({"title": "Council approves new park"}) is None


def test_headlines_starting_with_a_number_are_carried():
    """The seven real stories the old number-and-road rule stopped in its
    first two recorded days. It never stopped an address."""
    for title in (
        "2026 Old Vasse Road construction",
        "2026 Street Stall Applications",
        "2026 Road Resealing Program",
        "40km/h Initiative to Improve Road Safety Across Perth's Inner-City",
        "2026/27 Road Resealing Program Underway",
        "2027 Street Stall Bookings Open Monday 9 November 2026",
        "2026/2027 budget prioritises roads, recreation and enhanced amenity",
        "5 road closures this weekend",
    ):
        assert invalid_reason({"title": title}) is None


def test_invalid_title_is_recorded_not_stored(db):
    process_articles([item("Contact Us", "https://x.gov.au/"),
                      item("Council approves new park", "https://x.gov.au/news/1")], db, "VIC")
    rows = uncarried(db)
    assert list(rows) == ["https://x.gov.au/"]
    assert rows["https://x.gov.au/"].reason == "title_navigation"
    assert rows["https://x.gov.au/"].council_id == "testville"
    with db.get_session() as s:
        assert [a.url for a in s.query(Article).all()] == ["https://x.gov.au/news/1"]


def test_repeat_sighting_updates_one_row(db):
    for _ in range(3):
        process_articles([item("Read more", "https://x.gov.au/more")], db, "VIC")
    rows = uncarried(db)
    assert len(rows) == 1
    assert rows["https://x.gov.au/more"].seen_count == 3


def test_repeated_headline_is_recorded(db):
    process_articles([item("Notice of Council Meeting", "https://x.gov.au/n/1")], db, "VIC")
    process_articles([item("Notice of Council Meeting", "https://x.gov.au/n/2")], db, "VIC")
    rows = uncarried(db)
    assert rows["https://x.gov.au/n/2"].reason == "duplicate_title"
    assert rows["https://x.gov.au/n/2"].title == "Notice of Council Meeting"


def test_archived_story_says_why(db):
    old = datetime.now() - timedelta(days=30)
    process_articles([item("Old news about the pool", "https://x.gov.au/n/old", date=old)], db, "VIC")
    with db.get_session() as s:
        a = s.query(Article).one()
        assert a.status == "archived"
        assert "7 days old when first seen" in a.status_reason


def test_fresh_story_has_no_reason(db):
    process_articles([item("Council approves new park", "https://x.gov.au/news/1")], db, "VIC")
    with db.get_session() as s:
        assert s.query(Article).one().status_reason is None


def test_suppressed_story_says_why(db):
    db.add_articles_bulk([{"url": "https://x.gov.au/n/1", "council_id": "testville",
                           "title": "Queued too long to post",
                           "date": datetime.now() - timedelta(days=20), "excerpt": "e"}], "VIC")
    assert db.get_unposted_articles("VIC") == []
    with db.get_session() as s:
        a = s.query(Article).one()
        assert a.status == "suppressed_too_old"
        assert "days old" in a.status_reason


def test_poster_rejection_reason_is_stored(db):
    class RefusingPoster:
        handle = "test.bsky.social"
        last_reject_reason = "URL contains forbidden substring"

        def authenticate(self):
            return True

        def post_article(self, *a, **k):
            return None

    process_articles([item("Login changes for ratepayers", "https://x.gov.au/news/login-changes")], db, "VIC")
    post_articles(db.get_unposted_articles("VIC"), RefusingPoster(), db, {}, ["#Test"], {})
    with db.get_session() as s:
        a = s.query(Article).one()
        assert a.status == "rejected"
        assert a.status_reason == "URL contains forbidden substring"


def test_saved_count_is_written_to_the_scrape_row(db):
    """'Found 2' with nothing new must be distinguishable from 'found 2, 1 new'."""
    db.log_scraper_run("testville", 2, "ok", 10)
    process_articles([item("Council approves new park", "https://x.gov.au/news/1"),
                      item("Contact Us", "https://x.gov.au/")], db, "VIC")
    with db.get_session() as s:
        assert s.query(ScraperStats).one().articles_saved == 1
    db.log_scraper_run("testville", 2, "ok", 10)
    process_articles([item("Council approves new park", "https://x.gov.au/news/1"),
                      item("Contact Us", "https://x.gov.au/")], db, "VIC")
    with db.get_session() as s:
        assert [r.articles_saved for r in s.query(ScraperStats).order_by(ScraperStats.id)] == [1, 0]


def test_ledger_summarises_what_was_left_out(db):
    from scripts.monitoring.coverage_ledger import not_carried, render_not_carried
    old = datetime.now() - timedelta(days=30)
    process_articles([item("Contact Us", "https://x.gov.au/"),
                      item("Old news about the pool", "https://x.gov.au/n/old", date=old)], db, "VIC")
    nc = not_carried(db, datetime.utcnow() + timedelta(minutes=1))
    assert nc["by_reason"] == {"title_navigation": 1, "archived": 1}
    assert "testville 1" in render_not_carried(nc)
