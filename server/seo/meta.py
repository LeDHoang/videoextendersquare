"""What a crawler needs to know about one page, and the text helpers that build it."""

from __future__ import annotations

import os
import re
import unicodedata
from urllib.parse import quote
from dataclasses import dataclass

DEFAULT_DESCRIPTION = (
    "Post and share VR180, 360° and 3D video for free on ECHO Multiverse, the VR social media site. "
    "Watch on a phone or laptop, or in VR on a Meta Quest."
)
LOGO_PATH = "/logo-echo-glass.png"
# The 1200x630 link-preview card (web/public/og-card.png), for pages with no picture of their own.
CARD_PATH = "/og-card.png"
CARD_SIZE = (1200, 630)


class Heading(str):
    """A PageMeta.body text that is a section heading (an <h2>), not a paragraph."""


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
    # (text, href or None); the first entry is the page heading, a Heading is a section heading.
    body: tuple[tuple[str, str | None], ...] = ()

    @property
    def indexable(self) -> bool:
        return not self.robots.startswith("noindex")


def site_root(request) -> str:
    """The public site root: SX_PUBLIC_URL, else the request's own base URL."""
    configured = os.environ.get("SX_PUBLIC_URL", "").strip().rstrip("/")
    return configured or str(request.base_url).rstrip("/")


# Characters a URL may carry as they are; everything else (spaces, non-ASCII) is
# percent-encoded. "%" stays, so a URL that is already escaped is left alone.
_URL_SAFE = "/:@!$&'()*+,;=-._~%?#[]"


def absolute(root: str, url: str | None) -> str:
    """*url* made absolute on *root*, with spaces and other unsafe characters escaped
    (legacy media file names contain spaces, which crawlers reject)."""
    if not url:
        return ""
    if not url.startswith(("http://", "https://")):
        url = root.rstrip("/") + "/" + url.lstrip("/")
    return quote(url, safe=_URL_SAFE)


_JOINERS = frozenset({"\u200d", "\ufe0e", "\ufe0f"})


def _regional(ch: str) -> bool:
    return 0x1F1E6 <= ord(ch) <= 0x1F1FF


def _splits_symbol(text: str, index: int) -> bool:
    """True when cutting *text* at *index* would break one visible symbol (flag, joined emoji, accent)."""
    ch, before = text[index], text[index - 1]
    if ch in _JOINERS or before == "\u200d" or unicodedata.category(ch) in ("Mn", "Me") or 0x1F3FB <= ord(ch) <= 0x1F3FF:
        return True
    if _regional(ch) and _regional(before):
        run = 0
        while index - run - 1 >= 0 and _regional(text[index - run - 1]):
            run += 1
        return run % 2 == 1
    return False


def describe(text: str | None, limit: int = 160) -> str:
    """Collapse whitespace and cut at a word boundary, ending with an ellipsis.

    Never cuts inside one visible symbol: a flag, a joined emoji or a letter with accents.
    """
    clean = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(clean) <= limit:
        return clean
    end = limit - 1
    while end > 0 and _splits_symbol(clean, end):
        end -= 1
    cut = clean[:end]
    space = cut.rfind(" ")
    if space > limit // 2:
        cut = cut[:space]
    return cut.rstrip(" ,.;:-–—") + "…"
