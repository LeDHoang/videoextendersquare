from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server import copy_queue
from server.social.database import Base
from server.social.models import Post, User

NOW = datetime(2026, 12, 6, 12, 0, tzinfo=timezone.utc)


@pytest.fixture
def db():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    session.add(User(id="u1", username="u1", username_norm="u1"))
    session.commit()
    yield session
    session.close()


def _post(db, name, *, status="published", state="pending", created=NOW, **kw) -> Post:
    post = Post(owner_id="u1", media_path=f"uploads/{name}.mp4", media_type=kw.pop("media_type", "video"),
                status=status, copies_state=state, created_at=created, **kw)
    db.add(post)
    db.commit()
    return post


def test_new_processing_post_is_claimed_before_backfill(db):
    _post(db, "old", created=NOW - timedelta(days=30))
    _post(db, "backfill-new", created=NOW - timedelta(minutes=1))
    fresh = _post(db, "fresh", status="processing", created=NOW - timedelta(hours=1))
    assert copy_queue.claim_next(db, NOW).id == fresh.id


def test_backfill_claims_newest_first(db):
    _post(db, "old", created=NOW - timedelta(days=30))
    newer = _post(db, "newer", created=NOW - timedelta(days=1))
    assert copy_queue.claim_next(db, NOW).id == newer.id


def test_claim_sets_lease_and_counts_attempt(db):
    post = _post(db, "a")
    claimed = copy_queue.claim_next(db, NOW)
    db.commit()
    assert claimed.id == post.id
    assert claimed.copies_attempts == 1
    assert claimed.copies_claimed_at.replace(tzinfo=timezone.utc) == NOW
    assert copy_queue.claim_next(db, NOW + timedelta(seconds=10)) is None


def test_expired_lease_is_claimed_again(db):
    _post(db, "a")
    copy_queue.claim_next(db, NOW)
    db.commit()
    later = NOW + timedelta(seconds=copy_queue.LEASE_S + 1)
    again = copy_queue.claim_next(db, later)
    assert again is not None and again.copies_attempts == 2


def test_third_failed_release_fails_processing_post(db):
    post = _post(db, "a", status="processing")
    for i in range(copy_queue.MAX_ATTEMPTS):
        claimed = copy_queue.claim_next(db, NOW + timedelta(minutes=i))
        assert claimed is not None
        copy_queue.release(db, claimed)
        db.commit()
    db.refresh(post)
    assert post.copies_state == "failed"
    assert post.status == "failed"
    assert copy_queue.claim_next(db, NOW + timedelta(hours=1)) is None


def test_failed_backfill_post_stays_published(db):
    post = _post(db, "a")
    copy_queue.fail(db, post)
    db.commit()
    assert post.copies_state == "failed" and post.status == "published"


def test_deleted_post_is_never_claimed(db):
    _post(db, "gone", deleted_at=NOW)
    assert copy_queue.claim_next(db, NOW) is None


def test_images_and_ready_posts_are_never_claimed(db):
    _post(db, "img", media_type="image")
    _post(db, "done", state="ready")
    _post(db, "none", state=None)
    assert copy_queue.claim_next(db, NOW) is None


def test_finish_publishes_processing_post(db):
    post = _post(db, "a", status="processing")
    claimed = copy_queue.claim_next(db, NOW)
    copy_queue.finish(db, claimed)
    db.commit()
    db.refresh(post)
    assert (post.status, post.copies_state, post.copies_claimed_at) == ("published", "ready", None)


def test_finish_counts_the_published_post_for_its_owner(db):
    _post(db, "a", status="processing")
    _post(db, "b")
    owner = db.get(User, "u1")
    owner.post_count = 3
    db.commit()
    for _ in range(2):
        copy_queue.finish(db, copy_queue.claim_next(db, NOW))
    db.commit()
    # Publish left the hidden post out of the count; a backfill post was in it.
    assert db.get(User, "u1").post_count == 4


def test_release_keeps_pending_until_attempts_run_out(db):
    post = _post(db, "a")
    copy_queue.release(db, copy_queue.claim_next(db, NOW))
    db.commit()
    db.refresh(post)
    assert (post.copies_state, post.copies_claimed_at, post.copies_attempts) == ("pending", None, 1)


def test_stale_claims_released_at_start(db):
    post = _post(db, "a")
    copy_queue.claim_next(db, NOW)
    db.commit()
    assert copy_queue.release_stale_claims(db) == 1
    db.commit()
    db.refresh(post)
    assert post.copies_claimed_at is None and post.copies_state == "pending"
