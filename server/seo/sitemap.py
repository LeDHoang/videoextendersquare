"""Sitemap index and child sitemaps built from the same index rules as the crawler pages."""

from __future__ import annotations

import math
import re
import xml.etree.ElementTree as ET
from datetime import timezone
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response
from sqlalchemy import func
from sqlalchemy.orm import Session

from server.social.models import Post, PostTag, Tag, User

from . import pages
from .cache import cached_sitemap
from .meta import LOGO_PATH, absolute, describe, site_root

SITEMAP_PAGE_SIZE = 10_000
KINDS = ("static", "reels", "profiles", "packs", "tags", "places")
STATIC_PATHS = (
    "/", *pages.LANDING_PAGES, "/about", "/explore", "/reels", "/pricing", "/terms", "/privacy", "/rules",
    "/delete-account", "/child-safety", "/support",
)

SM_NS = "http://www.sitemaps.org/schemas/sitemap/0.9"
VIDEO_NS = "http://www.google.com/schemas/sitemap-video/1.1"
IMAGE_NS = "http://www.google.com/schemas/sitemap-image/1.1"
ET.register_namespace("", SM_NS)
ET.register_namespace("video", VIDEO_NS)
ET.register_namespace("image", IMAGE_NS)

_NAME = re.compile(r"^([a-z]+)-([1-9][0-9]*)\.xml$")
HEADERS = {"Cache-Control": "public, max-age=3600"}

router = APIRouter(include_in_schema=False)


def _lastmod(moment) -> str | None:
    if moment is None:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _reel_entry(root: str, post: Post) -> dict:
    from server.social.services import shared_preview_urls

    urls = shared_preview_urls(post)
    thumb = absolute(root, urls.get("poster_url")) or absolute(root, LOGO_PATH)
    name = pages.reel_name(post) or "A reel on ECHO"
    # created_at, not updated_at: view and like counters move updated_at on every view.
    entry = {"loc": f"{root}/reels/{post.id}", "lastmod": _lastmod(post.created_at)}
    if post.media_type == "image":
        entry["image"] = thumb
    elif pages.preview_video_url(root, urls):
        city, country = pages._place(post)
        place = ", ".join(p for p in (city, country) if p)
        description = describe(post.caption) or describe(f"{name}: {place}" if place else name)
        entry["video"] = {
            "thumbnail_loc": thumb,
            "title": name,
            "description": description,
            "content_loc": pages.preview_video_url(root, urls),
        }
    return entry


def _entries(db: Session, root: str, kind: str) -> list[dict]:
    if kind == "static":
        return [{"loc": root + ("/" if path == "/" else path)} for path in STATIC_PATHS]
    if kind == "reels":
        return [_reel_entry(root, post) for post in pages.public_posts_query(db).order_by(None).order_by(Post.id)]
    if kind == "profiles":
        latest = dict(
            pages.public_posts_query(db).order_by(None)
            .with_entities(Post.owner_id, func.max(Post.created_at)).group_by(Post.owner_id).all()
        )
        users = db.query(User).filter(User.status == "active").order_by(User.id)
        return [{"loc": f"{root}/profile/{quote(user.username_norm)}", "lastmod": _lastmod(latest[user.id])}
                for user in users if user.id in latest]
    if kind == "packs":
        return [{"loc": f"{root}/packs/{pack.id}", "lastmod": _lastmod(pack.updated_at)} for pack, _ in pages.public_packs(db)]
    if kind == "tags":
        rows = (
            pages.public_posts_query(db).order_by(None)
            .join(PostTag, PostTag.post_id == Post.id)
            .join(Tag, Tag.id == PostTag.tag_id)
            .filter(Tag.blocked_at.is_(None))
            .with_entities(Tag.slug, func.max(Post.created_at))
            .group_by(Tag.slug)
            .having(func.count(Post.id) >= pages.MIN_LIST_REELS)
            .order_by(Tag.slug)
            .all()
        )
        return [{"loc": f"{root}/explore/tag/{quote(slug)}", "lastmod": _lastmod(last)} for slug, last in rows if slug]
    if kind == "places":
        places = pages.public_places(db)
        return [
            {"loc": f"{root}/explore/location/{quote(key)}", "lastmod": _lastmod(max(p.created_at for p in place["posts"]))}
            for key, place in sorted(places.items()) if len(place["posts"]) >= pages.MIN_LIST_REELS
        ]
    raise KeyError(kind)


def _all_entries(root: str, kind: str) -> list[dict]:
    def build():
        from server.social import database

        with database.SessionLocal() as db:
            return _entries(db, root, kind)

    return cached_sitemap(f"{root}|{kind}", build)


def _xml(element: ET.Element) -> Response:
    body = ET.tostring(element, encoding="utf-8", xml_declaration=True)
    return Response(body, media_type="application/xml", headers=HEADERS)


# Characters XML 1.0 forbids; captions are stored as typed and may contain them.
_XML_ILLEGAL = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")


def _sub(parent: ET.Element, ns: str, tag: str, text: str | None) -> None:
    if text:
        ET.SubElement(parent, f"{{{ns}}}{tag}").text = _XML_ILLEGAL.sub("", text)


@router.api_route("/sitemap.xml", methods=["GET", "HEAD"])
def sitemap_index(request: Request) -> Response:
    root = site_root(request)
    index = ET.Element(f"{{{SM_NS}}}sitemapindex")
    for kind in KINDS:
        pages_count = math.ceil(len(_all_entries(root, kind)) / SITEMAP_PAGE_SIZE)
        for number in range(1, pages_count + 1):
            child = ET.SubElement(index, f"{{{SM_NS}}}sitemap")
            _sub(child, SM_NS, "loc", f"{root}/sitemaps/{kind}-{number}.xml")
    return _xml(index)


@router.api_route("/sitemaps/{name}", methods=["GET", "HEAD"])
def sitemap_page(name: str, request: Request) -> Response:
    match = _NAME.match(name)
    if not match or match.group(1) not in KINDS:
        raise HTTPException(status_code=404)
    kind, number = match.group(1), int(match.group(2))
    entries = _all_entries(site_root(request), kind)
    chunk = entries[(number - 1) * SITEMAP_PAGE_SIZE: number * SITEMAP_PAGE_SIZE]
    if not chunk:
        raise HTTPException(status_code=404)
    urlset = ET.Element(f"{{{SM_NS}}}urlset")
    for entry in chunk:
        url = ET.SubElement(urlset, f"{{{SM_NS}}}url")
        _sub(url, SM_NS, "loc", entry["loc"])
        _sub(url, SM_NS, "lastmod", entry.get("lastmod"))
        if entry.get("image"):
            image = ET.SubElement(url, f"{{{IMAGE_NS}}}image")
            _sub(image, IMAGE_NS, "loc", entry["image"])
        if entry.get("video"):
            video = ET.SubElement(url, f"{{{VIDEO_NS}}}video")
            for tag in ("thumbnail_loc", "title", "description", "content_loc"):
                _sub(video, VIDEO_NS, tag, entry["video"][tag])
    return _xml(urlset)
