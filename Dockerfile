# Use Official Playwright image (includes Python & Browsers).
# Pinned by digest as well as tag, so a rebuild cannot pick up a different
# image published under the same tag. When changing the version, change the
# digest with it (and the playwright line in requirements.in).
# The noble (Ubuntu 24.04) variant ships Python 3.12. Pillow 13, the first
# release with the 2026 security fixes, needs Python 3.11 or later; the jammy
# variant stops at 3.10.
FROM mcr.microsoft.com/playwright/python:v1.58.0-noble@sha256:678457c4c323b981d8b4befc57b95366bb1bb6aa30057b1269f6b171e8d9975a

# Set working directory
WORKDIR /app

# Set environment variables
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TZ="Australia/Sydney" \
    PIP_BREAK_SYSTEM_PACKAGES=1
# PIP_BREAK_SYSTEM_PACKAGES: Ubuntu 24.04 marks the system Python as externally
# managed. This image exists only to run the bot, so installing into it is intended.

# Install system dependencies
# We need curl for the WAF bypass scraper, and tzdata for correct timezone
# DEBIAN_FRONTEND=noninteractive prevents tzdata from hanging on build
# fonts-dejavu-core supplies the serif/sans faces used to render the branded
# fallback link card for councils whose sites expose no og:image. The base
# image ships only CJK/Thai/emoji fonts, which cannot set a Latin headline.
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y \
    curl \
    tzdata \
    fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

# Install Python dependencies
# requirements.txt is a lock: exact versions with hashes. --require-hashes
# makes pip refuse anything not listed, or whose file differs from the one
# that was reviewed, so a rebuild installs the same code every time.
COPY requirements.txt .
RUN pip install --no-cache-dir --require-hashes -r requirements.txt
# Browsers are already included in this base image

# Copy project files
COPY . .

# Create a non-root user for security
RUN useradd -m botuser && chown -R botuser:botuser /app
USER botuser

# Idle container; cron on the host triggers runs via docker compose exec.
CMD ["tail", "-f", "/dev/null"]
