"""Reading media releases that councils send by email.

Some council websites refuse every automated visitor. A council can instead
add the wire's releases address to its media list. The edge service keeps
that mail (edge/README.md, "Mailbox"); this module turns one stored message
into stories: a headline and a link to the story on the council's own site.

Nothing here trusts the message. A story is taken only when

- Cloudflare, which received the mail, says the sender passed DMARC, and the
  From address is at one of the council's own domains; and
- the link leads to one of the council's own domains.

So a stranger can write to the address, but cannot put a story in a feed.
A release with no link to the council's site gives nothing: every post links
to the council, and there would be nothing to link to.
"""
from __future__ import annotations

import email
import email.policy
import email.utils
import re
from dataclasses import dataclass
from datetime import datetime
from typing import Callable, Iterable, List, Optional, Tuple
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

from bs4 import BeautifulSoup

# The service that received the mail. Only its verdict is believed.
AUTHSERV_ID = "mx.cloudflare.net"

MAX_LINKS_PER_MESSAGE = 15
MAX_REDIRECTS = 5

# Link text that names no story.
_BOILERPLATE = re.compile(
    r"unsubscribe|subscri|preferences|view (this|it|email|in|online)|in (your|a) browser|forward|privacy|"
    r"contact us|facebook|instagram|linkedin|twitter|youtube|website|terms|disclaimer|update your|"
    r"why did i get|add us to|copyright|feedback|survey",
    re.I)
_FOOTER_PATH = re.compile(r"unsubscribe|opt-?out|preferences|manage-?subscription|forward-?to", re.I)
# Link text that points at a story without naming it.
_READ_MORE = re.compile(
    r"^\W*(read|view|see|find out|learn|continue|full|more|click|details|here|visit)\b.{0,40}$", re.I)
_TRACKING_PARAMS = re.compile(r"^(utm_[a-z]+|mc_[a-z]+|fbclid|gclid|_hsenc|_hsmi|vero_[a-z]+|mkt_tok)$", re.I)
_SUBJECT_PREFIX = re.compile(r"^\s*((re|fw|fwd)\s*:\s*)+", re.I)


@dataclass
class Mail:
    sender_domain: Optional[str]  # set only when the sender is verified
    from_domain: str
    subject: str
    date: Optional[datetime]
    links: List[Tuple[str, str]]  # (text, address) in the order they appear
    reason: str = ""  # why the sender is not verified


def host_in(host: str, domains: Iterable[str]) -> bool:
    """True when host is one of the domains or a subdomain of one."""
    host = (host or "").lower().rstrip(".")
    return any(host == d or host.endswith("." + d) for d in domains if d)


def base_domain(url: str) -> str:
    """The host of an address without a leading www."""
    host = (urlsplit(url).hostname or "").lower()
    return host[4:] if host.startswith("www.") else host


def _verdict(msg) -> Tuple[bool, str]:
    fields = msg.get_all("Authentication-Results") or []
    if not fields:
        return False, "no check result on the message"
    # Cloudflare puts its own result first. A sender can add one of their
    # own, so no later one is read.
    parts = [p.strip() for p in str(fields[0]).replace("\r", " ").replace("\n", " ").split(";")]
    if not parts or parts[0].split(" ")[0].lower() != AUTHSERV_ID:
        return False, "check result is not from the receiving service"
    for p in parts[1:]:
        m = re.match(r"dmarc\s*=\s*([a-z]+)", p, re.I)
        if m:
            return (True, "") if m.group(1).lower() == "pass" else (False, f"DMARC {m.group(1).lower()}")
    return False, "no DMARC result"


def _html_and_text(msg) -> Tuple[str, str]:
    html = text = ""
    for part in msg.walk():
        if part.get_content_maintype() == "multipart" or part.get_filename():
            continue
        kind = part.get_content_type()
        if kind not in ("text/html", "text/plain"):
            continue
        try:
            body = part.get_content()
        except Exception:
            continue
        if not isinstance(body, str):
            continue
        if kind == "text/html" and not html:
            html = body
        elif kind == "text/plain" and not text:
            text = body
    return html, text


def _links(html: str, text: str) -> List[Tuple[str, str]]:
    out: List[Tuple[str, str]] = []
    if html:
        soup = BeautifulSoup(html, "html.parser")
        for a in soup.find_all("a", href=True):
            href = a["href"].strip()
            if href.lower().startswith(("http://", "https://")):
                label = a.get_text(" ", strip=True) or (a.find("img") or {}).get("alt", "") or ""
                out.append((re.sub(r"\s+", " ", label).strip(), href))
    elif text:
        for m in re.finditer(r"https?://[^\s<>\"')\]]+", text):
            out.append(("", m.group(0).rstrip(".,;")))
    return out


def parse_mail(raw: bytes) -> Mail:
    """Read one stored message. Never raises on a malformed one."""
    msg = email.message_from_bytes(raw, policy=email.policy.default)
    addresses = [a for _, a in email.utils.getaddresses([str(v) for v in (msg.get_all("From") or [])]) if "@" in a]
    from_domain = addresses[0].rsplit("@", 1)[1].lower() if len(addresses) == 1 else ""
    ok, reason = _verdict(msg)
    if ok and not from_domain:
        ok, reason = False, "From is not one address"
    date = None
    try:
        parsed = email.utils.parsedate_to_datetime(str(msg.get("Date") or ""))
        date = parsed.astimezone().replace(tzinfo=None) if parsed.tzinfo else parsed
    except (TypeError, ValueError):
        pass
    subject = re.sub(r"\s+", " ", _SUBJECT_PREFIX.sub("", str(msg.get("Subject") or ""))).strip()
    html, text = _html_and_text(msg)
    return Mail(sender_domain=from_domain if ok else None, from_domain=from_domain, subject=subject,
                date=date, links=_links(html, text), reason=reason)


def tidy_url(url: str) -> str:
    """Drop the campaign tags a mailing service adds, and any fragment."""
    s = urlsplit(url)
    query = [(k, v) for k, v in parse_qsl(s.query, keep_blank_values=True) if not _TRACKING_PARAMS.match(k)]
    return urlunsplit((s.scheme, s.netloc, s.path, urlencode(query), ""))


def resolve(url: str, domains: Iterable[str], head: Callable[[str], Optional[str]]) -> Optional[str]:
    """Follow a mailing service's click-counting link to the council's page.

    `head(address)` returns where that address redirects to, or None. The
    council's own site is never asked: following stops at the first address
    on one of its domains. Returns None when the link leads anywhere else.
    """
    domains = list(domains)
    for _ in range(MAX_REDIRECTS + 1):
        if host_in(urlsplit(url).hostname or "", domains):
            return url
        nxt = head(url)
        if not nxt:
            return None
        url = urljoin(url, nxt)
    return None


def stories(mail: Mail, domains: Iterable[str], head: Callable[[str], Optional[str]]) -> List[Tuple[str, str]]:
    """(headline, address) for each story a verified message links to."""
    domains = [d.lower() for d in domains if d]
    if not mail.sender_domain or not host_in(mail.sender_domain, domains):
        return []
    named: dict = {}    # address -> headline
    unnamed: list = []  # addresses reached only by a "read more" link
    tried = 0
    for label, href in mail.links:
        # Footer links are short; a headline that happens to say "survey"
        # or "website" is long.
        if (len(label) < 45 and _BOILERPLATE.search(label)) or _FOOTER_PATH.search(urlsplit(href).path):
            continue
        headline = len(label) >= 20 and len(label.split()) >= 3 and not _READ_MORE.match(label)
        if not headline and not (label == "" or _READ_MORE.match(label)):
            continue
        if tried >= MAX_LINKS_PER_MESSAGE:
            break
        tried += 1
        final = resolve(href, domains, head)
        if not final:
            continue
        final = tidy_url(final)
        if urlsplit(final).path.strip("/") == "":
            continue  # the home page is not a story
        if headline:
            named.setdefault(final, label)
        elif final not in unnamed:
            unnamed.append(final)
    out = [(title, url) for url, title in named.items()]
    # A release with one "read more" link and no headline link: the subject
    # is the headline. With several, there is no telling which is which.
    rest = [u for u in unnamed if u not in named]
    if not out and len(rest) == 1 and len(mail.subject) >= 10:
        out.append((mail.subject, rest[0]))
    return out
