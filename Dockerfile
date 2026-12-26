# Multi-stage build: Node compiles the React app, Python serves it.
# Production topology (one VPS, compose.yaml, Cloudflare Tunnel): docs/deploy-runbook.md

# Base images are pinned by digest so a rebuild cannot silently pick up a new
# OS or runtime. Bump the digests by hand.
FROM node:22-slim@sha256:a6385bc33f0f9d6a08482c87f52baee537a9184e2b47dea1ed97caac62f8960c AS web-build
WORKDIR /src
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ .
# The VR panel workbench imports ../../../../ui/assets/* (resolves to /ui/assets).
COPY ui/assets/ /ui/assets/
RUN npm run build

FROM python:3.12-slim@sha256:cb33f7f771ecec2ef1225cf39b159591a040391bd73e4c01f00fdfc4c47611d2

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

# ffmpeg provides both ffmpeg and ffprobe, which the pipeline shells out to.
# procps provides `ps` for checking ffmpeg niceness in production.
# apt is listed so the build takes its trixie-security update (CVE-2026-109518,
# fixed in 3.0.4); drop it once the pinned base image ships the fixed apt.
# zlib1g is listed for the same reason (CVE-2026-76844, CVE-2026-85091, fixed
# in 1:1.3.dfsg+really1.3.1-1+deb13u1).
# libzstd1 is listed for the same reason (CVE-2026-124851, fixed in
# 1.5.7+dfsg-1+deb13u1).
# libssl3t64, openssl and openssl-provider-legacy are listed for the same
# reason (CVE-2026-107494, CVE-2026-124709, fixed in 3.5.10-1~deb13u1).
# libc6 and libc-bin are listed for the same reason (CVE-2026-136270, fixed in
# 2.41-12+deb13u6).
# login.defs and passwd are listed for the same reason (CVE-2026-150246, fixed
# in 1:4.17.5-0+deb13u1).
RUN apt-get update && apt-get install -y --no-install-recommends \
    apt \
    ffmpeg \
    libc-bin \
    libc6 \
    libssl3t64 \
    libzstd1 \
    login.defs \
    openssl \
    openssl-provider-legacy \
    passwd \
    procps \
    zlib1g \
    && rm -rf /var/lib/apt/lists/*

# Every call site runs bare `ffmpeg` via PATH; /usr/local/bin wins over
# /usr/bin, so all encodes run under nice (SX_FFMPEG_NICE, default 10) and
# web/SSE/Postgres keep CPU priority on the shared box.
COPY deploy/ffmpeg-nice.sh /usr/local/bin/ffmpeg
RUN chmod 0755 /usr/local/bin/ffmpeg

# The hashed lock of requirements-captions.txt: requirements.txt plus
# faster-whisper for auto captions at publish (server/media.py make_captions).
# CI tests and audits the same versions. Rebuild it with `make lock`.
COPY requirements-lock.txt ./
RUN pip install --require-hashes -r requirements-lock.txt && rm requirements-lock.txt

# Non-root runtime user. /app/data and /app/output are pre-created and owned
# by it so fresh named volumes mounted there inherit the ownership.
RUN groupadd --system --gid 10001 app \
    && useradd --system --uid 10001 --gid app --home-dir /home/app --create-home app \
    && mkdir -p /app/data /app/output \
    && chown app:app /app/data /app/output

# The Whisper "base" speech model (about 150 MB) is baked into the image, so
# captions work on the first publish and a deploy never downloads it. Offline
# at runtime: the server only reads this cache.
ENV HF_HOME=/opt/hf-cache
RUN python -c "from faster_whisper import WhisperModel; WhisperModel('base', device='cpu', compute_type='int8')" \
    && chown -R app:app /opt/hf-cache
ENV HF_HUB_OFFLINE=1

# Allowlist: only the runtime trees. Tests, docs, scripts, video/, local
# state and secrets never enter the image.
COPY server/ server/
COPY core/ core/
COPY pipeline/ pipeline/
COPY migrations/ migrations/
COPY alembic.ini .
# The server reads only ui/assets (server/routers/reels.py); the
# old Streamlit modules next to it stay out of the image.
COPY ui/assets/ ui/assets/
# Read at runtime by server/routers/reels.py: player icon SVGs and the Earth
# texture directory (web/public/assets).
COPY web/src/components/icons/svg/ web/src/components/icons/svg/
# Read at start by server/seo/content.py: the text of the watch pages and guides.
COPY web/src/content/ web/src/content/
COPY web/public/assets/ web/public/assets/
# Stage the built React app where server/app.py expects it (server/static).
COPY --from=web-build /src/dist server/static
COPY deploy/entrypoint.sh /usr/local/bin/sx-entrypoint
COPY deploy/healthcheck.sh /usr/local/bin/sx-healthcheck
RUN chmod 0755 /usr/local/bin/sx-entrypoint /usr/local/bin/sx-healthcheck

# Sentry release tag; pass --build-arg GIT_SHA=$(git rev-parse HEAD).
ARG GIT_SHA=unknown
ENV GIT_SHA=${GIT_SHA}

USER app

EXPOSE 8000

# Liveness of /api/healthz; three misses in a row (about 90 s) mark the
# container unhealthy, and the script then restarts a hung app (see it).
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD ["/usr/local/bin/sx-healthcheck"]

ENTRYPOINT ["/usr/local/bin/sx-entrypoint"]
