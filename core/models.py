"""
SQLAlchemy Models for Council News Bot.
"""
from datetime import datetime
from typing import Optional
from sqlalchemy import Column, Integer, String, Boolean, DateTime, Text, JSON, func
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

class Base(DeclarativeBase):
    pass

class Article(Base):
    __tablename__ = "articles"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    url: Mapped[str] = mapped_column(String, unique=True, nullable=False, index=True)
    council_id: Mapped[str] = mapped_column(String, nullable=False)
    title: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    date: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    excerpt: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    state: Mapped[str] = mapped_column(String, nullable=False, index=True)
    status: Mapped[str] = mapped_column(String, default="new", index=True)
    
    first_seen_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    posted_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    posted_to_handle: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    # Failed post attempts (transient errors only); dead-lettered at the cap
    attempt_count: Mapped[int] = mapped_column(Integer, default=0, server_default='0')

    # Where this article was published on BlueSky. Without these we cannot find
    # a story's own post again: deduplicating or correcting one meant scraping
    # the public feed and matching on title.
    bluesky_uri: Mapped[Optional[str]] = mapped_column(String, nullable=True, index=True)
    bluesky_cid: Mapped[Optional[str]] = mapped_column(String, nullable=True)

    # OpenGraph data captured when building a link card, kept so cards can be
    # rebuilt or audited without re-fetching the council's page, and so image
    # availability can be measured per council.
    og_image_url: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    og_description: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    # 'image' (og:image usable) | 'generated' (branded fallback card) |
    # 'none' (no card) | 'failed' (fetch or upload failed)
    image_status: Mapped[Optional[str]] = mapped_column(String, nullable=True, index=True)

    # Why a stored story was not published, in words a person can read:
    # set whenever status becomes archived, suppressed_too_old, rejected or
    # failed. NULL for stories that were posted or are still queued.
    status_reason: Mapped[Optional[str]] = mapped_column(Text, nullable=True)


class UncarriedItem(Base):
    """An item a scraper returned that never became a stored story.

    Two rules drop items before they reach the articles table: the title
    checks (navigation links, bare numbers, address-like titles) and the
    repeated-headline guard. Until this table existed nothing recorded them,
    so "what did we leave out, and why" had no answer and a rule that was
    wrongly dropping real stories could not be found.

    One row per URL: seeing the same item again updates last_seen_at and
    seen_count instead of adding a row, so a navigation link scraped twice a
    day for a year is still one row.
    """
    __tablename__ = "uncarried_items"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    url: Mapped[str] = mapped_column(String, unique=True, nullable=False, index=True)
    council_id: Mapped[str] = mapped_column(String, nullable=False, index=True)
    state: Mapped[str] = mapped_column(String, nullable=False)
    title: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    date: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    # A short code from core.validator.REASONS, or 'duplicate_title'.
    reason: Mapped[str] = mapped_column(String, nullable=False, index=True)
    first_seen_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    last_seen_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    seen_count: Mapped[int] = mapped_column(Integer, default=1, server_default='1')

class CouncilHealth(Base):
    __tablename__ = "council_health"
    
    council_id: Mapped[str] = mapped_column(String, primary_key=True)
    consecutive_failures: Mapped[int] = mapped_column(Integer, default=0)
    last_failure_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    last_success_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    is_disabled: Mapped[bool] = mapped_column(Boolean, default=False)
    disabled_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    consecutive_empty_runs: Mapped[int] = mapped_column(Integer, default=0)

class ScraperStats(Base):
    __tablename__ = "scraper_stats"
    
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    council_id: Mapped[str] = mapped_column(String, nullable=False)
    run_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    articles_found: Mapped[int] = mapped_column(Integer, default=0)
    articles_saved: Mapped[int] = mapped_column(Integer, default=0)
    status: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    duration_ms: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)

class LogEvent(Base):
    __tablename__ = "log_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    run_id: Mapped[Optional[str]] = mapped_column(String, index=True, nullable=True)
    state: Mapped[Optional[str]] = mapped_column(String, index=True, nullable=True)
    council_id: Mapped[Optional[str]] = mapped_column(String, index=True, nullable=True)
    event_type: Mapped[str] = mapped_column(String, nullable=False)
    severity: Mapped[str] = mapped_column(String, nullable=False)
    message: Mapped[str] = mapped_column(Text, nullable=False)
    event_metadata: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

class RunSummary(Base):
    __tablename__ = "run_summaries"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    run_id: Mapped[str] = mapped_column(String, unique=True, index=True, nullable=False)
    state: Mapped[str] = mapped_column(String, index=True, nullable=False)
    started_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    ended_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    duration_ms: Mapped[int] = mapped_column(Integer, nullable=False)
    councils_scraped: Mapped[int] = mapped_column(Integer, default=0)
    articles_found: Mapped[int] = mapped_column(Integer, default=0)
    articles_posted: Mapped[int] = mapped_column(Integer, default=0)
    errors_count: Mapped[int] = mapped_column(Integer, default=0)
    warnings_count: Mapped[int] = mapped_column(Integer, default=0)

class MonitorState(Base):
    """What each monitor last reported, so it can report changes instead of
    repeating the same condition every run. One row per monitor; the value is
    the monitor's own JSON (for alert_check: the open findings by key)."""
    __tablename__ = "monitor_state"

    key: Mapped[str] = mapped_column(String, primary_key=True)
    value: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
