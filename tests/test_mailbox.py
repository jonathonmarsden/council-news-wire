"""Media releases by email: who is believed, and what counts as a story."""
import base64
from email.message import EmailMessage

import pytest

from core.exceptions import ScrapeError
from core.mailbox import base_domain, host_in, parse_mail, resolve, stories, tidy_url
from core.scrapers.factory import ScraperFactory

DOMAINS = ["example-council.nsw.gov.au"]
PASS = "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass"


def message(html="", text="", sender="Media <media@example-council.nsw.gov.au>", auth=PASS,
            subject="Media release: New library opens", extra_auth=None) -> bytes:
    m = EmailMessage()
    if auth:
        m["Authentication-Results"] = auth
    if extra_auth:
        m["Authentication-Results"] = extra_auth
    m["From"] = sender
    m["To"] = "releases@councilnewswire.au"
    m["Subject"] = subject
    m["Date"] = "Mon, 21 Dec 2026 09:30:00 +1100"
    m.set_content(text or "See the release online.")
    if html:
        m.add_alternative(html, subtype="html")
    return m.as_bytes()


def no_redirects(url):
    return None


STORY = "https://www.example-council.nsw.gov.au/news/new-library-opens"


def test_headline_link_from_a_verified_council_is_a_story():
    mail = parse_mail(message(html=f'<a href="{STORY}?utm_source=mail">New library opens in the town centre</a>'))
    assert mail.sender_domain == "example-council.nsw.gov.au"
    assert stories(mail, DOMAINS, no_redirects) == [("New library opens in the town centre", STORY)]
    assert mail.date.year == 2026 and mail.date.tzinfo is None


@pytest.mark.parametrize("auth", [
    None,
    "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=fail",
    "mx.cloudflare.net; spf=pass; dkim=pass",
    "mail.attacker.example; spf=pass; dkim=pass; dmarc=pass",
])
def test_unverified_sender_gives_nothing(auth):
    mail = parse_mail(message(html=f'<a href="{STORY}">New library opens in the town centre</a>', auth=auth))
    assert mail.sender_domain is None and mail.reason
    assert stories(mail, DOMAINS, no_redirects) == []


def test_only_the_first_check_result_is_read():
    # The sender adds a passing result of their own under the real, failing one.
    raw = message(html=f'<a href="{STORY}">New library opens in the town centre</a>',
                  auth="mx.cloudflare.net; spf=fail; dkim=none; dmarc=fail", extra_auth=PASS)
    assert parse_mail(raw).sender_domain is None


def test_verified_stranger_cannot_post_for_a_council():
    mail = parse_mail(message(html=f'<a href="{STORY}">New library opens in the town centre</a>',
                              sender="someone@elsewhere.example"))
    assert mail.sender_domain == "elsewhere.example"
    assert stories(mail, DOMAINS, no_redirects) == []


def test_lookalike_domain_is_not_the_council():
    assert not host_in("example-council.nsw.gov.au.evil.example", DOMAINS)
    assert not host_in("notexample-council.nsw.gov.au", DOMAINS)
    assert host_in("news.example-council.nsw.gov.au", DOMAINS)


def test_link_to_another_site_is_not_a_story():
    mail = parse_mail(message(html='<a href="https://elsewhere.example/news/x">New library opens in the town centre</a>'))
    assert stories(mail, DOMAINS, no_redirects) == []


def test_two_from_addresses_are_refused():
    mail = parse_mail(message(html=f'<a href="{STORY}">New library opens in the town centre</a>',
                              sender="a@example-council.nsw.gov.au, b@elsewhere.example"))
    assert mail.sender_domain is None


def test_click_counting_link_is_followed_to_the_council_only():
    asked = []

    def head(url):
        asked.append(url)
        return {"https://clicks.mailer.example/t/1": "https://clicks.mailer.example/t/2",
                "https://clicks.mailer.example/t/2": STORY + "?mc_cid=abc&page=2"}.get(url)

    mail = parse_mail(message(html='<a href="https://clicks.mailer.example/t/1">New library opens in the town centre</a>'))
    assert stories(mail, DOMAINS, head) == [("New library opens in the town centre", STORY + "?page=2")]
    assert all("example-council" not in u for u in asked)  # the council's site is never asked


def test_redirect_loop_ends():
    assert resolve("https://a.example/1", DOMAINS, lambda u: "https://a.example/1") is None


def test_footer_links_and_home_page_are_ignored():
    html = f'''
      <a href="https://www.example-council.nsw.gov.au/">Example Council</a>
      <a href="https://www.example-council.nsw.gov.au/unsubscribe?id=1">Unsubscribe from this list</a>
      <a href="https://www.example-council.nsw.gov.au/contact">Contact us</a>
      <a href="{STORY}">New library opens in the town centre</a>
      <a href="https://www.example-council.nsw.gov.au/news/survey">Have your say in the community survey on parks</a>'''
    got = stories(parse_mail(message(html=html)), DOMAINS, no_redirects)
    assert [u for _, u in got] == [STORY, "https://www.example-council.nsw.gov.au/news/survey"]


def test_single_read_more_link_takes_the_subject():
    mail = parse_mail(message(html=f'<p>The new library opens Monday.</p><a href="{STORY}">Read more</a>',
                              subject="FW: New library opens Monday"))
    assert stories(mail, DOMAINS, no_redirects) == [("New library opens Monday", STORY)]


def test_several_read_more_links_give_nothing():
    html = f'<a href="{STORY}">Read more</a> <a href="{STORY}-2">Read more</a>'
    assert stories(parse_mail(message(html=html)), DOMAINS, no_redirects) == []


def test_plain_text_release_with_one_link():
    mail = parse_mail(message(text=f"The new library opens Monday.\nFull story: {STORY}.\n", subject="New library opens Monday"))
    assert stories(mail, DOMAINS, no_redirects) == [("New library opens Monday", STORY)]


def test_garbage_does_not_raise():
    mail = parse_mail(b"\xff\xfe not a message at all")
    assert mail.sender_domain is None and mail.links == []


def test_tidy_and_base_domain():
    assert tidy_url("https://x.example/a?utm_source=m&id=3#top") == "https://x.example/a?id=3"
    assert base_domain("https://www.Example-Council.nsw.gov.au/News") == "example-council.nsw.gov.au"


COUNCIL = {"id": "example", "name": "Example Council", "scraper": "email_scraper",
           "news_url": "https://www.example-council.nsw.gov.au/news"}


def test_scraper_needs_its_token(monkeypatch):
    monkeypatch.delenv("MAILBOX_TOKEN", raising=False)
    with pytest.raises(ScrapeError):
        ScraperFactory.create_scraper(dict(COUNCIL)).scrape()


def test_scraper_reads_pages_and_builds_articles(monkeypatch):
    monkeypatch.setenv("MAILBOX_TOKEN", "t")
    good = message(html=f'<a href="{STORY}">New library opens in the town centre</a>')
    bad = message(html=f'<a href="{STORY}-fake">A story the council never published at all</a>', auth=None)
    pages = [{"messages": [{"id": 1, "raw_b64": base64.b64encode(good).decode()}], "more": True},
             {"messages": [{"id": 2, "raw_b64": base64.b64encode(bad).decode()},
                           {"id": 3, "raw_b64": base64.b64encode(good).decode()}], "more": False}]
    calls = []

    class Reply:
        def __init__(self, body): self.body = body
        def raise_for_status(self): pass
        def json(self): return self.body

    def fake_get(url, params=None, headers=None, **kw):
        calls.append((url, dict(params), headers["Authorization"]))
        return Reply(pages[len(calls) - 1])

    monkeypatch.setattr("core.scrapers.mailbox.requests.get", fake_get)
    arts = ScraperFactory.create_scraper(dict(COUNCIL)).scrape()
    assert [(a.title, a.url) for a in arts] == [("New library opens in the town centre", STORY)]
    assert calls[0] == ("https://councilnewswire.au/edge/inbox", {"after": 0, "domain": "example-council.nsw.gov.au"}, "Bearer t")
    assert calls[1][1]["after"] == 1
