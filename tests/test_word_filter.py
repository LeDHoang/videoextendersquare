"""The word filter: what it finds, what it leaves alone, and every route that saves public text."""

from __future__ import annotations

import re
import time
import unicodedata
from pathlib import Path

from argon2 import PasswordHasher
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server import word_filter
from server.blocked_words import ALLOWED, BLOCKED
from server.routers import image as image_router
from server.routers import messages, packs, social, uploads
from server.social import auth
from server.social.database import Base, get_db
from server.social.models import Comment, Post, PostTag, ReelPack, Tag, User
from verified_signup import register_verified

TERMS = [term.rstrip("*") for group in BLOCKED.values() for term in group]
PLAIN_TERMS = [term for term in TERMS if term.isascii()]
INSIDE_TERMS = [term.rstrip("*").replace(" ", "") for group in BLOCKED.values() for term in group if term.endswith("*")]

LEET = str.maketrans("oileast", "0113457")


def leet(term: str) -> str:
    """Digits for letters. A word that would be all digits keeps its letters: the filter reads that as a number."""
    words = [(word, word.translate(LEET)) for word in term.split(" ")]
    return " ".join(word if changed.replace("'", "").isdigit() else changed for word, changed in words)


CYRILLIC = str.maketrans("aeopcxyki", "аеорсхукі")
GREEK = str.maketrans("aeoik", "αεοικ")
FULL_WIDTH = str.maketrans({chr(code): chr(code + 0xFEE0) for code in range(ord("a"), ord("z") + 1)})
EVASIONS = {
    "capitals": str.upper,
    "in a sentence": lambda term: f"so, {term}! ok",
    "digits": leet,
    "at and dollar": lambda term: re.sub(r"(?<=[a-z])a(?=[a-z])", "@", term).replace("s", "$"),
    "Cyrillic": lambda term: term.translate(CYRILLIC),
    "Greek": lambda term: term.translate(GREEK),
    "full width": lambda term: term.translate(FULL_WIDTH),
    "accents": lambda term: "".join(char + "\u0301" if char in "aeiouy" else char for char in term),
    "zero width": lambda term: "\u200b".join(term),
    "soft hyphens": lambda term: "\u00ad".join(term),
    "spaces": lambda term: " ".join(term.replace(" ", "")),
    "dots": lambda term: ".".join(term.replace(" ", "")),
    "dashes": lambda term: "-".join(term.replace(" ", "")),
    "underscores": lambda term: "_".join(term.replace(" ", "")),
    "digits and dots": lambda term: ".".join(term.replace(" ", "").translate(LEET)),
    "as a username": lambda term: "the_" + term.replace(" ", "_").replace("'", "") + "_88",
    "digits after it": lambda term: term + "88",
    "as a hashtag": lambda term: "#" + term.replace(" ", "").replace("'", ""),
}


@pytest.mark.parametrize("evasion", EVASIONS)
def test_every_term_is_found_however_it_is_written(evasion):
    assert [term for term in PLAIN_TERMS if not word_filter.has_blocked_words(EVASIONS[evasion](term))] == []


def test_terms_with_accents_are_found_in_every_form():
    for term in TERMS:
        for form in ("NFC", "NFD"):
            assert word_filter.has_blocked_words(unicodedata.normalize(form, term).upper()), (term, form)


def test_a_marked_term_is_found_inside_a_longer_name():
    for term in INSIDE_TERMS:
        assert word_filter.has_blocked_words(f"xx{term}zone"), term


def test_stretched_letters_are_found():
    for text in ("niiiiggggeeeerrrr", "nniiggeerr", "faggggotttt", "killl yourselfff"):
        assert word_filter.has_blocked_words(text), text


def test_the_longer_threat_wins_over_the_allowed_phrase_in_it():
    for text in ("you need to kill yourself", "I want you to kill yourself", "dont kill yourself. no, kill yourself"):
        assert word_filter.has_blocked_words(text), text


INNOCENT = [
    # Words that contain a listed one, or part of one.
    "Scunthorpe, Essex and Sussex", "analysis of the assassin's class", "cocktail night", "Charles Dickens",
    "grape therapist", "sniggering at the back", "Snigger, sniggered", "raccoon", "Maine Coon cat", "coon rapids",
    "skyscraper", "the sky's the limit", "huskys", "whiskys", "spicy spices", "epic spicsnspan", "homespics",
    "bookshelf", "gobbledygook", "depth chart depthchart", "pth checkpoint", "shell-mounted", "heshemalecki",
    "upskill yourself", "Skill yourself up", "upskillyourself", "skill_yourself", "icon lol", "retarded_growth",
    # Names and places.
    "Niger", "Nigeria", "Nigerian food", "Río Negro", "Montenegro", "Kike Hernández", "Jeon Jung Gook", "Paki Buenafe",
    "Dick Van Dyke", "Shota Imanaga", "Loli Flores", "Ching He Huang", "Chong Qing", "Fucking, Austria", "Penistone",
    "Mianus River", "Cockburn Street", "Dyker Heights", "Wernigerode", "Jaime Faggioli", "Gay Street",
    # Normal meanings, news and advice.
    "a chink in the armor", "spic and span", "faggots and peas with gravy", "kaffir lime leaves", "cheese pizza",
    "the fire retard line", "flame retarded fabric", "you retard the ignition by two degrees", "en retard",
    "police escort", "Ford Escort", "massage chair", "a happy ending", "white power cable", "tranny fluid",
    "law against child pornography passed", "CSAM report", "How platforms fight child porn", "pedophile arrested",
    "sexual abuse of children: how to help", "minors not allowed", "teen drama", "sex education", "underage drinking",
    "Please don't kill yourself, call 988", "if you want to kill yourself, talk to someone", "you'll kill yourself on that bike",
    "you will kill yourself laughing", "suicide prevention", "this climb will kill you", "Level 1 will kill you",
    "he said the shark would not kill you", "asked to send nudes? tell an adult", "never send nudes", "nude painting",
    "To Kill a Mockingbird", "killer whale", "Kill Bill", "hang yourself upside down",
    # Swearing is allowed.
    "what the fuck", "holy shit", "damn bitch", "kick-ass", "asshole", "bullshit",
    # Technical words and numbers.
    "VR180 3D SBS 8K 60fps", "mp4 h264", "1488 5318008 80085 455", "1k35 5p1", "3.1415926535", "a, b, c, d, e", "s k y",
    "https://example.com/a-b_c?d=1", "user@example.com", "$100 for 5 kits", "C:\\path\\to\\file", "I. K. E. A.",
    # Vietnamese, with and without accents.
    "mới đến Hà Nội", "moi den Ha Noi", "mọi đèn đều sáng", "cho mọi đen đủi qua đi", "mỗi đêm", "đi chợ", "di cho",
    "từ từ đi", "mày từ từ đi", "may tu tu di", "tự nhiên", "khứa", "khua chieng", "các bạn", "cac ban", "buổi sáng",
    "buoi sang", "lớn lên", "lon len", "gọi điện", "goi dien", "gói quà", "phim học sinh", "phim hoc sinh", "trẻ em", "tre em",
    "đụng độ", "dit nhau", "cu Tí", "bạn chích thuốc", "tim ban chich", "bê đê", "đồ mọi nhà", "bản đồ mọi vùng", "sơ đồ thiểu năng",
    "giết thời gian", "tao giết mấy con muỗi", "tao giet may con ga", "tao yêu mày", "cô gái gọi điện", "cảnh sát bắt đường dây gái gọi", "massage chân", "Chúc mừng Giáng sinh",
    # Other scripts, emoji and nothing at all.
    "поехали домой", "καλημέρα", "日本語のタイトル", "สวัสดี", "नमस्ते", "مرحبا", "kyss mig", "👨‍👩‍👧 family", "", " ", "...",
]


@pytest.mark.parametrize("text", [*INNOCENT, *ALLOWED])
def test_innocent_text_passes(text):
    for form in (text, text.upper(), unicodedata.normalize("NFD", text)):
        assert not word_filter.has_blocked_words(form), form


SLOW = {
    "English": "The quick brown fox kills your time ",
    "Vietnamese": "Chúng tôi mới đến đây và rất đẹp trời ",
    "marks": "\u0301\u0323",
    "marks split by zero width": "\u0301\u0323\u0301\u200d",
    "long ligature": "\ufdfa",
    "dots": "a.",
    "single letters": "a ",
    "separators": "-",
    "one letter": "n",
    "start of a term": "nig",
    "nearly a term": "i will kill yo ",
    "nearly a term without spaces": "childpor",
    "allowed words": "snigger ",
    "one long word": "abcdefghij",
    "digits": "1a",
    "emoji": "🔥a",
}


def test_time_grows_with_the_length_only():
    def best(text: str) -> float:
        times = []
        for _ in range(7):
            started = time.process_time()
            word_filter.has_blocked_words(text)
            times.append(time.process_time() - started)
        return min(times)

    texts = {name: "a" + piece * 40_000 for name, piece in SLOW.items()}
    texts["many different characters"] = "".join(map(chr, range(0x4E00, 0x4E00 + 20_000))) * 2
    for name, text in texts.items():
        short, long = best(text[:5_000]), best(text[:40_000])
        # About 1 to 4 ms on a laptop that is busy; the room is for a slow test machine.
        assert short < 0.02, (name, short)
        assert long < short * 8 * 3, (name, short, long)


def test_terms_from_the_environment(monkeypatch):
    assert not word_filter.has_blocked_words("a blorptown trip")
    monkeypatch.setenv("SX_BLOCKED_WORDS", " Blorp*, two words,đỏ quá,, ")
    for text in ("a blorptown trip", "TWO-WORDS", "đỏ quá", "nigger"):
        assert word_filter.has_blocked_words(text), text
    for text in ("two", "do qua", "words two"):
        assert not word_filter.has_blocked_words(text), text


# ── Routes ───────────────────────────────────────────────────────────────────

PASSWORD = "correct-horse-battery"
BAD = "kill yourself"


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("SX_SECURITY_SECRET", "test-only-security-secret")
    monkeypatch.setenv("SX_MESSAGE_ENCRYPTION_KEY", "test-only-message-key-with-at-least-32-chars")
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    monkeypatch.setattr(uploads, "OUTPUT_DIR", Path("output"))
    monkeypatch.setattr(uploads, "UPLOAD_DIR", Path("output") / "uploads")
    engine = create_engine("sqlite:///" + str(tmp_path / "words.db"), connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    application = FastAPI()
    for module in (social, uploads, packs, messages):
        application.include_router(module.router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    with TestClient(application) as test_client:
        test_client.Session = Session
        yield test_client
    image_router.STAGED_UPLOADS.clear()
    engine.dispose()


def signup_body(username: str, **changes) -> dict:
    return {"email": f"{username}@example.com", "username": username, "password": PASSWORD, "accept_terms": True, "confirm_age": True, **changes}


def register(client, username: str) -> dict:
    response = register_verified(client, json=signup_body(username))
    assert response.status_code == 200, response.text
    return response.json()["user"]


def send(client, method: str, path: str, body: dict):
    return client.request(method, path, json=body, headers={"x-csrf-token": client.cookies.get("echo_csrf")})


def assert_refused(response, field: str) -> None:
    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert set(detail) == {"code", "message", "field"}
    assert (detail["code"], detail["field"]) == ("CONTENT_NOT_ALLOWED", field)
    assert "ECHO does not allow" in detail["message"]
    assert "kill" not in detail["message"]


def add_post(client, owner_id: str, path: str = "words/one.webp", **fields) -> str:
    with client.Session() as db:
        post = Post(owner_id=owner_id, media_path=path, media_type="image", status="published", **fields)
        db.add(post)
        db.commit()
        return post.id


@pytest.mark.parametrize("field, value", [("username", "kill_yourself"), ("username", "xkillyourself99"), ("display_name", BAD)])
def test_sign_up(client, field, value):
    # Refused before the limit per account is counted (3 an hour) and before the email is looked up.
    register(client, "taken")
    for email in ("new@example.com", "taken@example.com"):
        body = signup_body("newperson", email=email) | {field: value}
        assert_refused(client.post("/api/auth/register", json=body), field)
    with client.Session() as db:
        assert db.query(User).count() == 1


@pytest.mark.parametrize("field, value", [("display_name", BAD), ("bio", BAD), ("website", "https://kill-yourself.example.com")])
def test_profile(client, field, value):
    user = register(client, "person")
    before = client.get("/api/auth/me").json()["user"]
    assert_refused(send(client, "PATCH", "/api/users/me", {"display_name": "New", "bio": "New", field: value}), field)
    assert client.get("/api/auth/me").json()["user"] == before
    # An old value stays, and the rest of the form can still change.
    with client.Session() as db:
        setattr(db.get(User, user["id"]), field, value)
        db.commit()
    form = {"display_name": "Fine", "bio": "Fine", "website": "https://example.com", field: value}
    saved = send(client, "PATCH", "/api/users/me", form)
    assert saved.status_code == 200, saved.text
    assert {name: saved.json()["user"][name] for name in form} == form


POST_CASES = [
    ("title", BAD, "title"),
    ("caption", "Look at this #killyourself", "caption"),
    ("tags", ["sky", "kill_yourself"], "tags"),
    ("location", {"city": BAD}, "location"),
    ("location", {"city": "Rome", "country": BAD}, "location"),
    ("location", {"display_name": BAD}, "location"),
]
EDIT_CASES = [
    *POST_CASES,
    ("location", {"city": [BAD]}, "location"),
]


@pytest.mark.parametrize("name, value, field", POST_CASES)
def test_publish(client, tmp_path, monkeypatch, name, value, field):
    user = register(client, "poster")
    monkeypatch.setattr(uploads.trust, "limit", lambda *_args: 1)
    source = tmp_path / "staged.png"
    Image.new("RGB", (64, 64), (1, 2, 3)).save(source)
    image_router.STAGED_UPLOADS["words"] = (str(source), time.time(), f"user:{user['id']}")
    body = {"kind": "image", "title": "Fine", "stage_id": "words"}
    assert_refused(send(client, "POST", "/api/uploads/publish", body | {name: value}), field)
    with client.Session() as db:
        assert db.query(Post).count() == 0
    assert not list(Path("output").rglob("*.png"))
    # The refused one did not use the one publish that is left.
    assert send(client, "POST", "/api/uploads/publish", body).status_code == 200


@pytest.mark.parametrize("name, value, field", EDIT_CASES)
def test_post_edit(client, name, value, field):
    user = register(client, "poster")
    post_id = add_post(client, user["id"], title="Old", caption="Old", location={"city": "Oslo"})
    path = f"/api/posts/{post_id}"
    assert_refused(send(client, "PATCH", path, {"title": "New", name: value}), field)
    with client.Session() as db:
        post = db.get(Post, post_id)
        assert (post.title, post.caption, post.location, post.tags) == ("Old", "Old", {"city": "Oslo"}, [])
        # An old value stays, and the rest of the form can still change.
        if name == "tags":
            for tag in value:
                row = Tag(name=tag, slug=social.tag_slug(tag))
                db.add(row)
                db.flush()
                db.add(PostTag(post_id=post_id, tag_id=row.id))
        else:
            setattr(post, name, value)
        db.commit()
    form = {"title": "New", "caption": "New", "tags": ["sea"], "location": {"city": "Rome"}}
    form[name] = [*value, "sea"] if name == "tags" else value
    saved = send(client, "PATCH", path, form)
    assert saved.status_code == 200, saved.text
    post = saved.json()["post"]
    assert {key: post[key] for key in form} | {"tags": sorted(post["tags"])} == form | {"tags": sorted(form["tags"])}


def test_comment_and_reply(client):
    user = register(client, "talker")
    post_id = add_post(client, user["id"])
    path = f"/api/posts/{post_id}/comments"
    first = send(client, "POST", path, {"text": "Fine"})
    assert first.status_code == 200, first.text
    assert_refused(send(client, "POST", path, {"text": BAD}), "text")
    assert_refused(send(client, "POST", path, {"text": BAD, "parent_id": first.json()["id"]}), "text")
    with client.Session() as db:
        assert db.query(Comment).count() == 1
        assert db.get(Post, post_id).comment_count == 1


PACK_CASES = [
    ("title", BAD, "title"),
    ("description", BAD, "description"),
    ("tags", ["Kill Yourself"], "tags"),
    ("location", {"city": BAD, "country": ""}, "location"),
]


@pytest.mark.parametrize("name, value, field", PACK_CASES)
def test_pack(client, name, value, field):
    register(client, "packer")
    form = {"title": "Fine", "description": "Fine", "tags": ["Sea"], "location": {"city": "Rome", "country": "Italy"}}
    assert_refused(send(client, "POST", "/api/packs", form | {name: value}), field)
    with client.Session() as db:
        assert db.query(ReelPack).count() == 0
    created = send(client, "POST", "/api/packs", form)
    assert created.status_code == 200, created.text
    path = f"/api/packs/{created.json()['pack']['id']}"
    assert_refused(send(client, "PATCH", path, {"expected_revision": 1, "title": "New", name: value}), field)
    with client.Session() as db:
        pack = db.query(ReelPack).one()
        # The same revision still works: nothing of the refused edit was kept.
        assert (pack.title, pack.revision) == ("Fine", 1)
        if name == "tags":
            pack.tags[0].tag.name, pack.tags[0].tag.slug = value[0], social.tag_slug(value[0])
        else:
            setattr(pack, name, value)
        db.commit()
    new = {"title": "New", "description": "New", "tags": ["Sky"], "location": {"city": "Oslo", "country": "Norway"}, name: value}
    saved = send(client, "PATCH", path, {"expected_revision": 1, **new})
    assert saved.status_code == 200, saved.text
    assert {key: saved.json()["pack"][key] for key in new} == new


def test_a_private_message_is_not_filtered(client):
    register(client, "friend")
    register(client, "writer")
    sent = send(client, "POST", "/api/messages/direct", {"username": "friend", "text": BAD, "client_id": "11111111-1111-4111-8111-111111111111"})
    assert sent.status_code == 200, sent.text
    assert BAD in sent.text
