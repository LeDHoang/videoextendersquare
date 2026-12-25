"""The daily free-credit top-up (SX_DAILY_FREE_CREDITS)."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server.billing import service
from server.billing.service import debit_credits, grant_credits, list_transactions, top_up_daily_credits
from server.social.database import Base
from server.social.models import CloudGenerationBilling, CreditAccount, User

DAY_1 = datetime(2026, 12, 27, 9, 0, tzinfo=timezone.utc)


@pytest.fixture
def Session(tmp_path):
    engine = create_engine("sqlite:///" + str(tmp_path / "daily.db"), connect_args={"check_same_thread": False, "timeout": 10})
    Base.metadata.create_all(engine)
    yield sessionmaker(bind=engine, expire_on_commit=False)
    engine.dispose()


@pytest.fixture
def clock(monkeypatch):
    monkeypatch.setenv("SX_CREDITS_ENABLED", "1")
    monkeypatch.setenv("SX_DAILY_FREE_CREDITS", "500")
    monkeypatch.setenv("SX_DAILY_FREE_CREDITS_UNTIL", "2027-01-07")

    def set_now(now):
        monkeypatch.setattr(service, "utcnow", lambda: now)

    set_now(DAY_1)
    return set_now


def add_user(db, balance=0, **fields):
    user = User(username="viewer", username_norm="viewer", display_name="viewer", **fields)
    db.add(user)
    db.commit()
    if balance:
        grant_credits(db, user.id, balance, source="earned", idempotency_key=f"start:{user.id}")
        db.commit()
    return user


def spend(db, user, credits, now, *, released=0):
    """A finished cloud job: the balance is down and today's billing row is in."""
    db.add(CloudGenerationBilling(
        job_id=f"job-{now.isoformat()}", user_id=user.id, kind="extend_plus", payment_source="credits",
        status="complete", reserved_credits=credits, captured_credits=credits - released, released_credits=released, created_at=now,
    ))
    account = db.get(CreditAccount, user.id)
    account.available_balance -= credits - released
    db.commit()


def hold(db, user, credits, now):
    """A job still running: its credits are held, not spent."""
    billing = CloudGenerationBilling(
        job_id=f"held-{now.isoformat()}", user_id=user.id, kind="extend_plus", payment_source="credits",
        status="reserved", reserved_credits=credits, created_at=now,
    )
    db.add(billing)
    account = db.get(CreditAccount, user.id)
    account.available_balance -= credits
    account.reserved_balance += credits
    db.commit()
    return billing


def settle(db, user, billing, *, refund):
    account = db.get(CreditAccount, user.id)
    account.reserved_balance -= billing.reserved_credits
    if refund:
        account.available_balance += billing.reserved_credits
        billing.released_credits = billing.reserved_credits
    else:
        billing.captured_credits = billing.reserved_credits
    db.commit()


def balance(db, user):
    db.expire_all()
    account = db.get(CreditAccount, user.id)
    return account.available_balance if account else 0


def test_tops_up_to_the_offer_once_a_day(Session, clock):
    with Session() as db:
        user = add_user(db, 120)
        assert top_up_daily_credits(db, user) == {"credits": 500, "until": "2027-01-07"}
        assert balance(db, user) == 500
        spend(db, user, 300, DAY_1)
        top_up_daily_credits(db, user)
        assert balance(db, user) == 200
        clock(DAY_1 + timedelta(days=1))
        top_up_daily_credits(db, user)
        top_up_daily_credits(db, user)
        assert balance(db, user) == 500
        daily = [row for row in list_transactions(db, user.id) if row["source"] == "daily"]
        assert sorted(row["delta_available"] for row in daily) == [300, 380]


def test_a_full_wallet_spent_today_waits_for_tomorrow(Session, clock):
    # No ledger row marks a day that began at 500, so today's spending has to count.
    with Session() as db:
        user = add_user(db, 500)
        top_up_daily_credits(db, user)
        spend(db, user, 500, DAY_1)
        top_up_daily_credits(db, user)
        assert balance(db, user) == 0
        clock(datetime(2026, 12, 28, 0, 0, tzinfo=timezone.utc))
        top_up_daily_credits(db, user)
        assert balance(db, user) == 500


def test_a_refunded_job_does_not_count_as_spent(Session, clock):
    with Session() as db:
        user = add_user(db, 400)
        spend(db, user, 85, DAY_1, released=85)
        top_up_daily_credits(db, user)
        assert balance(db, user) == 500


@pytest.mark.parametrize("refund", [True, False])
def test_a_job_held_over_midnight_ends_at_the_offer(Session, clock, refund):
    # Topping up the held credits too would leave 1,000 once the job is refunded.
    with Session() as db:
        user = add_user(db, 500)
        billing = hold(db, user, 500, datetime(2026, 12, 27, 23, 59, tzinfo=timezone.utc))
        clock(datetime(2026, 12, 28, 0, 1, tzinfo=timezone.utc))
        top_up_daily_credits(db, user)
        settle(db, user, billing, refund=refund)
        top_up_daily_credits(db, user)
        assert balance(db, user) == 500


@pytest.mark.parametrize("refund, left", [(True, 500), (False, 415)])
def test_a_job_held_today_counts_once(Session, clock, refund, left):
    with Session() as db:
        user = add_user(db, 500)
        billing = hold(db, user, 85, DAY_1)
        top_up_daily_credits(db, user)
        settle(db, user, billing, refund=refund)
        top_up_daily_credits(db, user)
        assert balance(db, user) == left


def test_a_bigger_balance_is_left_alone(Session, clock):
    with Session() as db:
        user = add_user(db, 5000)
        top_up_daily_credits(db, user)
        assert balance(db, user) == 5000


def test_a_negative_balance_is_not_paid_off(Session, clock):
    with Session() as db:
        user = add_user(db, 10)
        debit_credits(db, user.id, 200, source="dispute", idempotency_key="dispute:1")
        db.commit()
        top_up_daily_credits(db, user)
        assert balance(db, user) == -190


def test_the_last_day_counts_and_the_next_does_not(Session, clock):
    with Session() as db:
        user = add_user(db)
        clock(datetime(2027, 1, 8, 0, 0, tzinfo=timezone.utc))
        assert top_up_daily_credits(db, user) is None
        assert balance(db, user) == 0
        clock(datetime(2027, 1, 7, 23, 59, tzinfo=timezone.utc))
        top_up_daily_credits(db, user)
        assert balance(db, user) == 500


@pytest.mark.parametrize("name, value", [
    ("SX_CREDITS_ENABLED", "0"),
    ("SX_DAILY_FREE_CREDITS", "0"),
    ("SX_DAILY_FREE_CREDITS_UNTIL", ""),
    ("SX_DAILY_FREE_CREDITS_UNTIL", "Jan 7"),
])
def test_off_without_credits_an_amount_and_an_end_date(Session, clock, monkeypatch, name, value):
    monkeypatch.setenv(name, value)
    with Session() as db:
        user = add_user(db)
        assert top_up_daily_credits(db, user) is None
        assert balance(db, user) == 0


def test_only_real_accounts_are_topped_up(Session, clock):
    with Session() as db:
        user = add_user(db, account_type="demo")
        assert top_up_daily_credits(db, user) is None
        assert balance(db, user) == 0


def test_two_requests_at_once_top_up_once(Session, clock):
    with Session() as db:
        user_id = add_user(db, 100).id

    def ask(_index):
        with Session() as db:
            top_up_daily_credits(db, db.get(User, user_id))

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(ask, range(8)))
    with Session() as db:
        assert db.get(CreditAccount, user_id).available_balance == 500
