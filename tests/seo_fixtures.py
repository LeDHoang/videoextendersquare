"""A small seeded world for the crawler-page tests (server/seo)."""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server.social.database import Base
from server.social.models import Post, PostTag, ReelPack, ReelPackItem, Tag, User

T0 = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)


def _user(db, username, **fields) -> User:
    user = User(username=username, username_norm=username.casefold(), **fields)
    db.add(user)
    db.flush()
    return user


def _post(db, owner, slug, *, media_type="video", files=None, **fields) -> Post:
    ext = "mp4" if media_type == "video" else "jpg"
    media_path = f"uploads/{owner.username}/{slug}.{ext}"
    post = Post(owner_id=owner.id, media_path=media_path, media_type=media_type, media_files=files, created_at=T0, **fields)
    db.add(post)
    db.flush()
    return post


def _video_files(owner: str, slug: str) -> dict:
    return {f"uploads/{owner}/{slug}-poster.jpg": 1000, f"uploads/{owner}/{slug}-explore.mp4": 1000, f"uploads/{owner}/{slug}.mp4": 1000}


def _pack(db, owner, title, posts, **fields) -> ReelPack:
    pack = ReelPack(owner_id=owner.id, title=title, status=fields.pop("status", "published"), created_at=T0, **fields)
    db.add(pack)
    db.flush()
    for position, post in enumerate(posts):
        db.add(ReelPackItem(pack_id=pack.id, post_id=post.id, position=position))
    return pack


@pytest.fixture
def seo_world(tmp_path):
    from server.seo.cache import clear_cache

    clear_cache()  # the place index and sitemaps are cached per process; start each world clean
    engine = create_engine("sqlite:///" + str(tmp_path / "seo.db"), connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    with factory() as db:
        alice = _user(db, "alice", display_name="Alice Ng", bio="Rain, neon and VR180.")
        bob = _user(db, "bob", display_name="Bob", status="suspended")
        archive = _user(db, "echo_archive", display_name="ECHO Archive", account_type="system")
        carol = _user(db, "carol", display_name="Carol")  # has posted nothing public
        tokyo_place = {"city": "Tokyo", "country": "Japan", "lat": 35.68, "lon": 139.76}
        posts = SimpleNamespace(
            video=_post(db, alice, "rain", title="Rain in Tokyo", caption="Night rain in Shinjuku #tokyo #vr180",
                        location=tokyo_place, duration_ms=5100, width=3840, height=3840, projection="180",
                        like_count=7, view_count=120, files=_video_files("alice", "rain")),
            image=_post(db, alice, "street", media_type="image", title="Street", caption="A quiet street",
                        location=tokyo_place, width=1080, height=1350, files={"uploads/alice/street.jpg": 1000}),
            private=_post(db, alice, "secret", title="Secret sunset", caption="only for friends",
                          visibility="private", files=_video_files("alice", "secret")),
            deleted=_post(db, alice, "gone", title="Gone", deleted_at=T0, files={}),
            draft=_post(db, alice, "draft", title="Draft", status="draft", files={}),
            bobs=_post(db, bob, "bobclip", title="Bob clip", files={}),
            noposter=_post(db, alice, "noposter", files={}),
            archived=_post(db, archive, "old", title="From the archive", location=tokyo_place, files={}),
            carols=_post(db, carol, "hidden", title="Carol draft", status="draft", files={}),
            lone=_post(db, archive, "lone", title="Alone in Oslo", location={"city": "Oslo", "country": "Norway"}, files={}),
        )
        tags = SimpleNamespace(
            tokyo=Tag(name="tokyo", slug="tokyo"),
            vr180=Tag(name="vr180", slug="vr180"),
            banned=Tag(name="banned", slug="banned", blocked_at=T0),
        )
        db.add_all([tags.tokyo, tags.vr180, tags.banned])
        db.flush()
        for tag in (tags.tokyo, tags.vr180, tags.banned):
            db.add(PostTag(post_id=posts.video.id, tag_id=tag.id))
        # Tokyo has three public reels, as a tag and as a place; #vr180 and Oslo have one each.
        for post in (posts.private, posts.image, posts.noposter):
            db.add(PostTag(post_id=post.id, tag_id=tags.tokyo.id))
        packs = SimpleNamespace(
            public_pack=_pack(db, alice, "Tokyo nights", [posts.video, posts.private, posts.bobs],
                              description="Rainy nights in Tokyo."),
            unlisted_pack=_pack(db, alice, "Friends only", [posts.video], visibility="unlisted"),
            draft_pack=_pack(db, alice, "Work in progress", [posts.video], status="draft"),
        )
        db.commit()
    world = SimpleNamespace(session_factory=factory, engine=engine, users=SimpleNamespace(alice=alice, bob=bob, archive=archive),
                            posts=posts, packs=packs, tags=tags)
    yield world
    clear_cache()
    engine.dispose()


REPO = __import__("pathlib").Path(__file__).resolve().parents[1]


@pytest.fixture
def spa_client(seo_world, tmp_path, monkeypatch):
    """The SPA catch-all (with CSP nonces) over the seeded world, rooted at http://testserver."""
    import shutil

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from server import app as app_module
    from server.security_headers import SecurityHeadersMiddleware
    from server.seo.cache import clear_cache
    from server.social import database

    monkeypatch.delenv("SX_PUBLIC_URL", raising=False)
    monkeypatch.setattr(database, "SessionLocal", seo_world.session_factory)
    static = tmp_path / "static"
    (static / "assets").mkdir(parents=True)
    shutil.copy(REPO / "web" / "index.html", static / "index.html")
    for name in ("robots.txt", "llms.txt", "logo-echo-glass.png", "og-card.png"):
        if (REPO / "web" / "public" / name).exists():
            shutil.copy(REPO / "web" / "public" / name, static / name)
    application = FastAPI()
    application.add_middleware(SecurityHeadersMiddleware)
    app_module.include_seo_routes(application)
    app_module.mount_spa(application, static)
    clear_cache()
    yield TestClient(application)
    clear_cache()
