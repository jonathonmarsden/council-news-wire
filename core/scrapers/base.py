"""
Base scraper class for council news pages.

Provides common functionality for scraping news articles from Victorian council websites.
"""

from __future__ import annotations

import re
import subprocess
import time
import html
from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import datetime, timedelta
from email.utils import parsedate_to_datetime
from typing import List, Optional, Dict, Any, Callable
from urllib.parse import urljoin, quote

import requests
from bs4 import BeautifulSoup, Comment
from dateutil import parser as date_parser

from core.exceptions import ScrapeError
from core.utils import get_logger, repair_entities

logger = get_logger(__name__)


# A date printed in an article's body, e.g. "30 July 2026". Deliberately
# demands day + month name + 4-digit year so it cannot match a bare year or a
# fragment, which the fuzzy parser would otherwise complete from today.
_BODY_DATE = re.compile(
    r'\b(\d{1,2}\s+(?:January|February|March|April|May|June|July|August|'
    r'September|October|November|December)\s+\d{4})\b', re.IGNORECASE)


_MONTH_WORD = re.compile(
    r'jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|'
    r'sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?', re.IGNORECASE)


# Tags that end a line on the page. Text either side of one is two separate
# pieces of writing, however the markup is laid out.
_LINE_BREAKING = frozenset({
    "address", "article", "aside", "blockquote", "br", "dd", "div", "dl", "dt",
    "figcaption", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr",
    "li", "ol", "p", "section", "table", "td", "th", "tr", "ul",
})


def element_text(element) -> str:
    """The text of an element as a reader sees it, on one line.

    ``get_text(strip=True)`` joins every piece of text with nothing between,
    so a teaser marked up as ``MEDIA RELEASE<br>Date: 23 December<p>Council
    appoints...`` comes out as "MEDIA RELEASEDate: 23 DecemberCouncil
    appoints...". A space belongs wherever the page starts a new line (a
    ``<br>`` or a block such as ``<p>``), and nowhere else: text split only
    by inline markup (``<b>C</b>ouncil``) is one word and stays one.
    """
    if element is None:
        return ""
    if isinstance(element, str):
        return " ".join(element.split())
    pieces: List[str] = []

    def walk(node) -> None:
        for child in getattr(node, "children", []):
            if isinstance(child, Comment):
                continue
            if isinstance(child, str):
                pieces.append(child)
                continue
            breaks = (child.name or "").lower() in _LINE_BREAKING
            if breaks:
                pieces.append(" ")
            walk(child)
            if breaks:
                pieces.append(" ")

    walk(element)
    return " ".join("".join(pieces).split())


def _resolve_missing_year(parsed: Optional[datetime], raw: str) -> Optional[datetime]:
    """Roll a year-less date back when the assumed year puts it in the future.

    Councils often print "16 December" with no year. dateutil fills the gap
    with the CURRENT year, so a December 2025 story scraped in August 2026
    becomes December 2026 - dated in the future, permanently rejected by the
    freshness filter. 66 articles were stuck this way, almost all stamped
    November or December.

    Only applies when the source text carries no 4-digit year, so a council
    genuinely announcing a future event ("Australia Day 2027") is untouched. A
    small tolerance allows for clock skew and same-day publishing.
    """
    if parsed is None or re.search(r'\b\d{4}\b', raw or ''):
        return parsed
    if parsed > datetime.now() + timedelta(days=1):
        try:
            return parsed.replace(year=parsed.year - 1)
        except ValueError:      # 29 February in a non-leap year
            return parsed.replace(year=parsed.year - 1, day=28)
    return parsed


def _naive(parsed: Optional[datetime]) -> Optional[datetime]:
    """Strip the timezone, converting to local time first.

    Freshness comparisons and the DateTime column are both naive, so an aware
    datetime raises "can't compare offset-naive and offset-aware datetimes" and
    the article ends up with no usable date - the fault that left NT with 16
    dateless and 9 future-dated rows stuck in the queue. RSS feeds routinely
    carry an offset (RFC-822 "Fri, 31 Jul 2026 00:00:00 +1000"), so every
    parse path has to normalise, not just the ISO one.
    """
    if parsed is not None and parsed.tzinfo is not None:
        return parsed.astimezone().replace(tzinfo=None)
    return parsed

try:
    from curl_cffi import requests as curl_requests
    CURL_CFFI_AVAILABLE = True
except ImportError:
    CURL_CFFI_AVAILABLE = False

try:
    import cloudscraper
    CLOUDSCRAPER_AVAILABLE = True
except ImportError:
    CLOUDSCRAPER_AVAILABLE = False


# Zero-width space, word joiner and byte-order mark. The zero-width joiner
# and non-joiner are left alone: emoji sequences and some scripts need them.
_ZERO_WIDTH = {0x200B: None, 0x2060: None, 0xFEFF: None}


@dataclass
class NewsArticle:
    """Represents a news article from a council website."""
    
    council_id: str
    council_name: str
    title: str
    url: str
    date: Optional[datetime] = None
    excerpt: Optional[str] = None
    
    def __post_init__(self):
        """Sanitize fields after initialization."""
        # Zero-width characters pasted into a headline by a CMS editor are
        # invisible but end up in the post and break title matching
        # (City of Marion, December 2026).
        if self.title:
            self.title = self.title.translate(_ZERO_WIDTH).strip()
        # Ensure URL is ASCII-safe (fix mojibake like smart quotes or em-dashes)
        if self.url:
             # Safe characters include common URL symbols. 
             # We want to encode ONLY non-ascii mostly.
             try:
                 self.url = quote(self.url, safe=":/?#=&%") # % mostly for already encoded things
             except Exception as e:
                 logger.error(f"Failed to sanitize URL '{self.url[:50]}...': {e}")
                 # Fallback: simple ascii strip as last resort? 
                 # Or just leave it and let the DB choke? 
                 # Let's leave it but we've logged it.

    @property
    def unique_id(self) -> str:
        """Generate a unique identifier for this article."""
        return self.url
    
    def to_dict(self) -> dict:
        """Convert to dictionary for JSON serialization."""
        return {
            'council_id': self.council_id,
            'council_name': self.council_name,
            'title': self.title,
            'url': self.url,
            'date': self.date.isoformat() if self.date else None,
            'excerpt': self.excerpt
        }


class BaseScraper(ABC):
    """Base class for council news scrapers."""
    
    # Common headers to mimic a browser
    # Note: Using 'gzip, deflate' only - 'br' (brotli) requires extra library
    HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-AU,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate',
        'Connection': 'keep-alive',
        'Upgrade-Insecure-Requests': '1',
    }
    
    def __init__(self, council_id: str, council_name: str, news_url: str, use_curl: bool = False, use_cloudscraper: bool = False, mobile_mode: bool = False, limit: Optional[int] = None, proxy: Optional[str] = None, impersonate: str = "chrome124", **kwargs):
        """
        Initialize the scraper.
        
        Args:
            council_id: Unique identifier for the council (kebab-case)
            council_name: Human-readable council name
            news_url: URL of the council's news page
            use_curl: Whether to use curl for WAF bypass
            use_cloudscraper: Whether to use cloudscraper for Cloudflare bypass
            mobile_mode: Whether to impersonate a mobile device (iPhone)
            limit: Maximum number of articles to scrape
            proxy: Proxy URL (e.g. http://user:pass@host:port)
            impersonate: Browser to impersonate when using curl (e.g. chrome110, safari15_5)
            **kwargs: Additional arguments ignored by base class
        """
        self.council_id = council_id
        self.council_name = council_name
        self.news_url = news_url
        self.use_curl = use_curl
        self.use_cloudscraper = use_cloudscraper
        self.mobile_mode = mobile_mode
        self.limit = limit
        self.proxy = proxy
        self.impersonate = impersonate
        self.verify_ssl = kwargs.pop('verify_ssl', True)

        # Opt-in per council: when the listing carries no date, fetch the
        # article's own page to find one. Off by default because it costs one
        # extra request per new article - worth it for the ~40 councils whose
        # listings omit dates entirely, wasteful everywhere else.
        self.fetch_date_from_article = kwargs.pop('fetch_date_from_article', False)

        # Opt-in per council, for pages that are a list of links to files
        # (a newsletter archive of PDFs) with no dates on the page: ask the
        # server when each file was last changed and use that as the date.
        # An item whose date cannot be found is dropped, because an undated
        # item counts as new and a long archive would all be posted at once.
        self.date_from_file_header = kwargs.pop('date_from_file_header', False)

        # Put in front of a title that is only a period, such as
        # "Oct / Nov 2026", so the post says what the link is.
        self.bare_title_prefix = kwargs.pop('bare_title_prefix', None)

        self.session = requests.Session()
        self.session.headers.update(self.HEADERS)
        self.session.verify = self.verify_ssl

        # Honest-crawler mode: councils that allowlist the bot get an
        # identifiable User-Agent pointing at the public crawler page,
        # instead of a browser UA. Set "user_agent" in the council config
        # (pair with use_curl: false — the curl_cffi path impersonates a
        # browser and ignores this header).
        self.custom_user_agent = kwargs.pop('user_agent', None)
        if self.custom_user_agent:
            self.session.headers['User-Agent'] = self.custom_user_agent
        
        if self.use_cloudscraper and CLOUDSCRAPER_AVAILABLE:
            self.scraper = cloudscraper.create_scraper()
        else:
            self.scraper = None
        
        # Don't set proxies immediately - we'll try direct first in fetch_page
        # unless we decide otherwise later.

    def _retry(self, fn: Callable[[], Optional[str]], max_attempts: int = 3, base_delay: float = 2.0) -> Optional[str]:
        """
        Call fn() up to max_attempts times, with exponential backoff on None/exception.

        Delays: 2s, 4s (base_delay * 2^attempt). Returns the first non-None result,
        or None if all attempts fail.
        """
        for attempt in range(max_attempts):
            try:
                result = fn()
                if result is not None:
                    return result
            except Exception as e:
                logger.warning(f"Attempt {attempt + 1}/{max_attempts} raised {type(e).__name__}: {e}")
            if attempt < max_attempts - 1:
                delay = base_delay * (2 ** attempt)
                logger.debug(f"Retrying in {delay:.0f}s (attempt {attempt + 1}/{max_attempts})")
                time.sleep(delay)
        return None

    # Wall-clock budget per council scrape. One council fetching 10 detail
    # pages through the full retry stack could hold a worker thread ~17 min;
    # only the cron container timeout bounded it. The budget starts at the
    # listing fetch (fetch_page_or_raise) and makes later fetches no-ops.
    MAX_COUNCIL_SECONDS = 300

    def fetch_page(self, url: str) -> Optional[str]:
        """
        Fetch a web page, handling WAF protection if needed.

        Args:
            url: URL to fetch

        Returns:
            HTML content as string, or None if fetch failed
        """
        deadline = getattr(self, '_scrape_deadline', None)
        if deadline is not None and time.monotonic() > deadline:
            logger.warning(f"{self.council_id}: per-council time budget exhausted; skipping {url}")
            return None

        if not self.is_fetchable(url):
            logger.warning(f"{self.council_id}: refusing non-public or non-web address {url[:200]}")
            return None

        # If proxy is configured, we MUST use it to protect IP reputation.
        if self.proxy:
            # Configure requests session
            self.session.proxies = {
                'http': self.proxy,
                'https': self.proxy
            }

            if self.use_cloudscraper and CLOUDSCRAPER_AVAILABLE:
                return self._retry(lambda: self._fetch_with_cloudscraper(url))

            if self.use_curl:
                return self._fetch_with_curl(url, use_proxy=True)

            return self._retry(lambda: self._fetch_with_requests(url))

        # No proxy - direct connection
        self.session.proxies = {}

        if self.use_cloudscraper and CLOUDSCRAPER_AVAILABLE:
            return self._retry(lambda: self._fetch_with_cloudscraper(url))

        if self.use_curl:
            return self._fetch_with_curl(url, use_proxy=False)

        return self._retry(lambda: self._fetch_with_requests(url))
    
    def fetch_page_or_raise(self, url: str) -> str:
        """
        Fetch a page, raising ScrapeError when every attempt fails.

        Use this for the primary listing fetch so network/WAF failures count
        as scrape FAILURES (record_failure / 5-failure circuit breaker),
        distinct from a successful fetch that matches zero articles (the
        empty-run breaker). Per-article detail fetches should keep using
        fetch_page() so one bad article doesn't fail the whole council.
        """
        # The primary listing fetch marks the start of this council's scrape
        self._scrape_deadline = time.monotonic() + self.MAX_COUNCIL_SECONDS
        content = self.fetch_page(url)
        if content is None:
            raise ScrapeError(f"{self.council_id}: fetch failed for {url}")
        return content

    def _fetch_with_cloudscraper(self, url: str) -> Optional[str]:
        """Fetch a URL using cloudscraper to bypass Cloudflare."""
        if not CLOUDSCRAPER_AVAILABLE:
            logger.warning("Cloudscraper not available")
            return None
            
        try:
            logger.info(f"Using cloudscraper for {url}")
            # Use self.scraper if available (created in init)
            scraper = self.scraper if self.scraper else cloudscraper.create_scraper()
            
            proxies = None
            if self.proxy:
                 proxies = {'http': self.proxy, 'https': self.proxy}
            
            response = scraper.get(url, proxies=proxies, timeout=30)
            response.raise_for_status()
            return self._decode_response(response)
        except Exception as e:
            logger.error(f"Cloudscraper error for {url}: {e}")
            return None

    @staticmethod
    def _decode_response(response) -> str:
        """
        Decode a requests/cloudscraper response with a sane charset.

        When a server omits charset in Content-Type, requests falls back to
        ISO-8859-1, turning UTF-8 punctuation into mojibake (â€™ etc.) that
        gets stored and posted. Prefer the sniffed encoding in that case —
        this is the ingest-side fix for the fix_mojibake_posts.py symptom.
        """
        content_type = response.headers.get('content-type', '').lower()
        if 'charset' not in content_type:
            response.encoding = response.apparent_encoding or 'utf-8'
        return response.text

    def _fetch_with_requests(self, url: str) -> Optional[str]:
        """Fetch page using requests library."""
        try:
            # self.session.proxies is already set in fetch_page
            response = self.session.get(url, timeout=30, allow_redirects=True)
            response.raise_for_status()
            return self._decode_response(response)
        except requests.RequestException as e:
            logger.warning(f"Error fetching {url}: {e}")
            return None
    
    @staticmethod
    def _incapsula_block(text: str) -> bool:
        """True when the page is Incapsula's refusal, not the site's own page.

        Every page of a site behind Incapsula loads a script named
        /_Incapsula_Resource, so the name alone says nothing: counting it as a
        refusal threw away whole news pages. The refusal itself is a page of
        about a thousand characters.
        """
        if "Request unsuccessful" in text:
            return True
        return "Incapsula" in text and len(text) < 10000

    def _fetch_with_curl(self, url: str, use_proxy: bool = False) -> Optional[str]:
        """Fetch page using curl for WAF bypass."""
        logger.debug(f"Fetching with curl (Proxy: {use_proxy}): {url}")
        
        if CURL_CFFI_AVAILABLE:
            try:
                proxies = None
                if use_proxy and self.proxy:
                    proxies = {"http": self.proxy, "https": self.proxy}
                
                # Use configured impersonation
                impersonate = self.impersonate
                
                response = curl_requests.get(
                    url, 
                    impersonate=impersonate, 
                    proxies=proxies, 
                    timeout=60
                )
                
                if response.status_code == 200:
                    # Check for Incapsula or Cloudflare block
                    r_text = response.text
                    if self._incapsula_block(r_text):
                        logger.warning("curl_cffi blocked by Incapsula")
                        return None
                    
                    lower_text = r_text.lower()
                    # Only strong, block-page-specific indicators. "ray id:" and
                    # "please wait..." matched anywhere discarded legitimate pages
                    # (any Cloudflare-proxied footer / loading widget) as blocked.
                    block_indicators = [
                        "<title>just a moment...</title>",
                        "<title>attention required! | cloudflare</title>",
                        "cf-error-details",
                    ]

                    # Only flag as blocked if we see strong indicators
                    if ("error code:" in lower_text and "cloudflare" in lower_text) or \
                       any(ind in lower_text for ind in block_indicators):
                         logger.warning(f"curl_cffi blocked by Cloudflare (Content detection)")
                         return None

                    logger.debug(f"curl_cffi success, length: {len(r_text)}")
                    return r_text
                else:
                    logger.warning(f"curl_cffi failed with status {response.status_code}")
            except Exception as e:
                logger.debug(f"curl_cffi exception: {e}")
                # Fallback to subprocess curl if curl_cffi fails
        
        try:
            # Try simple curl first (often works better than spoofed headers for Akamai)
            cmd = [
                'curl', '-s', '-L',
                '--proto', '=http,https', '--proto-redir', '=http,https',
                # '-A', self.HEADERS['User-Agent'],
                # '-H', f"Accept: {self.HEADERS['Accept']}",
                # '-H', f"Accept-Language: {self.HEADERS['Accept-Language']}",
                '--connect-timeout', '30',
                '--max-time', '60'
            ]
            
            if self.mobile_mode:
                cmd.extend([
                    '-A', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
                    '--http1.1'
                ])
            
            if use_proxy and self.proxy:
                cmd.extend(['--proxy', self.proxy])
                
            cmd.extend(['--', url])
            
            # No text=True: that decodes with the LOCALE encoding and can
            # raise UnicodeDecodeError on UTF-8 pages. Decode explicitly.
            result = subprocess.run(
                cmd,
                capture_output=True,
                timeout=90
            )
            if result.returncode == 0 and result.stdout:
                stdout_text = result.stdout.decode('utf-8', errors='replace')
                # Same strong indicators as the curl_cffi branch — a bare
                # "cloudflare" match rejected any page with a
                # cdnjs.cloudflare.com script tag.
                lower_stdout = stdout_text.lower()
                if ("error code:" in lower_stdout and "cloudflare" in lower_stdout) or \
                   "<title>just a moment...</title>" in lower_stdout or \
                   "<title>attention required! | cloudflare</title>" in lower_stdout or \
                   "cf-error-details" in lower_stdout or \
                   "access denied" in lower_stdout:
                    logger.warning(f"Curl blocked by Cloudflare/WAF")
                    return None

                logger.debug(f"Curl success, length: {len(stdout_text)}")
                if len(stdout_text) < 1000:
                    logger.debug(f"Short content: {stdout_text[:200]}...")
                return stdout_text
            logger.warning(f"Curl error for {url}: {result.stderr.decode('utf-8', errors='replace')}")
            return None
        except subprocess.TimeoutExpired:
            logger.warning(f"Curl timeout for {url}")
            return None
        except Exception as e:
            logger.error(f"Curl exception for {url}: {e}")
            return None
    
    @staticmethod
    def is_fetchable(url: str) -> bool:
        """True only for http(s) addresses on the public internet.

        Links come from council pages, so a compromised page could list a
        "story" at file://, gopher:// or an address inside the network this
        runs on. Those are never fetched. (Redirects are followed by the HTTP
        client; the curl fallback is limited to http and https on every hop.)
        """
        from core.link_card import _public_http_url
        return _public_http_url(url)

    def file_modified_date(self, url: str) -> Optional[datetime]:
        """When the server says the file at `url` was last changed, if it says."""
        if not self.is_fetchable(url):
            return None
        try:
            response = self.session.head(url, timeout=20, allow_redirects=True)
            if response.status_code != 200:
                return None
            header = response.headers.get('Last-Modified')
            return _naive(parsedate_to_datetime(header)) if header else None
        except Exception as e:
            logger.warning("%s: no file date for %s: %s", self.council_id, url, e)
            return None

    def is_bare_period_title(self, title: str) -> bool:
        """True for a title made only of months, years and punctuation."""
        words = re.findall(r'[A-Za-z]+', title or '')
        return bool(words) and all(_MONTH_WORD.fullmatch(w) for w in words)

    def parse_html(self, html: str) -> BeautifulSoup:
        """Parse HTML content into BeautifulSoup object, without its comments.

        A Comment is a NavigableString, so any code that walks children and
        reads `.string` picks comment text up as content. Bayside's Drupal
        site shipped with Twig debugging on (132 "<!-- THEME DEBUG -->"
        blocks per page), and every title came out as 400+ characters of
        "THEME DEBUG THEME HOOK: 'field' FILE NAME SUGGESTIONS" - rejected,
        so the council posted nothing for four months. Comments are never
        content; drop them before anything reads the tree.
        """
        soup = BeautifulSoup(html, 'html.parser')
        for comment in soup.find_all(string=lambda s: isinstance(s, Comment)):
            comment.extract()
        return soup
    
    def make_absolute_url(self, url: str) -> str:
        """Convert relative URL to absolute URL."""
        if url.startswith('http'):
            return url
        return urljoin(self.news_url, url)
    
    def parse_date(self, date_str: str) -> Optional[datetime]:
        """
        Parse a date string into a datetime object.
        
        Handles various formats:
        - "28 Nov 2025"
        - "28 November 2025"
        - "Thu 28 Nov 2025"
        - "Published 28 Nov 2025"
        - "Updated Wed 26 Nov 2025"
        """
        if not date_str:
            return None

        # Clean up common prefixes
        date_str = re.sub(r'^(Published|Updated|Posted|Last updated|News|Media Release)( on)?[:\s/|-]*', '', date_str, flags=re.IGNORECASE)
        # Decorative separators between date parts ("Oct 29 | 2026" on
        # Central Highlands TAS) are not part of any date format.
        date_str = re.sub(r'\s*\|\s*', ' ', date_str).strip()

        # Relative dates. Without this, "2 days ago" reached the fuzzy parser
        # and became day 2 of the current month.
        lower = date_str.lower()
        if lower in ('today', 'just now', 'now'):
            return datetime.now()
        if lower == 'yesterday':
            return datetime.now() - timedelta(days=1)
        # A bare year ("2026") strict-parses to today's month/day — a
        # fabricated date. Refuse it.
        if re.fullmatch(r'\d{4}', date_str):
            return None

        rel = re.match(r'^(?:about\s+)?(\d+)\s+(minute|hour|day|week|month)s?\s+ago$', lower)
        if rel:
            qty = int(rel.group(1))
            unit = rel.group(2)
            deltas = {'minute': timedelta(minutes=qty), 'hour': timedelta(hours=qty),
                      'day': timedelta(days=qty), 'week': timedelta(weeks=qty),
                      'month': timedelta(days=30 * qty)}
            return datetime.now() - deltas[unit]

        # ISO-8601 (e.g. "2026-06-12T08:13:03+00:00" or "2026-06-12") is
        # unambiguous — parsing it with dayfirst=True swaps day/month for days
        # 1-12. Detect a leading YYYY-MM-DD and parse without dayfirst.
        if re.match(r'^\d{4}-\d{2}-\d{2}', date_str):
            try:
                return _naive(date_parser.parse(date_str))
            except (ValueError, TypeError):
                pass

        try:
            return _naive(_resolve_missing_year(
                date_parser.parse(date_str, dayfirst=True), date_str))
        except (ValueError, TypeError):
            # Fuzzy parsing fills missing components from TODAY, fabricating
            # near-now dates from junk like "3 min read" (which then passes
            # the 7-day freshness filter). Only allow it when the text
            # plausibly contains a full day+month(+year) date, or a
            # month-name + year (PDF newsletter titles like
            # "Newsletter October 2025" — junk lacks the 4-digit year).
            if re.search(r'\d{1,2}[\s/.\-]+[A-Za-z0-9]+[\s/.\-]+\d{2,4}', date_str) or \
               re.search(r'(?i)\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{4}\b', date_str):
                try:
                    return _naive(_resolve_missing_year(
                        date_parser.parse(date_str, dayfirst=True, fuzzy=True), date_str))
                except (ValueError, TypeError):
                    return None
            return None
    
    def clean_text(self, text: str) -> str:
        """Clean and normalize text content."""
        if text is None:
            return ""
            
        if not isinstance(text, str):
            return str(text)

        # 1. Unescape HTML entities first (handles &lt;p&gt; -> <p>), repairing
        #    the semicolon-less ones the LGA SA platform emits ("&rsquo s")
        text = repair_entities(text)

        # 2. Remove HTML tags
        text = re.sub(r'<[^>]+>', ' ', text)

        # Vue and other hydration frameworks mark fragment boundaries with
        # comment nodes (<!--[--> ... <!--]-->). Once the tags are stripped
        # their bare brackets survive, so a Sunshine Coast headline arrived as
        # "[ [ Sport, food and fun ] ]" - 146 stored titles look like that.
        # Strip only balanced, empty bracket runs wrapping the whole string.
        # Stripping any leading bracket would mangle a real title such as
        # "[2026] Annual Report released" into "2026] Annual Report released",
        # which is worse than leaving the markup alone.
        while True:
            stripped = re.sub(r'^\s*\[\s*(.*?)\s*\]\s*$', r'\1', text, flags=re.S)
            if stripped == text:
                break
            text = stripped

        # Fix common mojibake (UTF-8 bytes interpreted as Windows-1252/Latin-1)
        replacements = {
            'â': "'",
            'â\x80\x99': "'",
            'â': "-",
            'â\x80\x93': "-",
            'â': "-",
            'â\x80\x94': "-",
            'â': '"',
            'â\x80\x9c': '"',
            'â': '"',
            'â\x80\x9d': '"',
            'â¦': '...',
            'â\x80\xa6': '...',
            'Â': '',  # Non-breaking space artifact
            '\xa0': ' ', # Non-breaking space
        }
        
        for bad, good in replacements.items():
            if text:
                text = text.replace(bad, good)
            
        # Normalize whitespace
        if text:
            text = re.sub(r'\s+', ' ', text)
            return text.strip()
        return ""
    
    @abstractmethod
    def scrape(self) -> List[NewsArticle]:
        """
        Scrape news articles from the council website.
        
        Returns:
            List of NewsArticle objects
        """
        pass
    
    def date_from_article_page(self, url: str) -> Optional[datetime]:
        """Read the publication date from an article's own page.

        Many councils print the date on the article but not on the listing that
        links to it, so the listing scrape yields no date at all. Denmark is the
        clearest case: its RSS feed carries no date field whatsoever, yet every
        article page prints "30 July 2026" in the body.

        Reading the *article's* page rather than the listing also avoids a trap
        that makes listing-level metadata untrustworthy: on several sites the
        listing's `article:published_time` describes the listing itself, so
        using it stamps every story with one wrong shared date (Wagga's read
        2023, Shellharbour's 2018). A date found here belongs to this article.

        Returns None rather than guessing - no date is better than a wrong one,
        since a fabricated date can push a stale story through the freshness
        filter or bury a fresh one.

        Uses fetch_page (not fetch_page_or_raise) so one unreachable article
        cannot fail the whole council, and so this inherits the per-council
        time budget: on a long feed the budget stops the extra requests and
        the remaining articles are simply stored undated, exactly as before.
        """
        html = self.fetch_page(url)
        if not html:
            return None
        soup = self.parse_html(html)

        el = soup.select_one('time[datetime]')
        if el and el.get('datetime'):
            parsed = self.parse_date(el['datetime'])
            if parsed:
                return parsed

        for meta in soup.select('meta'):
            key = (meta.get('property') or meta.get('name') or '').lower()
            if 'published' in key or key == 'dcterms.date':
                parsed = self.parse_date(meta.get('content') or '')
                if parsed:
                    return parsed

        # Last resort: a full "30 July 2026" in the body. Requires day, month
        # name and 4-digit year together, so it cannot match a bare year or a
        # navigation label.
        match = _BODY_DATE.search(soup.get_text(' ', strip=True))
        return self.parse_date(match.group(1)) if match else None

    def create_article(
        self,
        title: str,
        url: str,
        date: Optional[datetime] = None,
        excerpt: Optional[str] = None
    ) -> NewsArticle:
        """
        Create a NewsArticle with this scraper's council info.

        Args:
            title: Article title
            url: Article URL (will be made absolute)
            date: Publication date
            excerpt: Article excerpt/summary

        Returns:
            NewsArticle object
        """
        absolute_url = self.make_absolute_url(url)
        if date is None and self.fetch_date_from_article:
            date = self.date_from_article_page(absolute_url)

        return NewsArticle(
            council_id=self.council_id,
            council_name=self.council_name,
            title=self.clean_text(title),
            url=absolute_url,
            date=date,
            excerpt=self.clean_text(excerpt) if excerpt else None
        )
