"""A page that only loads Incapsula's script is not a refusal."""

from core.scrapers.base import BaseScraper

SCRIPT = '<script src="/_Incapsula_Resource?SWJIYLWA=abc&ns=2&cb=1" async></script>'


def test_full_page_with_the_script_is_kept():
    page = "<html><body>" + "<article><h3>Story</h3></article>" * 400 + SCRIPT + "</body></html>"
    assert len(page) > 10000
    assert BaseScraper._incapsula_block(page) is False


def test_short_challenge_page_is_a_refusal():
    page = '<html><head><meta name="robots" content="noindex"></head><body><iframe src="/_Incapsula_Resource?CWUDNSAI=9"></iframe></body></html>'
    assert BaseScraper._incapsula_block(page) is True


def test_incident_page_is_a_refusal_at_any_length():
    page = "<html><body>Request unsuccessful. Incapsula incident ID: 1-2-3" + " " * 20000 + "</body></html>"
    assert BaseScraper._incapsula_block(page) is True


def test_ordinary_page_is_kept():
    assert BaseScraper._incapsula_block("<html><body><p>News</p></body></html>") is False
