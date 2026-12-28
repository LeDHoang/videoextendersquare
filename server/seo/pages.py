"""Map a request path to the PageMeta a crawler should see.

Index rules (docs/superpowers/specs/2026-12-13-seo-crawler-readability-design.md):
missing, deleted, draft and suspended-owner content is a 404; private reels and
unlisted packs answer 200 with a generic noindex page that names nothing.
"""

from __future__ import annotations

from datetime import timezone
from types import SimpleNamespace
from urllib.parse import quote

from sqlalchemy import func
from sqlalchemy.orm import Session, joinedload, selectinload

from server.media_store import public_url
from server.social.auth import avatar_url
from server.social.geo import location_key
from server.social.models import Post, PostTag, ReelPack, ReelPackItem, Tag, User

from .about_text import ABOUT_FAQ, ABOUT_INTRO, ABOUT_SECTIONS
from .cache import cached_sitemap
from .content import GUIDES, WATCH_PAGES
from .landing_text import (
    HOME_HEADING,
    HOME_INTRO,
    HOME_SECTIONS,
    SHARE_FAQ,
    SHARE_HEADING,
    SHARE_INTRO,
    SHARE_SECTIONS,
    SOCIAL_FAQ,
    SOCIAL_HEADING,
    SOCIAL_INTRO,
    SOCIAL_SECTIONS,
)
from .meta import CARD_PATH, DEFAULT_DESCRIPTION, LOGO_PATH, Heading, PageMeta, absolute, describe

SCHEMA = "https://schema.org"
NOINDEX = "noindex,follow"
# A pack page reads its items, their posts and the posts' owners in one extra query.
_PACK_ITEMS = selectinload(ReelPack.items).joinedload(ReelPackItem.post).joinedload(Post.owner)
# "ECHO" alone is shared by many brands, and Google showed the bare domain as the site name while
# this said "ECHO" (seen 2026-12-23), so the name engines read is the full one.
BRAND_NAME = "ECHO Multiverse"
BRAND_ALTERNATE_NAMES = ["ECHO", "echomultiverse", "echomultiverse.com"]
# ECHO's own social profiles. List only live ones (docs/seo-presence.md).
BRAND_PROFILES = ["https://x.com/EchoMultiHQ", "https://www.instagram.com/echomultiversehq/"]
PROFILE_REEL_LINKS = 20
LIST_REEL_LINKS = 20
# A watch page is the way in to every reel of its format, so it links many more.
WATCH_REEL_LINKS = 200
# A tag or place with fewer reels opens for people but stays out of search and the sitemap: most tags
# hold one reel, and a new site's few crawler visits should go to its fuller pages.
MIN_LIST_REELS = 3
HUB_TAG_LINKS = 30
HUB_PLACE_LINKS = 20
HUB_PACK_LINKS = 20
# Hub pages: their crawler copy lists the newest reels, tags, places and packs, so it is
# not an empty shell (Google rejected a bare /explore as a soft 404 on 2026-12-14).
HUB_PATHS = frozenset({"/explore", "/reels"})

# Fixed public pages: path -> (title, description).
FIXED_PAGES = {
    "/explore": ("Explore 360°, VR180 and 3D video · ECHO",
                 "Browse 360°, VR180 and 3D reels on ECHO by tag, by place and in Reel Packs."),
    "/reels": ("Watch VR180 and 360° video reels · ECHO",
               "The ECHO feed: short VR180, 360° and 3D videos, one after another. Watch on a phone or laptop, "
               "or step inside on a Meta Quest."),
    "/pricing": ("Pricing · ECHO", "What is free on ECHO and what ECHO Credits pay for."),
    "/terms": ("Terms of Service · ECHO", "The terms for using ECHO."),
    "/privacy": ("Privacy Policy · ECHO", "What data ECHO collects and how it is used."),
    "/rules": ("Community rules · ECHO", "What you can post and send on ECHO."),
    "/support": ("Support · ECHO", "Get help with ECHO or appeal a moderation decision."),
    "/guides": ("Guides to VR180 and 360° video · ECHO",
                "Guides, answers and articles on VR180 and 360° video: smaller files, videos that look flat, watching "
                "on a phone or a Quest, and turning flat video into VR."),
}
# /reels is the feed itself, so its crawler copy says how the feed works and shows each
# reel's creator and caption; /explore keeps the plain lists. With the same list on both,
# Google left /reels "Crawled - currently not indexed" (2026-12-16).
FEED_INTRO = (
    "Reels play one after another: swipe or scroll to the next one. Like a reel, comment, follow its creator "
    "or send it to a friend in messages. On a Meta Quest, Enter VR puts you inside a 360°, VR180 or 3D reel. "
    "On a phone or laptop they play as normal reels, and LOOK AROUND lets you drag the view of a 180° or 360° one."
)

# Pages that exist for people but must stay out of search indexes.
NOINDEX_PATHS = frozenset({
    "/login", "/signup", "/verify-email", "/confirm-email", "/forgot-password", "/reset-password", "/upload", "/messages",
    "/wallet", "/moderation", "/packs/new", "/image", "/video", "/reels/immersive-preview",
})


def _not_found(root: str) -> PageMeta:
    return PageMeta(
        status=404,
        title="Page not found · ECHO",
        robots=NOINDEX,
        image=absolute(root, CARD_PATH),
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


_WATCH_PROJECTIONS = {"equirect180": "/vr180-videos", "equirect360": "/360-videos"}


def _format_label(post: Post) -> str:
    image = post.media_type == "image"
    if post.projection == "equirect180":
        return "VR180 photo" if image else "VR180 video"
    if post.projection == "equirect360":
        return "360° photo" if image else "360° video"
    if (post.stereo_layout or "mono") != "mono":
        return "3D photo" if image else "3D video"
    return "Photo" if image else "Video"


def _is_vr(post: Post) -> bool:
    """180°, 360° or 3D: a format people search for, so the page names it."""
    return post.projection in ("equirect180", "equirect360") or (post.stereo_layout or "mono") != "mono"


def preview_video_url(root: str, urls: dict) -> str:
    """The small web rendition of a video, or '' when only the full original exists.

    shared_preview_urls falls back to the original (possibly 4K/8K VR180);
    crawlers must not be pointed at that.
    """
    preview = urls.get("preview_url") or ""
    return absolute(root, preview) if preview.endswith("-explore.mp4") else ""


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
    logo = absolute(root, CARD_PATH)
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
    byline = f"{_format_label(post)} by {handle}"
    if _is_vr(post):
        title = f"{name} · {byline} · ECHO" if name else f"{byline} · ECHO"
    else:
        title = f"{name} by {handle} · ECHO" if name else f"A reel by {handle} · ECHO"
    summary = byline
    if tags:
        summary += " · " + " ".join(f"#{tag}" for tag in tags)
    if place:
        summary += f" · {place}"
    summary += " on ECHO"
    caption = post.caption.strip()
    description = describe(f"{byline}: {caption}" if caption and _is_vr(post) else caption) or describe(summary)

    urls = shared_preview_urls(post)
    is_video = post.media_type != "image"
    poster = absolute(root, urls.get("poster_url"))
    image = poster or logo
    video = preview_video_url(root, urls) if is_video else ""

    media = {
        "@context": SCHEMA,
        "@type": "VideoObject" if is_video else "ImageObject",
        "name": name or f"A reel by {handle}",
        "description": description,
        "thumbnailUrl": image,
        "uploadDate": _iso(post.created_at),
        "url": canonical,
        "author": {"@type": "Person", "name": person, "alternateName": handle, "url": profile},
        "interactionStatistic": [
            {"@type": "InteractionCounter", "interactionType": f"{SCHEMA}/LikeAction", "userInteractionCount": post.like_count or 0},
            {"@type": "InteractionCounter", "interactionType": f"{SCHEMA}/WatchAction", "userInteractionCount": post.view_count or 0},
        ],
    }
    if not is_video:
        media["contentUrl"] = absolute(root, public_url(post.media_path))
    elif video:
        media["contentUrl"] = video
    if is_video and post.duration_ms:
        media["duration"] = f"PT{post.duration_ms / 1000:.1f}S"
    if post.width and post.height:
        media["width"], media["height"] = post.width, post.height
    keywords = [*([_format_label(post)] if _is_vr(post) else []), *tags]
    if keywords:
        media["keywords"] = ", ".join(keywords)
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
    if caption:
        body.append((caption[:500], None))
    body.append((f"{_format_label(post) + ' by' if _is_vr(post) else 'By'} {person} ({handle})",
                 f"/profile/{owner.username_norm}"))
    body += [(f"#{tag}", f"/explore/tag/{quote(tag)}") for tag in tags]
    if place:
        body.append((place, f"/explore/location/{quote(location_key(city, country))}"))
    if is_video and post.projection in _WATCH_PROJECTIONS:
        path = _WATCH_PROJECTIONS[post.projection]
        body.append((f"More {WATCH_PAGES[path]['heading']}", path))
    body.append(("About ECHO", "/about"))

    return PageMeta(
        title=title,
        description=description,
        canonical=canonical,
        og_type="video.other" if is_video else "article",
        image=image,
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
    image = absolute(root, avatar_url(user)) if user.avatar_path else absolute(root, CARD_PATH)
    posts = public_posts_query(db).filter(Post.owner_id == user.id).limit(PROFILE_REEL_LINKS).all()
    description = describe(user.bio) or describe(f"{person} ({handle}) on ECHO: VR180, 360° and 3D video reels.")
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
        robots="index,follow" if posts else NOINDEX,
        og_type="profile",
        image=image,
        json_ld=(profile_ld,),
        body=tuple(body),
    )


def pack_public_posts(pack: ReelPack) -> list[Post]:
    """The pack's playable public reels, in pack order (what a crawler may see)."""
    from server.routers.packs import playable_items

    return [item.post for item in playable_items(pack) if item.post.visibility == "public"]


def public_packs(db: Session) -> list[tuple[ReelPack, list[Post]]]:
    """Indexable packs (published, public, active owner, at least one public reel) by id."""
    packs = (
        db.query(ReelPack)
        .join(User, User.id == ReelPack.owner_id)
        .filter(
            ReelPack.deleted_at.is_(None),
            ReelPack.status == "published",
            ReelPack.visibility == "public",
            User.status == "active",
        )
        .options(_PACK_ITEMS)
        .order_by(ReelPack.id)
    )
    return [(pack, posts) for pack in packs if (posts := pack_public_posts(pack))]


def _pack(db: Session, root: str, pack_id: str) -> PageMeta:
    pack = db.get(ReelPack, pack_id, options=[_PACK_ITEMS])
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
            image=absolute(root, CARD_PATH),
            body=(("Reel Pack", None), ("A Reel Pack shared by link on ECHO.", None), ("About ECHO", "/about")),
        )
    posts = pack_public_posts(pack)
    if not posts:
        return _not_found(root)
    handle = f"@{owner.username}"
    title = f"{pack.title} · Reel Pack by {handle} · ECHO"
    description = describe(pack.description) or describe(f"A Reel Pack of {len(posts)} reels by {handle} on ECHO.")
    cover = next((post for post in posts if post.id == pack.cover_post_id), posts[0])
    from server.social.services import shared_preview_urls

    image = absolute(root, shared_preview_urls(cover).get("poster_url")) or absolute(root, CARD_PATH)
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


def _organization(root: str) -> dict:
    return {"@context": SCHEMA, "@type": "Organization", "name": BRAND_NAME, "alternateName": BRAND_ALTERNATE_NAMES,
            "url": f"{root}/", "logo": absolute(root, LOGO_PATH), "description": DEFAULT_DESCRIPTION,
            "sameAs": BRAND_PROFILES}


def _section_body(sections) -> list[tuple[str, str | None]]:
    """(heading, paragraphs) sections as body entries."""
    return [entry for heading, paragraphs in sections
            for entry in ((Heading(heading), None), *((text, None) for text in paragraphs))]


def _faq_page(faq) -> dict:
    return {
        "@context": SCHEMA,
        "@type": "FAQPage",
        "mainEntity": [
            {"@type": "Question", "name": question, "acceptedAnswer": {"@type": "Answer", "text": answer}}
            for question, answer in faq
        ],
    }


def _home(root: str) -> PageMeta:
    website = {"@context": SCHEMA, "@type": "WebSite", "name": BRAND_NAME, "alternateName": BRAND_ALTERNATE_NAMES,
               "url": f"{root}/", "description": DEFAULT_DESCRIPTION}
    return PageMeta(
        title="ECHO Multiverse: VR social media for VR180 and 360° video",
        canonical=f"{root}/",
        image=absolute(root, CARD_PATH),
        json_ld=(website, _organization(root)),
        body=((HOME_HEADING, None), (HOME_INTRO, None), ("Post your video", "/signup"), ("Watch reels", "/reels"),
              *_section_body(HOME_SECTIONS), (SHARE_HEADING, "/share-vr180-360-video"),
              (SOCIAL_HEADING, "/vr-social-media"), *_content_links(), ("Explore reels", "/explore"),
              ("About ECHO", "/about")),
    )


# Search landing pages: path -> (title, description, heading, intro, sections, faq). Each answers one
# question a visitor has; near-copies for more keywords would be doorway pages, which Google removes.
LANDING_PAGES = {
    "/share-vr180-360-video": (
        "How to share VR180 and 360° video online · ECHO",
        "Post VR180, 360° and 3D video for free. Which files work, how to keep the VR view right, "
        "and how people watch your link on a phone or a Meta Quest.",
        SHARE_HEADING, SHARE_INTRO, SHARE_SECTIONS, SHARE_FAQ,
    ),
    "/vr-social-media": (
        "VR social media for VR180 and 360° video · ECHO",
        "ECHO Multiverse is a social network for VR video: post VR180 and 360° clips, follow creators and comment. "
        "How it differs from VRChat, YouTube and Vimeo.",
        SOCIAL_HEADING, SOCIAL_INTRO, SOCIAL_SECTIONS, SOCIAL_FAQ,
    ),
}


def _landing(root: str, path: str) -> PageMeta:
    title, description, heading, intro, sections, faq = LANDING_PAGES[path]
    other = next(p for p in LANDING_PAGES if p != path)
    body = [(heading, None), (intro, None), *_section_body(sections), (Heading("Questions"), None)]
    for question, answer in faq:
        body += [(question, None), (answer, None)]
    body += [("Post your video", "/signup"), ("Watch reels", "/reels"), (LANDING_PAGES[other][2], other),
             *_content_links(), ("About ECHO", "/about")]
    return PageMeta(title=title, description=description, canonical=root + path, image=absolute(root, CARD_PATH),
                    json_ld=(_faq_page(faq),), body=tuple(body))


def _content_links() -> list[tuple[str, str]]:
    return [*((page["heading"], path) for path, page in WATCH_PAGES.items()), ("Guides", "/guides")]


def _watch(db: Session, root: str, path: str) -> PageMeta:
    """A page of the videos in one format (web/src/pages/WatchPage.jsx)."""
    page = WATCH_PAGES[path]
    projection = next(key for key, value in _WATCH_PROJECTIONS.items() if value == path)
    posts = (
        public_posts_query(db)
        .filter(Post.projection == projection, Post.media_type != "image")
        .limit(WATCH_REEL_LINKS)
        .all()
    )
    collection = {
        "@context": SCHEMA,
        "@type": "CollectionPage",
        "name": page["heading"],
        "url": root + path,
        "description": page["description"],
        "hasPart": [{"@type": "CreativeWork", "url": f"{root}/reels/{post.id}", "name": reel_name(post) or "A reel"}
                    for post in posts[:LIST_REEL_LINKS]],
    }
    body = [(page["heading"], None), (page["intro"], None), (Heading(page["wall"]), None), *_reel_links(posts), *_section_body(page["sections"]),
            *(link for link in _content_links() if link[1] != path), (SHARE_HEADING, "/share-vr180-360-video"),
            ("About ECHO", "/about")]
    return PageMeta(title=page["title"], description=page["description"], canonical=root + path,
                    image=absolute(root, CARD_PATH), json_ld=(collection,), body=tuple(body))


def _guides(root: str) -> PageMeta:
    title, description = FIXED_PAGES["/guides"]
    body: list[tuple[str, str | None]] = [(title.removesuffix(" · ECHO"), None), (description, None)]
    for path, guide in GUIDES.items():
        body += [(guide["heading"], path), (guide["summary"], None)]
    body += [(SHARE_HEADING, "/share-vr180-360-video"), ("About ECHO", "/about")]
    return PageMeta(title=title, description=description, canonical=f"{root}/guides",
                    image=absolute(root, CARD_PATH), body=tuple(body))


def _guide(root: str, path: str) -> PageMeta:
    guide = GUIDES[path]
    body: list[tuple[str, str | None]] = [(guide["heading"], None), (guide["intro"], None)]
    for section in guide["sections"]:
        body.append((Heading(section["heading"]), None))
        texts = [*section.get("paragraphs", []), *section.get("steps", [])]
        if "table" in section:
            texts += [": ".join((row[0], ", ".join(row[1:]))) for row in section["table"]["rows"]]
        texts += [*([section["code"]] if "code" in section else []), *section.get("after", [])]
        body += [(text, None) for text in texts]
        body += [(text, href) for text, href in section.get("links", [])]
    faq = [tuple(pair) for pair in guide.get("faq", [])]
    if faq:
        body.append((Heading("Questions"), None))
        for question, answer in faq:
            body += [(question, None), (answer, None)]
    body += [("Guides", "/guides"), ("About ECHO", "/about")]
    organization = {"@type": "Organization", "name": BRAND_NAME, "url": f"{root}/"}
    article = {
        "@context": SCHEMA,
        "@type": "Article",
        "headline": guide["heading"],
        "description": guide["description"],
        "url": root + path,
        "image": absolute(root, CARD_PATH),
        "datePublished": guide["published"],
        "author": organization,
        "publisher": organization,
    }
    # An answer page's own question and its first answer are the page's heading and intro.
    questions = [(guide["heading"], guide["intro"])] if guide.get("kind") == "answer" else []
    questions += faq
    json_ld = (article, _faq_page(questions)) if questions else (article,)
    return PageMeta(title=guide["title"], description=guide["description"], canonical=root + path, og_type="article",
                    image=absolute(root, CARD_PATH), json_ld=json_ld, body=tuple(body))


def _about(root: str) -> PageMeta:
    body: list[tuple[str, str | None]] = [("About ECHO Multiverse", None), (ABOUT_INTRO, None)]
    for heading, text in ABOUT_SECTIONS:
        body += [(Heading(heading), None), (text, None)]
    body.append((Heading("Questions"), None))
    for question, answer in ABOUT_FAQ:
        body += [(question, None), (answer, None)]
    body += [("Pricing", "/pricing"), ("Watch reels", "/reels"), ("Explore", "/explore"),
             *((page[2], path) for path, page in LANDING_PAGES.items()), *_content_links()]
    return PageMeta(
        title="About ECHO Multiverse",
        description=describe(ABOUT_INTRO),
        canonical=f"{root}/about",
        image=absolute(root, CARD_PATH),
        json_ld=(_organization(root), _faq_page(ABOUT_FAQ)),
        body=tuple(body),
    )


# /pricing in words for crawlers that do not run JavaScript (most AI assistants): the React page
# loads its packs and job prices from the billing API, so its server copy had no price at all.
PRICING_FREE = (
    "Watching reels, Explore and Reel Packs, on a phone, a laptop or a headset.",
    "Posting, sharing, likes, comments and messages.",
    "Processing that runs on ECHO's own server when you upload.",
)
PRICING_TASKS = {
    "video_extend": "Widen a video",
    "video_upscale": "Upscale a video",
    "video_extend_plus": "Make a 180° VR video",
    "image_extend": "Widen a photo",
    "image_upscale": "Upscale a photo",
}


def _pricing(db: Session, root: str) -> PageMeta:
    # The same sources as /api/billing/catalog and /api/billing/price-examples, so no figure is typed here.
    from server.billing.price_examples import REFERENCE, price_examples
    from server.billing.service import flag_enabled
    from server.billing.stripe_service import catalog as pack_catalog
    from server.extend_plus import config as extend_plus_config

    title, description = FIXED_PAGES["/pricing"]
    body: list[tuple[str, str | None]] = [
        ("Pricing", None), ("Free to watch. Pay only when you transform a clip with cloud AI.", None),
        (Heading("Free"), None), *((line, None) for line in PRICING_FREE),
        (Heading("Credit packs"), None),
    ]
    if not (flag_enabled("SX_CREDITS_ENABLED") and flag_enabled("SX_STRIPE_ENABLED")):
        body.append(("Buying credits opens soon. These are the packs it will start with.", None))
    for pack in pack_catalog():
        cents = pack["amount_cents"]
        price = f"${cents / 100:.2f}" if cents % 100 else f"${cents // 100}"
        body.append((f"{pack['credits']:,} ECHO Credits for {price}, a one-time purchase.", None))
    body.append(("1 credit = $0.01 of cloud work. Credits never expire, are non-transferable and have no cash value.", None))
    extend_plus = extend_plus_config.enabled() and extend_plus_config.access(db) == "all"
    examples = price_examples(extend_plus=extend_plus)
    if examples:
        clip, photo = REFERENCE["video"], REFERENCE["image"]
        body += [(Heading("What a job costs"), None),
                 (f"Example prices for a {clip['seconds']} s vertical video ({clip['width']}×{clip['height']}) "
                  f"and a vertical photo ({photo['width']}×{photo['height']}). You see the exact price before "
                  "every job.", None)]
        for task, label in PRICING_TASKS.items():
            for row in (row for row in examples if row["task"] == task):
                option = row["option"][:-1] + "K" if row["option"].lower().endswith("k") else row["option"]
                option = f", {option}" if option else ""
                body.append((f"{label} with {row['label']}{option}: {row['credits']:,} credits (${row['usd']}).", None))
    body += [("Terms", "/terms"), ("About ECHO", "/about")]
    return PageMeta(title=title, description=description, canonical=f"{root}/pricing", image=absolute(root, CARD_PATH),
                    body=tuple(body))


def _fixed(root: str, path: str) -> PageMeta:
    title, description = FIXED_PAGES[path]
    return PageMeta(title=title, description=description, canonical=root + path, image=absolute(root, CARD_PATH),
                    body=((title.removesuffix(" · ECHO"), None), (description, None), ("About ECHO", "/about")))


def _feed(db: Session, root: str) -> PageMeta:
    title, description = FIXED_PAGES["/reels"]
    posts = public_posts_query(db).limit(LIST_REEL_LINKS).all()
    handles = dict(db.query(User.id, User.username).filter(User.id.in_({post.owner_id for post in posts})).all())
    body: list[tuple[str, str | None]] = [(title.removesuffix(" · ECHO"), None), (description, None),
                                          (FEED_INTRO, None)]
    if posts:
        body.append((Heading("In the feed now"), None))
    for post in posts:
        name = reel_name(post) or "A reel"
        body.append((f"{name} by @{handles[post.owner_id]}", f"/reels/{post.id}"))
        caption = describe(post.caption, 200)
        if caption and caption != name:
            body.append((caption, None))
    body += [("Browse tags, places and Reel Packs on Explore", "/explore"), ("About ECHO", "/about")]
    collection = {
        "@context": SCHEMA,
        "@type": "CollectionPage",
        "name": title.removesuffix(" · ECHO"),
        "url": f"{root}/reels",
        "description": description,
        "hasPart": [{"@type": "CreativeWork", "url": f"{root}/reels/{post.id}", "name": reel_name(post) or "A reel"}
                    for post in posts],
    }
    return PageMeta(title=title, description=description, canonical=f"{root}/reels", image=absolute(root, CARD_PATH),
                    json_ld=(collection,), body=tuple(body))


def _hub(db: Session, root: str, path: str) -> PageMeta:
    title, description = FIXED_PAGES[path]
    posts = public_posts_query(db).limit(LIST_REEL_LINKS).all()
    tags = (
        public_posts_query(db).order_by(None)
        .join(PostTag, PostTag.post_id == Post.id)
        .join(Tag, Tag.id == PostTag.tag_id)
        .filter(Tag.blocked_at.is_(None), Tag.slug != "")
        .with_entities(Tag.slug, func.count(Post.id).label("reels"))
        .group_by(Tag.slug)
        .order_by(func.count(Post.id).desc(), Tag.slug)
        .limit(HUB_TAG_LINKS)
        .all()
    )
    places = sorted(public_places(db).items(), key=lambda item: (-len(item[1]["posts"]), item[0]))[:HUB_PLACE_LINKS]
    packs = public_packs(db)[:HUB_PACK_LINKS]
    body: list[tuple[str, str | None]] = [(title.removesuffix(" · ECHO"), None), (description, None)]
    if posts:
        body += [(Heading("Latest reels"), None), *_reel_links(posts)]
    if tags:
        body += [(Heading("Popular tags"), None), *[(f"#{slug}", f"/explore/tag/{quote(slug)}") for slug, _ in tags]]
    if places:
        body += [(Heading("Places"), None), *[(", ".join(p for p in (place["city"], place["country"]) if p),
                                      f"/explore/location/{quote(key)}") for key, place in places]]
    if packs:
        body += [(Heading("Reel Packs"), None), *[(pack.title or "A Reel Pack", f"/packs/{pack.id}") for pack, _ in packs]]
    body.append(("About ECHO", "/about"))
    collection = {
        "@context": SCHEMA,
        "@type": "CollectionPage",
        "name": title.removesuffix(" · ECHO"),
        "url": root + path,
        "description": description,
        "hasPart": [{"@type": "CreativeWork", "url": f"{root}/reels/{post.id}", "name": reel_name(post) or "A reel"}
                    for post in posts],
    }
    return PageMeta(title=title, description=description, canonical=root + path, image=absolute(root, CARD_PATH),
                    json_ld=(collection,), body=tuple(body))


def _noindex(root: str, path: str) -> PageMeta:
    return PageMeta(title="ECHO", canonical=root + path, robots=NOINDEX, image=absolute(root, CARD_PATH))


def _collection(root: str, canonical: str, title: str, description: str, posts) -> PageMeta:
    collection = {
        "@context": SCHEMA,
        "@type": "CollectionPage",
        "name": title.removesuffix(" · ECHO"),
        "url": canonical,
        "description": description,
        "hasPart": [{"@type": "CreativeWork", "url": f"{root}/reels/{post.id}", "name": reel_name(post) or "A reel"}
                    for post in posts],
    }
    body = [(title.removesuffix(" · ECHO"), None), (description, None), *_reel_links(posts), ("About ECHO", "/about")]
    return PageMeta(title=title, description=description, canonical=canonical, image=absolute(root, CARD_PATH),
                    robots="index,follow" if len(posts) >= MIN_LIST_REELS else NOINDEX,
                    json_ld=(collection,), body=tuple(body))


def tag_slug(value: str) -> str:
    from server.routers.reels import _tag_slug

    return _tag_slug(value)


def _tag(db: Session, root: str, raw: str) -> PageMeta:
    slug = tag_slug(raw)
    tag = db.query(Tag).filter(Tag.slug == slug, Tag.blocked_at.is_(None)).first() if slug else None
    if tag is None:
        return _not_found(root)
    posts = (
        public_posts_query(db)
        .join(PostTag, PostTag.post_id == Post.id)
        .filter(PostTag.tag_id == tag.id)
        .limit(LIST_REEL_LINKS)
        .all()
    )
    if not posts:
        return _not_found(root)
    return _collection(root, f"{root}/explore/tag/{quote(tag.slug)}", f"#{tag.name} spatial video and VR reels · ECHO",
                       f"Reels tagged #{tag.name} on ECHO: 360°, VR180, 3D and flat video you can watch on screen or in VR.", posts)


def public_places(db: Session) -> dict[str, dict]:
    """Places with public reels, by location key: city, country and the posts, newest first.

    Built from the posts' location column (no index exists on it) in one pass,
    then shared by every place page and the places sitemap through the
    sitemap cache, so an unknown place costs no query.
    """

    def build() -> dict[str, dict]:
        places: dict[str, dict] = {}
        for post in public_posts_query(db):
            city, country = _place(post)
            key = location_key(city, country)
            if key:
                light = SimpleNamespace(id=post.id, title=post.title, caption=post.caption, created_at=post.created_at)
                places.setdefault(key, {"city": city, "country": country, "posts": []})["posts"].append(light)
        return places

    return cached_sitemap("public-places", build)


def _location(db: Session, root: str, raw: str) -> PageMeta:
    city, _, country = raw.partition("--")
    key = location_key(city.replace("-", " "), country.replace("-", " ")) if "--" in raw else location_key(raw.replace("-", " "), "")
    place = public_places(db).get(key)
    if place is None:
        return _not_found(root)
    name = ", ".join(part for part in (place["city"], place["country"]) if part)
    return _collection(root, f"{root}/explore/location/{quote(key)}", f"{name} reels · ECHO",
                       f"Reels from {name} on ECHO: 360°, VR180, 3D and flat video you can watch on screen or in VR.",
                       place["posts"][:LIST_REEL_LINKS])


def resolve(path: str, query: dict[str, str], root: str, db: Session) -> PageMeta:
    """The page a crawler sees at *path* (no trailing slash handling here)."""
    # The router has already decoded the path once; decoding again would make %25-escaped URLs answer too.
    parts = [part for part in path.split("/") if part]
    # Route words match in any case, as in the React router; ids and names keep theirs.
    for index in range(min(len(parts), 2 if parts and parts[0].casefold() == "explore" else 1)):
        parts[index] = parts[index].casefold()
    clean = "/" + "/".join(parts)
    if clean == "/":
        return _home(root)
    if clean == "/about":
        return _about(root)
    if clean in LANDING_PAGES:
        return _landing(root, clean)
    if clean in WATCH_PAGES:
        return _watch(db, root, clean)
    if clean == "/guides":
        return _guides(root)
    if clean in GUIDES:
        return _guide(root, clean)
    if clean == "/reels" and not query.get("post"):
        return _feed(db, root)
    if clean in HUB_PATHS and clean != "/reels":
        return _hub(db, root, clean)
    if clean == "/pricing":
        return _pricing(db, root)
    if clean in FIXED_PAGES and clean not in HUB_PATHS:
        return _fixed(root, clean)
    if clean in NOINDEX_PATHS:
        return _noindex(root, clean)
    if len(parts) == 2 and parts[0] in ("messages", "settings"):
        return _noindex(root, clean)
    if len(parts) == 3 and parts[0] == "packs" and parts[2] == "edit":
        return _noindex(root, clean)
    if len(parts) == 3 and parts[:2] == ["explore", "tag"]:
        return _tag(db, root, parts[2])
    if len(parts) == 3 and parts[:2] == ["explore", "location"]:
        return _location(db, root, parts[2])
    if parts == ["reels"] and query.get("post"):
        return _reel(db, root, query["post"])
    if len(parts) == 2 and parts[0] == "reels" and parts[1] != "immersive-preview":
        return _reel(db, root, parts[1])
    if len(parts) == 2 and parts[0] == "profile":
        return _profile(db, root, parts[1])
    if len(parts) == 2 and parts[0] == "packs" and parts[1] != "new":
        return _pack(db, root, parts[1])
    return _not_found(root)
