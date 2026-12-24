"""Render a PageMeta into head tags and a plain-text body, all escaped."""

from __future__ import annotations

import json
from html import escape

from .meta import CARD_PATH, CARD_SIZE, Heading, PageMeta

HEAD_START = "<!--seo:head-->"
HEAD_END = "<!--/seo:head-->"
BODY_MARK = "<!--seo:body-->"

_JSON_ESCAPES = {"<": "\\u003c", ">": "\\u003e", "&": "\\u0026", "\u2028": "\\u2028", "\u2029": "\\u2029"}


def _attr(value) -> str:
    # Line and paragraph separators break some preview parsers; a space reads the same.
    return escape(str(value).replace("\u2028", " ").replace("\u2029", " "), quote=True)


def json_ld_text(obj: dict) -> str:
    """JSON that cannot close its <script> element or break a line in old parsers."""
    text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    for char, replacement in _JSON_ESCAPES.items():
        text = text.replace(char, replacement)
    return text


def render_head(meta: PageMeta) -> str:
    lines = [
        f"<title>{_attr(meta.title)}</title>",
        f'<meta name="description" content="{_attr(meta.description)}">',
        f'<meta name="robots" content="{_attr(meta.robots)}">',
    ]
    if meta.canonical:
        lines.append(f'<link rel="canonical" href="{_attr(meta.canonical)}">')
    og = [("og:type", meta.og_type), ("og:site_name", "ECHO Multiverse"), ("og:title", meta.title), ("og:description", meta.description)]
    if meta.canonical:
        og.append(("og:url", meta.canonical))
    if meta.image:
        og.append(("og:image", meta.image))
        size = (meta.image_width, meta.image_height) if meta.image_width and meta.image_height else None
        if size is None and meta.image.endswith(CARD_PATH):
            size = CARD_SIZE
        if size:
            og += [("og:image:width", size[0]), ("og:image:height", size[1])]
    if meta.video and meta.indexable:
        og.append(("og:video", meta.video))
    lines += [f'<meta property="{key}" content="{_attr(value)}">' for key, value in og]
    lines += [
        f'<meta name="twitter:card" content="{"summary_large_image" if meta.image else "summary"}">',
        f'<meta name="twitter:title" content="{_attr(meta.title)}">',
        f'<meta name="twitter:description" content="{_attr(meta.description)}">',
    ]
    if meta.image:
        lines.append(f'<meta name="twitter:image" content="{_attr(meta.image)}">')
    if meta.indexable:
        lines += [f'<script type="application/ld+json">{json_ld_text(item)}</script>' for item in meta.json_ld]
    return "\n    ".join(lines)


def render_body(meta: PageMeta) -> str:
    if not meta.body:
        return ""
    (heading, _), rest = meta.body[0], meta.body[1:]
    parts = [f"<h1>{_attr(heading)}</h1>"]
    for text, href in rest:
        if href:
            parts.append(f'<p><a href="{_attr(href)}">{_attr(text)}</a></p>')
        elif isinstance(text, Heading):
            parts.append(f"<h2>{_attr(text)}</h2>")
        else:
            parts.append(f"<p>{_attr(text)}</p>")
    return '<main class="sx-seo">' + "".join(parts) + "</main>"


def render_into(html: str, meta: PageMeta) -> str:
    """Fill the marked regions of index.html; an unmarked part is left as it is."""
    start, end = html.find(HEAD_START), html.find(HEAD_END)
    if start != -1 and end > start:
        html = html[:start] + render_head(meta) + html[end + len(HEAD_END):]
    if BODY_MARK in html:
        html = html.replace(BODY_MARK, render_body(meta), 1)
    return html
