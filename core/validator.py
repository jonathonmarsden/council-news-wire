import re
from typing import Dict, List, Optional, Tuple, Union

from core.constants import GARBAGE_TITLES, GENERIC_TITLES

MAX_TITLE_LEN = 250
IDEAL_TITLE_LEN = 120
IDEAL_EXCERPT_LEN = 250
MAX_HASHTAGS = 15
# Routine posts now carry only tags this project owns - its own tag and the
# council's - because at ~8,000 posts a month any community tag would be
# swamped (we would be 98% of #LocalGov, 86% of #NSWpol). Two is therefore the
# normal, intended count; the floor exists only to catch a post that lost its
# tags entirely.
MIN_HASHTAGS = 1

HASHTAG_ORDER = [
    "#LGNewsRoundup",
]

URL_FORBIDDEN_PREFIXES = ("mailto:", "tel:")
URL_BAD_SUBSTRINGS = ["/login", "/signin", "?share=", "utm_source=facebook"]


# Why a title is not treated as a news item. The codes are stored with every
# item dropped (uncarried_items.reason) and are the published list of rules,
# so change one only together with docs/WHAT_IS_NOT_CARRIED.md.
REASONS = {
    "title_missing": "no title",
    "title_too_short": "title shorter than five characters",
    "title_numeric": "title is only a number",
    "title_navigation": "title is a navigation label such as Home or Read more",
    "title_metadata": "title is a 'Posted <date>' label",
    "title_copyright": "title is a copyright footer",
    "title_placeholder": "title is a placeholder such as Untitled",
}


def invalid_reason(article_obj: Union[dict, object]) -> Optional[str]:
    """
    The rule that stops this item being treated as news, or None if it passes.

    Accepts a NewsArticle object or a plain dict (as stored in the database).
    Returns a key of REASONS.
    """
    if isinstance(article_obj, dict):
        title = article_obj.get('title')
    else:
        title = getattr(article_obj, 'title', None)

    if not title or not title.strip():
        return "title_missing"

    # Strip private-use-area characters (icon-font glyphs, e.g. \uf054 used
    # for "read more" arrows) before evaluating — they carry no text meaning.
    title = re.sub(r'[\ue000-\uf8ff]', '', title).strip()

    if not title:
        return "title_missing"

    if len(title) < 5:
        return "title_too_short"

    # Purely numeric values (e.g. "2026", "6175")
    if title.replace('-', '').replace(' ', '').isdigit():
        return "title_numeric"

    if title.lower() in GENERIC_TITLES:
        return "title_navigation"

    # There was a rule here that dropped titles starting with a number and
    # containing "road", "street" or similar, meant for bare addresses. Once
    # dropped items were recorded, every one it stopped was a real story
    # ("2026 Road Resealing Program", "40km/h Initiative to Improve Road
    # Safety") and none was an address, so it was removed.

    # Metadata titles (e.g. "Posted 04 December 2025")
    if title.lower().startswith('posted ') and any(c.isdigit() for c in title):
        return "title_metadata"

    # Copyright footers (e.g. "© 2025 Shire of ...")
    if title.startswith('©') or title.startswith('&copy;'):
        return "title_copyright"

    if title.lower() in GARBAGE_TITLES:
        return "title_placeholder"

    return None


def is_valid_article(article_obj: Union[dict, object]) -> bool:
    """True if the title looks like a real news item (see invalid_reason)."""
    return invalid_reason(article_obj) is None


def validate_post(text: str, title: str, excerpt: str, url: str, hashtags: List[str], facets: List[Tuple[int, int]]) -> List[str]:
    errors = []

    # Title - Must differ from generic strings
    if not title or len(title.strip()) < 5:
        errors.append("Title too short")
    
    BAD_TITLES = ["Home", "Quick Links", "Contact Us", "Privacy Policy", "Shire Administration Office"]
    if any(t.lower() == title.lower() for t in BAD_TITLES):
        errors.append("Generic title detected")

    if len(title) > MAX_TITLE_LEN:
        errors.append(f"Title too long ({len(title)})")

    # Excerpt (optional)
    if excerpt:
        if len(excerpt) > IDEAL_EXCERPT_LEN:
            errors.append(f"Excerpt too long ({len(excerpt)})")
        if "#" in excerpt or re.search(r"https?://", excerpt):
            errors.append("Excerpt contains hashtags or URLs")

    # URL hygiene
    if not url or not re.match(r"https?://", url):
        errors.append("Invalid or missing URL")
    if url.startswith(URL_FORBIDDEN_PREFIXES):
        errors.append("Forbidden URL scheme")

    if any(bad in url for bad in URL_BAD_SUBSTRINGS):
        errors.append("URL contains forbidden substring")

    # Hashtags
    if not hashtags:
        errors.append("Missing hashtags")
    if hashtags and (len(hashtags) < MIN_HASHTAGS or len(hashtags) > MAX_HASHTAGS):
        errors.append(f"Hashtag count out of range ({len(hashtags)})")

    # Facets: must align to hashtags/URL spans
    text_bytes = text.encode('utf-8')
    byte_len = len(text_bytes)
    for start, end in facets:
        if start < 0 or end <= start or end > byte_len:
            errors.append(f"Facet span invalid ({start}-{end} vs len {byte_len})")

    # Total post length — the one limit BlueSky actually enforces (300
    # graphemes / 3000 UTF-8 bytes). len() counts code points >= graphemes,
    # so this check is safely conservative.
    if len(text) > 300:
        errors.append(f"Post too long ({len(text)} chars > 300)")
    if byte_len > 3000:
        errors.append(f"Post too long ({byte_len} bytes > 3000)")

    return errors
