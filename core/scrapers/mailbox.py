"""A council whose news arrives by email (see core/mailbox.py)."""
from __future__ import annotations

import base64
import logging
import os
from typing import List, Optional

import requests

from ..exceptions import ScrapeError
from ..mailbox import base_domain, parse_mail, stories
from .base import BaseScraper, NewsArticle

logger = logging.getLogger(__name__)

DEFAULT_INBOX_URL = "https://councilnewswire.au/edge/inbox"
USER_AGENT = "LGNewsRoundupBot/1.0 (+https://councilnewswire.au/bot.html)"
MAX_PAGES = 30  # ten messages a page


class MailboxScraper(BaseScraper):
    """Stories from releases the council emails to the wire.

    Council settings: `news_url` is the council's news page, as for any
    council; its domain is where mail must come from and where links must
    lead. `email_domains` replaces that with a list when the council's mail
    or stories use another domain.
    """

    def __init__(self, council_id: str, council_name: str, news_url: str, email_domains: Optional[List[str]] = None, **kwargs):
        super().__init__(council_id, council_name, news_url, **kwargs)
        self.domains = [d.lower() for d in (email_domains or [base_domain(news_url)]) if d]

    def _messages(self, domain: str) -> List[dict]:
        token = os.environ.get("MAILBOX_TOKEN", "")
        if not token:
            raise ScrapeError(f"{self.council_id}: MAILBOX_TOKEN is not set")
        url = os.environ.get("MAILBOX_URL", DEFAULT_INBOX_URL)
        out: List[dict] = []
        after = 0
        for _ in range(MAX_PAGES):
            try:
                r = requests.get(url, params={"after": after, "domain": domain}, timeout=30,
                                 headers={"Authorization": f"Bearer {token}", "User-Agent": "council-news-bot mailbox"})
                r.raise_for_status()
                body = r.json()
            except (requests.RequestException, ValueError) as e:
                raise ScrapeError(f"{self.council_id}: mailbox read failed: {type(e).__name__}") from e
            page = body.get("messages") or []
            out.extend(page)
            if not page or not body.get("more"):
                break
            after = max(int(m.get("id") or 0) for m in page)
        return out

    def _redirect(self, url: str) -> Optional[str]:
        """Where a click-counting link points, without following it."""
        if not self.is_fetchable(url):
            return None
        try:
            r = requests.get(url, allow_redirects=False, timeout=20, stream=True, headers={"User-Agent": USER_AGENT})
            r.close()
        except requests.RequestException:
            return None
        return r.headers.get("Location") if 300 <= r.status_code < 400 else None

    def scrape(self) -> List[NewsArticle]:
        articles: List[NewsArticle] = []
        seen = set()
        held = 0
        for domain in self.domains:
            for m in self._messages(domain):
                try:
                    mail = parse_mail(base64.b64decode(m.get("raw_b64") or ""))
                except Exception as e:  # a message that cannot be read is skipped, not fatal
                    logger.warning(f"{self.council_id}: message {m.get('id')} unreadable: {type(e).__name__}")
                    continue
                if not mail.sender_domain:
                    held += 1
                    print(f"  Mailbox: message {m.get('id')} not used ({mail.reason or 'sender not verified'})")
                    continue
                for title, url in stories(mail, self.domains, self._redirect):
                    if url in seen:
                        continue
                    seen.add(url)
                    articles.append(self.create_article(title=title, url=url, date=mail.date))
        print(f"  Mailbox: {len(articles)} stories for {self.council_name}" + (f", {held} messages not used" if held else ""))
        return articles[: self.limit] if self.limit else articles
