# Use Official Playwright image (includes Python & Browsers).
# Pinned by digest as well as tag, so a rebuild cannot pick up a different
# image published under the same tag. When changing the version, change the
# digest with it (and the playwright line in requirements.in).
FROM mcr.microsoft.com/playwright/python:v1.58.0-jammy@sha256:c1e343b7b87378c141932097768f543165a2e1352ffea90078667bf98c41a1f7

# Set working directory
WORKDIR /app

# Set environment variables
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TZ="Australia/Sydney"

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
