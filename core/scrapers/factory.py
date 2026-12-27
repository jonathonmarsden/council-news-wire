"""
Factory for creating scraper instances.
"""

from __future__ import annotations

import logging
from typing import Dict, List, Optional

from .base import BaseScraper
from .card import CardScraper
from .rss import RSSScraper
from .json import JsonScraper
from .alyka import AlykaScraper
from .browser import BrowserScraper
from .custom import InnerWestScraper, BunburyScraper, WordPressScraper, OpenCitiesScraper, APYScraper, LGASAScraper, DrupalScraper, NarromineScraper, MoreePlainsScraper, CatalystBrowserScraper

def get_scraper_registry() -> Dict[str, type]:
    """
    Single source of truth mapping scraper-type string -> scraper class.

    Both ScraperFactory.create_scraper (to instantiate) and main.py's config
    validation (to validate `scraper` values) read from here, so the set of
    known types can never drift between them. Add a new scraper type ONCE,
    here.
    """
    from .custom import AspNetScraper
    from .catalyst import CatalystScraper
    from .sitemap import SitemapScraper
    from .mailbox import MailboxScraper
    from .spark_json import SparkNewsListingScraper
    from .wa_custom import WannerooScraper, PerthScraper, ClaremontScraper, JoondalupScraper, BelmontScraper, DumbleyungScraper
    return {
        'inner_west_scraper': InnerWestScraper,
        'catalyst_scraper': CatalystScraper,
        'spark_news_listing_scraper': SparkNewsListingScraper,
        'wanneroo_scraper': WannerooScraper,
        'perth_scraper': PerthScraper,
        'claremont_scraper': ClaremontScraper,
        'belmont_scraper': BelmontScraper,
        'joondalup_scraper': JoondalupScraper,
        'dumbleyung_scraper': DumbleyungScraper,
        'bunbury_scraper': BunburyScraper,
        'wordpress_scraper': WordPressScraper,
        'opencities_scraper': OpenCitiesScraper,
        'aspnet_scraper': AspNetScraper,
        'apy_scraper': APYScraper,
        'lgasa_scraper': LGASAScraper,
        'drupal_scraper': DrupalScraper,
        'narromine_scraper': NarromineScraper,
        'moree_plains_scraper': MoreePlainsScraper,
        'catalyst_browser_scraper': CatalystBrowserScraper,
        'card_scraper': CardScraper,
        'curl_scraper': CardScraper,  # curl_scraper is just CardScraper with use_curl=True
        'rss_scraper': RSSScraper,
        'email_scraper': MailboxScraper,  # releases the council emails to the wire
        'sitemap_scraper': SitemapScraper,
        'json_scraper': JsonScraper,
        'alyka_scraper': AlykaScraper,
        'browser_scraper': BrowserScraper,
    }


logger = logging.getLogger(__name__)


class ScraperFactory:
    """Factory for creating scraper instances."""

    @staticmethod
    def create_scraper(council: Dict, proxy: Optional[str] = None) -> BaseScraper:
        """
        Create a scraper instance based on council configuration.
        
        Args:
            council: Council configuration dictionary
            proxy: Optional proxy URL to override config
            
        Returns:
            Configured scraper instance
        """
        scraper_type = council.get('scraper', 'card_scraper')
        use_curl = scraper_type == 'curl_scraper' or council.get('use_curl', False)
        use_cloudscraper = council.get('use_cloudscraper', False)
        mobile_mode = council.get('mobile_mode', False)
        limit = council.get('limit')
        
        # Extract selectors from nested 'selectors' dict or top-level keys
        council_selectors = council.get('selectors', {})
        
        selectors = {
            'item_selector': council_selectors.get('container') or council.get('item_selector'),
            'title_selector': council_selectors.get('title') or council.get('title_selector'),
            'link_selector': council_selectors.get('link') or council.get('link_selector'),
            'date_selector': council_selectors.get('date') or council.get('date_selector'),
            'content_selector': council_selectors.get('content') or council.get('content_selector'),
            'excerpt_selector': council_selectors.get('excerpt') or council.get('excerpt_selector'),
            'wait_selector': council_selectors.get('wait_for') or council.get('wait_selector'),
            'full_content_selector': council.get('full_content_selector'),
            'full_title_selector': council.get('full_title_selector')
        }
        
        # Registry of scraper types — single source of truth (see module-level
        # get_scraper_registry; main.py validates against the same set).
        scraper_classes = get_scraper_registry()

        scraper_class = scraper_classes.get(scraper_type, CardScraper)
        
        # Check if proxy should be bypassed for this council
        bypass_proxy = council.get('bypass_proxy', False)
        
        if bypass_proxy:
            use_proxy = None
        else:
            # Use CLI proxy if provided, otherwise check council config
            use_proxy = proxy or council.get('proxy')
        
        # Default chrome124: Cloudflare began rejecting the chrome110 fingerprint (July 2026)
        impersonate = council.get('impersonate', 'chrome124')
        
        # Pass all other council config as kwargs to allow custom scrapers to assume parameters
        reserved_keys = {'id', 'name', 'news_url', 'scraper', 'selectors', 'limit', 'proxy', 'impersonate', 'use_curl', 'use_cloudscraper', 'mobile_mode', 'verify_ssl', 'extra_news_urls'}
        extra_kwargs = {k: v for k, v in council.items() if k not in reserved_keys}
        
        verify_ssl = council.get('verify_ssl', True)

        def build(url: str) -> BaseScraper:
            return scraper_class(
                council_id=council['id'],
                council_name=council['name'],
                news_url=url,
                use_curl=use_curl,
                use_cloudscraper=use_cloudscraper,
                mobile_mode=mobile_mode,
                selectors=selectors,
                limit=limit,
                proxy=use_proxy,
                impersonate=impersonate,
                verify_ssl=verify_ssl,
                **extra_kwargs
            )

        primary = build(council['news_url'])
        extra_urls = council.get('extra_news_urls') or []
        if not extra_urls:
            return primary
        return MultiSourceScraper(primary, [build(url) for url in extra_urls])


class MultiSourceScraper:
    """Reads one council from several pages with the same settings.

    Some councils publish announcements in more than one section, such as
    News and Public Notices. The first page is the council's `news_url`; the
    rest come from `extra_news_urls`. A story listed on two pages is kept
    once. An extra page that fails is skipped. If the main news page fails,
    the failure is raised even when an extra page returned stories: otherwise
    the council would look healthy while its news was no longer carried.
    """

    def __init__(self, primary: BaseScraper, extras: List[BaseScraper]):
        self.primary = primary
        self.scrapers = [primary] + list(extras)

    def __getattr__(self, name):
        # Anything else (council_id, news_url, ...) is the primary's.
        return getattr(self.primary, name)

    def scrape(self):
        articles, seen, first_error = [], set(), None
        for scraper in self.scrapers:
            try:
                found = scraper.scrape() or []
            except Exception as e:
                if scraper is self.primary:
                    raise
                logger.warning("%s: %s failed: %s", scraper.council_id, scraper.news_url, e)
                first_error = first_error or e
                continue
            for article in found:
                if article.url not in seen:
                    seen.add(article.url)
                    articles.append(article)
        if not articles and first_error is not None:
            raise first_error
        return articles
