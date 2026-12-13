"""Map a request path to the PageMeta a crawler should see.

Index rules (docs/superpowers/specs/2026-12-13-seo-crawler-readability-design.md):
missing, deleted, draft and suspended-owner content is a 404; private reels and
unlisted packs answer 200 with a generic noindex page that names nothing.
"""

from __future__ import annotations

from datetime import timezone
from urllib.parse import quote, unquote

from sqlalchemy.orm import Session

from server.media_store import public_url
from server.social.geo import location_key
from server.social.models import Post, PostTag, ReelPack, Tag, User

from .meta import LOGO_PATH, PageMeta, absolute, describe

SCHEMA = "https://schema.org"
NOINDEX = "noindex,follow"
PROFILE_REEL_LINKS = 20


def _not_found(root: str) -> PageMeta:
    return PageMeta(
        status=404,
        title="Page not found · ECHO",
        robots=NOINDEX,
        image=absolute(root, LOGO_PATH),
        body=(("Page not found", None), ("Back to ECHO reels", "/reels"), ("About ECHO", "/about")),
    )


def _iso(moment) -> str:
    if moment is None:
        return ""
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.isoformat()


def _active_owner(db: Session, owner_id: str) -> User | None:
    owner = db.get(User, owner_id)
    return owner if owner is not None and owner.status == "active" else None


def _post_tags(db: Session, post_id: str) -> list[str]:
    rows = (
        db.query(Tag.name)
        .join(PostTag, PostTag.tag_id == Tag.id)
        .filter(PostTag.post_id == post_id, Tag.blocked_at.is_(None))
        .order_by(Tag.name)
        .all()
    )
    return [name for (name,) in rows]


def _place(post: Post) -> tuple[str, str]:
    location = post.location if isinstance(post.location, dict) else {}
    return str(location.get("city") or "").strip(), str(location.get("country") or "").strip()


def _format_label(post: Post) -> str:
    image = post.media_type == "image"
    if post.projection == "180":
        return "VR180 photo" if image else "VR180 video"
    if post.projection == "360":
        return "360° photo" if image else "360° video"
    if (post.stereo_layout or "mono") != "mono":
        return "3D photo" if image else "3D video"
    return "Photo" if image else "Video"


def reel_name(post: Post) -> str:
    """The reel's own name: its title, else the start of its caption, else ''."""
    return post.title.strip() or describe(post.caption, 60)


def _reel(db: Session, root: str, post_id: str) -> PageMeta:
    post = db.get(Post, post_id)
    if post is None or post.deleted_at is not None or post.status != "published":
        return _not_found(root)
    owner = _active_owner(db, post.owner_id)
    if owner is None:
        return _not_found(root)
    canonical = f"{root}/reels/{post.id}"
    logo = absolute(root, LOGO_PATH)
    if post.visibility == "private":
        return PageMeta(
            title="Private reel · ECHO",
            canonical=canonical,
            robots=NOINDEX,
            image=logo,
            body=(("Private reel", None), ("This reel is private on ECHO.", None), ("About ECHO", "/about")),
        )

    from server.social.services import shared_preview_urls

    handle = f"@{owner.username}"
    person = owner.display_name.strip() or owner.username
    profile = f"{root}/profile/{owner.username_norm}"
    tags = _post_tags(db, post.id)
    city, country = _place(post)
    place = ", ".join(part for part in (city, country) if part)
    name = reel_name(post)
    title = f"{name} by {handle} · ECHO" if name else f"A reel by {handle} · ECHO"
    summary = f"{_format_label(post)} by {handle}"
    if tags:
        summary += " · " + " ".join(f"#{tag}" for tag in tags)
    if place:
        summary += f" · {place}"
    summary += " on ECHO"
    description = describe(post.caption) or describe(summary)

    urls = shared_preview_urls(post)
    is_video = post.media_type != "image"
    poster = absolute(root, urls.get("poster_url"))
    image = poster or logo
    video = absolute(root, urls.get("preview_url")) if is_video else ""

    media = {
        "@context": SCHEMA,
        "@type": "VideoObject" if is_video else "ImageObject",
        "name": name or f"A reel by {handle}",
        "description": description,
        "thumbnailUrl": image,
        "uploadDate": _iso(post.created_at),
        "contentUrl": video if is_video else absolute(root, public_url(post.media_path)),
        "url": canonical,
        "author": {"@type": "Person", "name": person, "alternateName": handle, "url": profile},
        "interactionStatistic": [
            {"@type": "InteractionCounter", "interactionType": f"{SCHEMA}/LikeAction", "userInteractionCount": post.like_count or 0},
            {"@type": "InteractionCounter", "interactionType": f"{SCHEMA}/WatchAction", "userInteractionCount": post.view_count or 0},
        ],
    }
    if is_video and post.duration_ms:
        media["duration"] = f"PT{post.duration_ms / 1000:.1f}S"
    if post.width and post.height:
        media["width"], media["height"] = post.width, post.height
    if tags:
        media["keywords"] = ", ".join(tags)
    if place:
        media["contentLocation"] = {"@type": "Place", "name": place}
    breadcrumbs = {
        "@context": SCHEMA,
        "@type": "BreadcrumbList",
        "itemListElement": [
            {"@type": "ListItem", "position": 1, "name": "ECHO", "item": f"{root}/"},
            {"@type": "ListItem", "position": 2, "name": handle, "item": profile},
            {"@type": "ListItem", "position": 3, "name": name or "Reel", "item": canonical},
        ],
    }

    body: list[tuple[str, str | None]] = [(name or f"A reel by {handle}", None)]
    if post.caption.strip():
        body.append((post.caption.strip()[:500], None))
    body.append((f"By {person} ({handle})", f"/profile/{owner.username_norm}"))
    body += [(f"#{tag}", f"/explore/tag/{quote(tag)}") for tag in tags]
    if place:
        body.append((place, f"/explore/location/{quote(location_key(city, country))}"))
    body.append(("About ECHO", "/about"))

    return PageMeta(
        title=title,
        description=description,
        canonical=canonical,
        og_type="video.other" if is_video else "article",
        image=image,
        image_width=post.width if poster and post.width else None,
        image_height=post.height if poster and post.height else None,
        video=video,
        json_ld=(media, breadcrumbs),
        body=tuple(body),
    )


def public_posts_query(db: Session):
    """Published public posts of active owners, newest first."""
    return (
        db.query(Post)
        .join(User, User.id == Post.owner_id)
        .filter(
            Post.deleted_at.is_(None),
            Post.status == "published",
            Post.visibility == "public",
            User.status == "active",
        )
        .order_by(Post.created_at.desc(), Post.id)
    )


def _reel_links(posts) -> list[tuple[str, str | None]]:
    return [(reel_name(post) or "A reel", f"/reels/{post.id}") for post in posts]


def _profile(db: Session, root: str, username: str) -> PageMeta:
    user = db.query(User).filter(User.username_norm == username.casefold()).first()
    if user is None or user.status != "active":
        return _not_found(root)
    handle = f"@{user.username}"
    person = user.display_name.strip() or user.username
    canonical = f"{root}/profile/{user.username_norm}"
    image = absolute(root, public_url(user.avatar_path)) if user.avatar_path else absolute(root, LOGO_PATH)
    posts = public_posts_query(db).filter(Post.owner_id == user.id).limit(PROFILE_REEL_LINKS).all()
    description = describe(user.bio) or describe(f"{person} ({handle}) on ECHO: spatial video and VR reels.")
    person_ld = {"@type": "Person", "name": person, "alternateName": handle, "url": canonical}
    if user.bio.strip():
        person_ld["description"] = user.bio.strip()
    if user.avatar_path:
        person_ld["image"] = image
    profile_ld = {"@context": SCHEMA, "@type": "ProfilePage", "url": canonical, "mainEntity": person_ld}
    if user.created_at is not None:
        profile_ld["dateCreated"] = _iso(user.created_at)
    body: list[tuple[str, str | None]] = [(f"{person} ({handle})", None)]
    if user.bio.strip():
        body.append((user.bio.strip(), None))
    body += _reel_links(posts)
    body.append(("About ECHO", "/about"))
    return PageMeta(
        title=f"{person} ({handle}) · ECHO",
        description=description,
        canonical=canonical,
        og_type="profile",
        image=image,
        json_ld=(profile_ld,),
        body=tuple(body),
    )


def _pack(db: Session, root: str, pack_id: str) -> PageMeta:
    from server.routers.packs import playable_items

    pack = db.get(ReelPack, pack_id)
    if pack is None or pack.deleted_at is not None or pack.status != "published":
        return _not_found(root)
    owner = _active_owner(db, pack.owner_id)
    if owner is None:
        return _not_found(root)
    canonical = f"{root}/packs/{pack.id}"
    if pack.visibility != "public":
        return PageMeta(
            title="Reel Pack · ECHO",
            canonical=canonical,
            robots=NOINDEX,
            image=absolute(root, LOGO_PATH),
            body=(("Reel Pack", None), ("A Reel Pack shared by link on ECHO.", None), ("About ECHO", "/about")),
        )
    posts = [item.post for item in playable_items(pack) if item.post.visibility == "public"]
    if not posts:
        return _not_found(root)
    handle = f"@{owner.username}"
    title = f"{pack.title} · Reel Pack by {handle} · ECHO"
    description = describe(pack.description) or describe(f"A Reel Pack of {len(posts)} reels by {handle} on ECHO.")
    cover = next((post for post in posts if post.id == pack.cover_post_id), posts[0])
    from server.social.services import shared_preview_urls

    image = absolute(root, shared_preview_urls(cover).get("poster_url")) or absolute(root, LOGO_PATH)
    item_list = {
        "@context": SCHEMA,
        "@type": "ItemList",
        "name": pack.title,
        "url": canonical,
        "numberOfItems": len(posts),
        "itemListElement": [
            {"@type": "ListItem", "position": index, "url": f"{root}/reels/{post.id}", "name": reel_name(post) or "A reel"}
            for index, post in enumerate(posts, start=1)
        ],
    }
    body: list[tuple[str, str | None]] = [(pack.title, None)]
    if pack.description.strip():
        body.append((pack.description.strip(), None))
    body.append((f"Reel Pack by {owner.display_name.strip() or owner.username} ({handle})", f"/profile/{owner.username_norm}"))
    body += _reel_links(posts)
    body.append(("About ECHO", "/about"))
    return PageMeta(title=title, description=description, canonical=canonical, image=image, json_ld=(item_list,), body=tuple(body))


def resolve(path: str, query: dict[str, str], root: str, db: Session) -> PageMeta:
    """The page a crawler sees at *path* (no trailing slash handling here)."""
    parts = [unquote(part) for part in path.split("/") if part]
    if parts == ["reels"] and query.get("post"):
        return _reel(db, root, query["post"])
    if len(parts) == 2 and parts[0] == "reels" and parts[1] != "immersive-preview":
        return _reel(db, root, parts[1])
    if len(parts) == 2 and parts[0] == "profile":
        return _profile(db, root, parts[1])
    if len(parts) == 2 and parts[0] == "packs" and parts[1] != "new":
        return _pack(db, root, parts[1])
    return _not_found(root)
