"""What a crawler needs to know about one page, and the text helpers that build it."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass

DEFAULT_DESCRIPTION = (
    "ECHO: watch, extend and create spatial video. "
    "Turn clips into immersive 3D reels you can view on screen or in VR."
)
LOGO_PATH = "/logo-echo-glass.png"


@dataclass(frozen=True)
class PageMeta:
    status: int = 200
    title: str = "ECHO"
    description: str = DEFAULT_DESCRIPTION
    canonical: str = ""
    robots: str = "index,follow"
    og_type: str = "website"
    image: str = ""
    image_width: int | None = None
    image_height: int | None = None
    video: str = ""
    json_ld: tuple[dict, ...] = ()
    # (text, href or None); the first entry is the page heading.
    body: tuple[tuple[str, str | None], ...] = ()

    @property
    def indexable(self) -> bool:
        return not self.robots.startswith("noindex")


def site_root(request) -> str:
    """The public site root: SX_PUBLIC_URL, else the request's own base URL."""
    configured = os.environ.get("SX_PUBLIC_URL", "").strip().rstrip("/")
    return configured or str(request.base_url).rstrip("/")


def absolute(root: str, url: str | None) -> str:
    if not url:
        return ""
    if url.startswith(("http://", "https://")):
        return url
    return root.rstrip("/") + "/" + url.lstrip("/")


def describe(text: str | None, limit: int = 160) -> str:
    """Collapse whitespace and cut at a word boundary, ending with an ellipsis."""
    clean = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(clean) <= limit:
        return clean
    cut = clean[: limit - 1]
    space = cut.rfind(" ")
    if space > limit // 2:
        cut = cut[:space]
    return cut.rstrip(" ,.;:-–—") + "…"
