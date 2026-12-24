"""Files that must go: account deletion, PURGE MEDIA and the retention job share one queue
(server/file_deletions.py). Every bucket here is an in-memory fake."""

from __future__ import annotations

import importlib.util
import io
import json
from datetime import timedelta
from pathlib import Path

from argon2 import PasswordHasher
from botocore.exceptions import ClientError
from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from verified_signup import register_verified
from server import file_deletions, media_store, output, upload_log, upload_parts, upload_work
from server.routers import account_safety, admin, image, social, upload_parts as parts_router
from server.social import auth, database
from server.social.auth import aware
from server.social.database import Base, get_db
from server.social.models import (
    ExtendPlusJob, FileDeletion, Post, PostSlide, Report, StaffAction, UploadTrace, User, UserRender, utcnow,
)

PASSWORD = "correct-horse-battery-99"
PUBLIC, LOGS, GPU = "public-media", "upload-logs", "gpu-files"


class FakeBuckets:
    """One S3 stand-in holding several buckets; `broken` makes deletes of matching keys fail."""

    def __init__(self):
        self.objects: dict[tuple[str, str], bytes] = {}
        self.broken = ""

    def _check(self, key):
        if self.broken and self.broken in key:
            raise RuntimeError("bucket down")

    def put_object(self, Bucket, Key, Body, **extra):
        self.objects[(Bucket, Key)] = Body

    def upload_file(self, Filename, Bucket, Key, ExtraArgs=None):
        self.objects[(Bucket, Key)] = Path(Filename).read_bytes()

    def get_object(self, Bucket, Key):
        if (Bucket, Key) not in self.objects:
            raise ClientError({"Error": {"Code": "NoSuchKey", "Message": "Not Found"}}, "GetObject")
        return {"Body": io.BytesIO(self.objects[(Bucket, Key)])}

    def list_objects_v2(self, Bucket, Prefix, **_kw):
        return {"Contents": [{"Key": key} for bucket, key in sorted(self.objects) if bucket == Bucket and key.startswith(Prefix)]}

    def delete_object(self, Bucket, Key):
        self._check(Key)
        self.objects.pop((Bucket, Key), None)

    def delete_objects(self, Bucket, Delete):
        for item in Delete["Objects"]:
            self._check(item["Key"])
            self.objects.pop((Bucket, item["Key"]), None)
        return {}

    def generate_presigned_url(self, operation, Params, ExpiresIn):
        return f"https://signed.example/{Params['Key']}"

    def keys(self, bucket) -> set[str]:
        return {key for name, key in self.objects if name == bucket}


@pytest.fixture
def buckets(monkeypatch):
    fake = FakeBuckets()
    for name, value in {
        "R2_LOG_BUCKET": LOGS, "R2_LOG_ACCESS_KEY_ID": "k", "R2_LOG_SECRET_ACCESS_KEY": "s",
        "R2_PUBLIC_BUCKET": PUBLIC, "SX_MEDIA_BASE_URL": "https://media.example.com",
        "SX_GPU_BUCKET": GPU, "SX_SECURITY_SECRET": "test-only-security-secret",
    }.items():
        monkeypatch.setenv(name, value)
    upload_log.set_client(fake)
    media_store.set_client(fake)
    yield fake
    upload_log.flush()
    upload_log.set_client(None)
    media_store.set_client(None)


@pytest.fixture
def Session(tmp_path, monkeypatch, buckets):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr("tempfile.tempdir", str(tmp_path / "tmp"))
    (tmp_path / "tmp").mkdir()
    engine = create_engine("sqlite:///" + str(tmp_path / "echo.db"), connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr(database, "SessionLocal", factory)
    yield factory
    upload_log.flush()
    upload_parts.PENDING.clear()
    upload_work.WORK.clear()
    engine.dispose()


@pytest.fixture
def app(Session, monkeypatch):
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    monkeypatch.setenv("SX_REGISTRATION_ENABLED", "1")
    monkeypatch.setenv("SX_ADMIN_USERS", "boss@example.com")
    application = FastAPI()
    for module in (account_safety, admin, image, parts_router, social):
        application.include_router(module.router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    return application


def signed_in(app, username) -> tuple[TestClient, str]:
    client = TestClient(app)
    response = register_verified(client, json={
        "email": f"{username}@example.com", "username": username, "password": PASSWORD, "accept_terms": True,
    })
    assert response.status_code == 200, response.text
    return client, response.json()["user"]["id"]


def call(client, method, path, body=None):
    return client.request(method, path, json=body, headers={"x-csrf-token": client.cookies.get("echo_csrf")})


def delete_self(client):
    response = call(client, "DELETE", "/api/users/me", {"current_password": PASSWORD, "confirmation": "DELETE"})
    assert response.status_code == 200, response.text


def person(Session, user_id: str, name: str = "", buckets=None, *, post: bool = True) -> dict:
    """Give the user one published upload with everything the pipeline leaves behind."""
    name = name or user_id[:8]
    trace, job, rel = f"stage{name}", f"job{name}", f"uploads/{name}.mp4"
    source = Path(f"{name}-src.mp4")
    source.write_bytes(b"source")
    upload_log.record(trace, "upload", kind="video", user_id=user_id, filename=f"{name} holiday.mp4", size_bytes=6)
    upload_log.attach(trace, "source", source, filename=f"{name} holiday.mp4")
    upload_log.flush()
    with Session() as db:
        if db.get(User, user_id) is None:
            db.add(User(id=user_id, username=name, username_norm=name, email=f"{name}@x.io", email_norm=f"{name}@x.io"))
            db.flush()
        row = Post(
            owner_id=user_id, media_path=rel, media_type="video", title=name, caption="", location={},
            source="upload", status="published",
            media_files={rel: {"bytes": 5}, f"uploads/{name}-poster.jpg": {"bytes": 3}},
        )
        if post:
            db.add(row)
            db.flush()
        db.add(UserRender(
            id=job, user_id=user_id, kind="video", source_stage_id=trace, filename=f"{name} holiday.mp4",
            status="ready", kept=True, file_name="result.mp4", post_id=row.id if post else None,
        ))
        db.commit()
        post_id = row.id if post else None
    if post:
        upload_log.record(trace, "publish", post_id=post_id, user_id=user_id)
        upload_log.flush()
        media_store.put_json(rel, {})
        media_store.put_json(f"uploads/{name}-poster.jpg", {})
    prefix = output._r2_prefix(job)
    media_store.put_json(prefix + "result.mp4", {})
    media_store.put_json(prefix + "job.json", {"owner_id": user_id})
    return {"trace": trace, "job": job, "rel": rel, "post": post_id, "prefix": prefix}


def log_keys(item) -> set[str]:
    return {f"files/{item['trace']}/source.mp4", f"traces/{item['trace']}.json", f"by-post/{item['post']}.json"}


def public_keys(item) -> set[str]:
    return {item["rel"], item["rel"].replace(".mp4", "-poster.jpg"), item["prefix"] + "result.mp4", item["prefix"] + "job.json"}


def queue(Session) -> dict[tuple[str, str], FileDeletion]:
    with Session() as db:
        return {(row.kind, row.target): row for row in db.query(FileDeletion).all()}


def run_later(Session, **delta) -> None:
    file_deletions.run_due(now=utcnow() + timedelta(**(delta or {"days": 2})))


# --- account deletion ---------------------------------------------------------


def test_deleting_an_account_removes_that_persons_files_and_nobody_elses(app, Session, buckets):
    client, user_id = signed_in(app, "leaver")
    _other, other_id = signed_in(app, "stayer")
    gone, kept = person(Session, user_id, "gone"), person(Session, other_id, "kept")
    assert log_keys(gone) <= buckets.keys(LOGS) and public_keys(gone) <= buckets.keys(PUBLIC)

    delete_self(client)

    assert buckets.keys(LOGS) == log_keys(kept)
    assert buckets.keys(PUBLIC) == public_keys(kept)
    with Session() as db:
        trace = db.get(UploadTrace, gone["trace"])
        assert (trace.user_id, trace.filename, trace.error, trace.post_id, trace.status) == (None, None, None, None, "erased")
        assert db.get(UploadTrace, kept["trace"]).filename == "kept holiday.mp4"
        assert db.get(UserRender, gone["job"]) is None and db.get(UserRender, kept["job"]) is not None
        assert db.get(Post, gone["post"]).media_purged_at is not None
        assert db.get(Post, kept["post"]).media_purged_at is None
    # The post is looked at once more, for a copy a worker stored meanwhile; then nothing is left to do.
    run_later(Session)
    assert queue(Session) == {}


def test_an_admin_deletion_removes_the_files_too(app, Session, buckets):
    boss, _ = signed_in(app, "boss")
    _client, user_id = signed_in(app, "target")
    item = person(Session, user_id, "target")
    response = call(boss, "POST", f"/api/admin/users/{user_id}/delete", {"reason": "privacy request", "confirm_username": "target"})
    assert response.status_code == 200, response.text
    assert buckets.keys(LOGS) == set()
    assert not public_keys(item) & buckets.keys(PUBLIC)


def test_a_failed_delete_does_not_block_the_account_and_is_retried_and_shown_to_staff(app, Session, buckets):
    boss, _ = signed_in(app, "boss")
    client, user_id = signed_in(app, "leaver")
    item = person(Session, user_id, "gone")
    buckets.broken = "files/"
    delete_self(client)
    with Session() as db:
        assert db.get(User, user_id).status == "deleted"
        assert db.get(UploadTrace, item["trace"]).filename is None
    failed = queue(Session)[("trace", item["trace"])]
    assert failed.status == "failed" and failed.attempts == 1 and "bucket down" in failed.last_error
    assert f"traces/{item['trace']}.json" in buckets.keys(LOGS)  # the record of what is left goes last

    shown = boss.get("/api/admin/file-deletions").json()
    assert shown["counts"]["failed"] == 1
    assert [(row["kind"], row["target"], row["reason"]) for row in shown["items"] if row["status"] == "failed"] == [
        ("trace", item["trace"], "account"),
    ]
    assert client.get("/api/admin/file-deletions").status_code == 401

    file_deletions.run_due()  # not due yet: it waits before the next try
    assert ("trace", item["trace"]) in queue(Session)
    buckets.broken = ""
    run_later(Session)
    assert buckets.keys(LOGS) == set() and queue(Session) == {}


def test_direct_uploads_waiting_in_the_log_bucket_go_with_the_account(app, Session, buckets, monkeypatch):
    monkeypatch.setenv("SX_DIRECT_UPLOADS", "1")
    client, user_id = signed_in(app, "leaver")
    other, _ = signed_in(app, "stayer")
    keys = []
    for who in (client, other):
        reply = call(who, "POST", "/api/uploads/parts", {"name": "clip.mp4", "size": 9, "kind": "video"})
        assert reply.status_code == 200, reply.text
        keys.append(reply.json()["put_url"].removeprefix("https://signed.example/"))
    for key in keys:
        buckets.objects[(LOGS, key)] = b"123456789"
    # The key is on record from the start, so a restart of the app cannot lose it.
    assert {("incoming", key) for key in keys} <= set(queue(Session))
    upload_parts.PENDING.clear()

    delete_self(client)
    assert buckets.keys(LOGS) == {keys[1]}

    # The signed link still works for a few minutes: a late PUT is caught as well.
    buckets.objects[(LOGS, keys[0])] = b"123456789"
    run_later(Session, minutes=30)
    assert buckets.keys(LOGS) == {keys[1]}
    assert ("incoming", keys[0]) not in queue(Session)
    # A file nobody claimed goes after a day, whatever the bucket's own rule does.
    run_later(Session, hours=25)
    assert buckets.keys(LOGS) == set()


def test_staged_files_and_unfinished_parts_go_with_the_account(app, Session, tmp_path):
    client, user_id = signed_in(app, "leaver")
    _other, other_id = signed_in(app, "stayer")
    paths = {}
    for owner in (user_id, other_id):
        staged = tmp_path / f"staged-{owner}.png"
        staged.write_bytes(b"x")
        image.STAGED_UPLOADS[f"s-{owner}"] = (str(staged), 9e12, f"user:{owner}", "a.png")
        part = upload_parts.start(owner, "image", "b.png", 10)
        paths[owner] = [staged, Path(upload_parts.PENDING[part].path)]
    try:
        delete_self(client)
        assert not any(path.exists() for path in paths[user_id])
        assert all(path.exists() for path in paths[other_id])
        assert f"s-{user_id}" not in image.STAGED_UPLOADS and f"s-{other_id}" in image.STAGED_UPLOADS
        assert {pending.owner for pending in upload_parts.PENDING.values()} == {other_id}
    finally:
        image.STAGED_UPLOADS.pop(f"s-{other_id}", None)


def test_a_profile_photo_that_could_not_be_deleted_is_retried(app, Session, monkeypatch):
    client, user_id = signed_in(app, "leaver")
    photo = Path("data/avatars") / user_id / "me.webp"
    photo.parent.mkdir(parents=True)
    photo.write_bytes(b"x")
    with Session() as db:
        db.get(User, user_id).avatar_path = f"{user_id}/me.webp"
        db.commit()
    real = Path.unlink
    monkeypatch.setattr(Path, "unlink", lambda self, missing_ok=False: (_ for _ in ()).throw(OSError("busy")))
    delete_self(client)
    monkeypatch.setattr(Path, "unlink", real)
    assert photo.exists() and queue(Session)[("avatar", f"{user_id}/me.webp")].status == "failed"
    run_later(Session)
    assert not photo.exists()


def test_a_running_job_is_waited_for_and_its_late_result_removed(app, Session, buckets):
    client, user_id = signed_in(app, "leaver")
    item = person(Session, user_id, "late", post=False)
    with Session() as db:
        db.get(UserRender, item["job"]).status = "working"
        db.add(ExtendPlusJob(id="gpujob", user_id=user_id, status="running", source_key="extend-plus/gpujob/source.mp4"))
        db.commit()
    buckets.objects[(GPU, "extend-plus/gpujob/source.mp4")] = b"x"
    buckets.objects[(GPU, "extend-plus/gpujob2/source.mp4")] = b"someone else"
    delete_self(client)
    with Session() as db:
        assert db.get(ExtendPlusJob, "gpujob").cancel_requested
        assert db.get(UserRender, item["job"]).filename is None
    assert buckets.keys(GPU) == {"extend-plus/gpujob/source.mp4", "extend-plus/gpujob2/source.mp4"}

    media_store.put_json(item["prefix"] + "result.mp4", {})  # the job ends after the deletion
    with Session() as db:
        db.get(UserRender, item["job"]).status = "ready"
        db.get(ExtendPlusJob, "gpujob").status = "cancelled"
        db.commit()
    run_later(Session, hours=1)
    assert buckets.keys(PUBLIC) == set()
    assert buckets.keys(GPU) == {"extend-plus/gpujob2/source.mp4"}


def test_late_log_events_do_not_bring_an_erased_trace_back(app, Session, buckets):
    client, user_id = signed_in(app, "leaver")
    item = person(Session, user_id, "gone")
    delete_self(client)
    upload_log.record(item["trace"], "assets_built", outcome="ok")
    upload_log.attach(item["trace"], "source", Path("gone-src.mp4"))
    upload_log.record("stage-new", "upload", kind="video", user_id=user_id, filename="late secret.mp4")
    upload_log.flush()
    file_deletions.run_due()
    assert buckets.keys(LOGS) == set()
    with Session() as db:
        assert db.get(UploadTrace, item["trace"]).event_count == 3
        late = db.get(UploadTrace, "stage-new")
        assert late is None or late.filename is None


def test_nobody_can_take_over_another_persons_trace(app, Session, buckets):
    """A publish that names someone else's stage id logs a failure there; it must not move the owner."""
    client, thief_id = signed_in(app, "thief")
    _victim, victim_id = signed_in(app, "victim")
    item = person(Session, victim_id, "victim")
    upload_log.record(item["trace"], "publish_failed", user_id=thief_id, error="not yours")
    upload_log.flush()
    with Session() as db:
        assert db.get(UploadTrace, item["trace"]).user_id == victim_id
        db.get(UploadTrace, item["trace"]).user_id = thief_id  # a row taken over before this fix
        db.commit()
    delete_self(client)
    assert log_keys(item) <= buckets.keys(LOGS)
    with Session() as db:
        assert db.get(UploadTrace, item["trace"]).user_id == victim_id


# --- evidence -----------------------------------------------------------------


@pytest.mark.parametrize("why", ["removed by staff", "report on the post", "report on the person"])
def test_evidence_is_held_until_staff_are_done(app, Session, buckets, why):
    boss, boss_id = signed_in(app, "boss")
    client, user_id = signed_in(app, "leaver")
    item, plain = person(Session, user_id, "evidence"), person(Session, user_id, "plain")
    if why == "removed by staff":
        assert call(boss, "POST", f"/api/admin/content/post/{item['post']}/remove", {"reason": "rules"}).status_code == 200
    else:
        with Session() as db:
            on_post = why == "report on the post"
            db.add(Report(id="r1", target_type="post" if on_post else "user", target_id=item["post"] if on_post else user_id, reason="spam"))
            db.commit()
    delete_self(client)

    assert log_keys(item) | {f"files/{item['trace']}/source.mp4"} <= buckets.keys(LOGS)
    assert item["rel"] in buckets.keys(PUBLIC)
    held = {key for key, row in queue(Session).items() if row.status == "held"}
    assert {("post", item["post"]), ("trace", item["trace"])} <= held
    if why != "report on the person":
        assert not log_keys(plain) & buckets.keys(LOGS) and plain["rel"] not in buckets.keys(PUBLIC)

    if why == "removed by staff":
        purged = call(boss, "POST", f"/api/admin/content/post/{item['post']}/purge", {"reason": "case closed"})
        assert purged.status_code == 200, purged.text
    else:
        with Session() as db:
            db.get(Report, "r1").status = "dismissed"
            db.commit()
        run_later(Session, hours=2)
    assert buckets.keys(LOGS) == set() and buckets.keys(PUBLIC) == set()


# --- PURGE MEDIA --------------------------------------------------------------


def removed(app, Session, name="bad"):
    boss, _ = signed_in(app, "boss")
    _client, user_id = signed_in(app, "poster")
    item, other = person(Session, user_id, name), person(Session, user_id, "good")
    assert call(boss, "POST", f"/api/admin/content/post/{item['post']}/remove", {"reason": "rules"}).status_code == 200
    return boss, item, other


def test_purge_media_removes_the_posts_log_files_and_job_result(app, Session, buckets):
    boss, item, other = removed(app, Session)
    reply = call(boss, "POST", f"/api/admin/content/post/{item['post']}/purge", {"reason": "court order"})
    assert reply.status_code == 200, reply.text
    assert reply.json()["log_files"] == {"deleted": 1, "waiting": 0, "kept": False}
    assert reply.json()["item"]["purged"] is True
    assert buckets.keys(LOGS) == log_keys(other)
    assert buckets.keys(PUBLIC) == public_keys(other)
    # The job's own files are purged at the edge too.
    assert f"https://media.example.com/{item['prefix']}result.mp4" in reply.json()["urls"]


def test_purge_media_can_keep_the_source_as_evidence(app, Session, buckets):
    boss, item, other = removed(app, Session)
    path = f"/api/admin/content/post/{item['post']}/purge"
    reply = call(boss, "POST", path, {"reason": "report to the authorities", "keep_source": True})
    assert reply.json()["log_files"] == {"deleted": 0, "waiting": 0, "kept": True}
    assert log_keys(item) <= buckets.keys(LOGS) and not public_keys(item) & buckets.keys(PUBLIC)
    with Session() as db:
        action = db.query(StaffAction).filter(StaffAction.action == "content.purge").one()
        assert action.details["kept_source"] is True
        owner = db.get(Post, item["post"]).owner_id
        account_safety.erase_account(db, db.get(User, owner))
    file_deletions.run_due()
    assert log_keys(item) <= buckets.keys(LOGS)  # still evidence after the account is gone
    assert call(boss, "POST", path, {"reason": "case closed"}).json()["log_files"]["deleted"] == 1
    assert not log_keys(item) & buckets.keys(LOGS)


def test_purge_media_queues_log_files_it_could_not_delete(app, Session, buckets):
    boss, item, _other = removed(app, Session)
    buckets.broken = "files/"
    reply = call(boss, "POST", f"/api/admin/content/post/{item['post']}/purge", {"reason": "court order"})
    assert reply.status_code == 200 and reply.json()["log_files"] == {"deleted": 0, "waiting": 1, "kept": False}
    buckets.broken = ""
    run_later(Session)
    assert not log_keys(item) & buckets.keys(LOGS)


def test_purge_media_covers_every_image_of_a_post(app, Session, buckets):
    boss, item, _other = removed(app, Session)
    with Session() as db:
        owner = db.get(Post, item["post"]).owner_id
    Path("slide.png").write_bytes(b"slide")
    upload_log.record("stageslide", "upload", kind="image", user_id=owner, filename="slide.png")
    upload_log.attach("stageslide", "source", Path("slide.png"))
    upload_log.record("stageslide", "publish_slide", post_id=item["post"], user_id=owner)
    upload_log.flush()
    # The post's pointer still leads to its cover.
    assert upload_log.read_by_post(item["post"])["trace_id"] == item["trace"]
    call(boss, "POST", f"/api/admin/content/post/{item['post']}/purge", {"reason": "court order"})
    assert not {key for key in buckets.keys(LOGS) if "stageslide" in key}


# --- retention ----------------------------------------------------------------


def delete_post(Session, post_id, *, days):
    with Session() as db:
        post = db.get(Post, post_id)
        post.deleted_at, post.status = utcnow() - timedelta(days=days), "deleted"
        db.commit()


def test_retention_is_off_by_default_and_reports_without_deleting(Session, buckets, monkeypatch):
    monkeypatch.delenv("SX_DELETED_MEDIA_PURGE_DAYS", raising=False)
    item = person(Session, "u1", "old")
    delete_post(Session, item["post"], days=400)
    before = dict(buckets.objects)
    assert file_deletions.purge_expired_posts() == 0
    run_later(Session)
    assert buckets.objects == before
    with Session() as db:
        report = file_deletions.retention_report(db, 30)
    assert (report["posts"], report["bytes"]) == (1, 8)
    assert buckets.objects == before and queue(Session) == {}


def test_retention_deletes_old_deleted_posts_and_nothing_else(Session, buckets, monkeypatch):
    monkeypatch.setenv("SX_DELETED_MEDIA_PURGE_DAYS", "30")
    old, recent, live, staff, reported = (person(Session, f"u{n}", n) for n in ("old", "recent", "live", "staff", "reported"))
    delete_post(Session, old["post"], days=31)
    delete_post(Session, recent["post"], days=29)
    delete_post(Session, staff["post"], days=90)
    delete_post(Session, reported["post"], days=90)
    with Session() as db:
        db.add(StaffAction(action="content.remove", target_type="post", target_id=staff["post"]))
        db.add(Report(target_type="post", target_id=reported["post"], reason="spam"))
        db.commit()
        report = file_deletions.retention_report(db, 30)
    assert report["posts"] == 1 and report["held"] == {"removed_by_staff": 1, "open_report": 1}
    assert file_deletions.purge_expired_posts() == 1
    for item in (recent, live, staff, reported):
        assert log_keys(item) <= buckets.keys(LOGS) and public_keys(item) <= buckets.keys(PUBLIC)
    assert not log_keys(old) & buckets.keys(LOGS) and not public_keys(old) & buckets.keys(PUBLIC)
    run_later(Session)
    assert file_deletions.purge_expired_posts() == 0


def test_a_file_a_live_post_still_uses_is_never_deleted(Session, buckets, monkeypatch):
    monkeypatch.setenv("SX_DELETED_MEDIA_PURGE_DAYS", "30")
    gone, live = person(Session, "u1", "clip"), person(Session, "u2", "other")
    shared = "uploads/clip-poster.jpg"
    with Session() as db:
        # A live post whose slide is the deleted post's poster, and one named so its derived files collide.
        db.add(PostSlide(post_id=live["post"], position=1, media_path=shared))
        db.commit()
    delete_post(Session, gone["post"], days=60)
    file_deletions.purge_expired_posts()
    assert shared in buckets.keys(PUBLIC) and gone["rel"] not in buckets.keys(PUBLIC)


def test_a_post_that_came_back_is_not_purged(Session, buckets):
    item = person(Session, "u1", "back")
    delete_post(Session, item["post"], days=60)
    with Session() as db:
        file_deletions.enqueue(db, "post", [item["post"]], user_id="u1", reason="retention")
        post = db.get(Post, item["post"])
        post.deleted_at, post.status = None, "published"
        db.commit()
    file_deletions.run_due()
    assert item["rel"] in buckets.keys(PUBLIC) and queue(Session) == {}


def test_accounts_closed_before_this_queue_existed_are_reported_and_can_be_queued(Session, buckets):
    item = person(Session, "u1", "gone")
    with Session() as db:
        db.get(User, "u1").status = "deleted"
        db.commit()
    delete_post(Session, item["post"], days=1)
    with Session() as db:
        assert file_deletions.closed_accounts(db) == ["u1"]
        file_deletions.enqueue_account(db, "u1")
        db.commit()
    file_deletions.run_due()
    assert buckets.objects == {}
    with Session() as db:
        assert file_deletions.closed_accounts(db) == []


def test_media_outside_uploads_is_purged_as_well(Session, buckets, monkeypatch):
    """Seeded posts can live outside uploads/; media_store.delete skips those keys unless told."""
    monkeypatch.setenv("SX_DELETED_MEDIA_PURGE_DAYS", "30")
    item = person(Session, "u1", "seed")
    with Session() as db:
        post = db.get(Post, item["post"])
        post.media_path, post.media_files = "seed/a.mp4", {"seed/a.mp4": {"bytes": 1}}
        db.commit()
    media_store.put_json("seed/a.mp4", {})
    media_store.put_json("seed/ab.mp4", {})
    delete_post(Session, item["post"], days=60)
    file_deletions.purge_expired_posts()
    assert "seed/a.mp4" not in buckets.keys(PUBLIC) and "seed/ab.mp4" in buckets.keys(PUBLIC)


def test_backoff_grows_and_stops_at_a_day(Session, buckets):
    item = person(Session, "u1", "stuck")
    buckets.broken = "files/"
    with Session() as db:
        file_deletions.enqueue(db, "trace", [item["trace"]], user_id="u1", reason="account")
        db.commit()
    now, waits = utcnow(), []
    for _ in range(10):
        file_deletions.run_due(now=now)
        due = aware(queue(Session)[("trace", item["trace"])].not_before)
        waits.append(due - now)
        now = due
    assert waits[0] == timedelta(minutes=15) and waits[1] == timedelta(minutes=30) and waits[-1] == timedelta(days=1)
    assert json.loads(buckets.objects[(LOGS, f"traces/{item['trace']}.json")])["trace_id"] == item["trace"]


def test_the_report_script_changes_nothing_without_apply(Session, monkeypatch, capsys):
    path = Path(__file__).resolve().parents[1] / "scripts" / "batch_purge_deleted_media.py"
    spec = importlib.util.spec_from_file_location("batch_purge_deleted_media", path)
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)
    monkeypatch.setattr(file_deletions, "closed_accounts", lambda db: ["u-closed"])
    queued = []
    monkeypatch.setattr(file_deletions, "enqueue_account", lambda db, user_id: queued.append(user_id))
    script.main(["--days", "30"])
    script.main(["--closed-accounts"])
    assert queued == [] and capsys.readouterr().out.count("Nothing changed.") == 2
    script.main(["--closed-accounts", "--apply"])
    assert queued == ["u-closed"]
    with pytest.raises(SystemExit):
        script.main(["--apply"])


def test_an_account_queues_only_its_own_rows(app, Session):
    """The database filter itself, without the owner check the log writer adds later."""
    _client, leaver = signed_in(app, "leaver")
    _other, stayer = signed_in(app, "stayer")
    with Session() as db:
        for user_id, name in ((leaver, "a"), (stayer, "b")):
            db.add_all([
                Post(id=f"post-{name}", owner_id=user_id, media_path=f"uploads/{name}.mp4", media_type="video", title=name,
                     caption="", location={}, source="upload", status="published"),
                UploadTrace(id=f"trace-{name}", user_id=user_id, filename=f"{name}.mp4", kind="video", status="staged"),
                UserRender(id=f"render-{name}", user_id=user_id, kind="video", status="done", filename=f"{name}.mp4"),
                ExtendPlusJob(id=f"gpu-{name}", user_id=user_id, status="queued", source_rel=f"extend_plus/{name}.mp4"),
                FileDeletion(kind="incoming", target=f"incoming/{name}.mp4", user_id=user_id, reason="unclaimed"),
            ])
        db.commit()
        file_deletions.enqueue_account(db, leaver, avatar="a.webp")
        db.commit()
        queued = {(row.kind, row.target) for row in db.query(FileDeletion).filter(FileDeletion.reason == "account")}
        assert queued == {
            ("post", "post-a"), ("trace", "trace-a"), ("render", "render-a"), ("gpu", "gpu-a"),
            ("incoming", "incoming/a.mp4"), ("avatar", "a.webp"),
        }
        theirs = db.get(UploadTrace, "trace-b")
        assert (theirs.user_id, theirs.filename, theirs.status) == (stayer, "b.mp4", "staged")
        assert db.get(UserRender, "render-b").filename == "b.mp4"
        assert not db.get(ExtendPlusJob, "gpu-b").cancel_requested and db.get(ExtendPlusJob, "gpu-a").cancel_requested
