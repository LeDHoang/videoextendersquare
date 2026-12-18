"""Moderation outcomes (migration 20261218_0036): notices, sibling reports, queue paging, support replies.

Audit 2026-12-17: staff actions told nobody, other open reports on the same
target stayed open, the queues stopped at 100 and support had no reply path.
"""
from __future__ import annotations

import logging
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from server.social import email as email_module
from server.social.models import Notice, Report, SupportReply, SupportRequest, User, utcnow
from tests.test_admin_console import (  # noqa: F401  (pytest fixtures)
    PASSWORD,
    REASON,
    actions,
    app,
    code,
    create_pack,
    create_post,
    file_report,
    mutate,
    register,
    staff,
)


@pytest.fixture
def mailbox(monkeypatch):
    """SMTP looks configured; every email lands here instead of a server."""
    monkeypatch.setenv("SX_SMTP_HOST", "smtp.example.invalid")
    monkeypatch.setenv("SX_SMTP_FROM", "echo@example.com")
    sent: list[dict] = []

    def fake_deliver(message):
        sent.append({"to": message["To"], "subject": message["Subject"], "body": message.get_content()})
        return True

    monkeypatch.setattr(email_module, "_deliver", fake_deliver)
    return sent


def user_notices(app, user_id: str) -> list[Notice]:
    with app.state.Session() as db:
        return db.query(Notice).filter(Notice.user_id == user_id).order_by(Notice.created_at, Notice.id).all()


def report_on(client: TestClient, target_type: str, target_id: str, reason: str = "spam") -> str:
    response = mutate(client, "POST", "/api/reports", {"target_type": target_type, "target_id": target_id, "reason": reason})
    assert response.status_code == 200, response.text
    return response.json()["report"]["id"]


@pytest.fixture
def third(app):
    with TestClient(app) as client:
        yield client, register(client, "third_user")


# --- Item 4: reinstate records the reinstating admin -------------------------------------


def test_reinstate_on_a_reviewed_report_records_the_reinstating_admin(app, staff):
    admin_client, _ = staff["admin"]
    mod_client, _ = staff["mod"]
    _, target = staff["user"]
    other_client, _ = staff["other"]
    report_id = file_report(other_client, target["id"])
    suspended = mutate(mod_client, "PATCH", f"/api/moderation/reports/{report_id}", {"action": "suspend_user"})
    assert suspended.json()["report"]["handled_by"] == "mod_user"
    reinstated = mutate(admin_client, "PATCH", f"/api/moderation/reports/{report_id}", {"action": "reinstate_user"})
    assert reinstated.status_code == 200, reinstated.text
    report = reinstated.json()["report"]
    assert report["handled_by"] == "admin_user"
    # Who suspended stays in the history.
    assert [(row["action"], row["actor"]) for row in report["history"]] == [
        ("user.suspend", "mod_user"), ("user.reinstate", "admin_user"),
    ]


# --- Item 1: staff actions tell the people concerned --------------------------------------


def test_report_removal_tells_owner_which_rule_and_every_reporter_the_same_neutral_text(app, staff, third, mailbox):
    mod_client, _ = staff["mod"]
    user_client, target = staff["user"]
    other_client, other = staff["other"]
    third_client, third_user = third
    post_id = create_post(app, target["id"], title="Sunset")
    first = report_on(other_client, "post", post_id, "spam")
    second = report_on(third_client, "post", post_id, "harassment")
    removed = mutate(mod_client, "PATCH", f"/api/moderation/reports/{first}", {
        "action": "remove_content", "resolution": "internal: repeat offender, see ticket 12", "rule": "spam",
    })
    assert removed.status_code == 200, removed.text
    assert removed.json()["closed_reports"] == [second]

    [owner_notice] = user_notices(app, target["id"])
    assert owner_notice.kind == "content_removed"
    assert owner_notice.title == "We removed your post"
    assert "“Sunset”" in owner_notice.body and "community rules: Spam" in owner_notice.body
    assert owner_notice.link == "/support?category=appeal"
    reporter_bodies = {
        user_id: [(row.kind, row.body) for row in user_notices(app, user_id)]
        for user_id in (other["id"], third_user["id"])
    }
    assert reporter_bodies[other["id"]] == reporter_bodies[third_user["id"]]
    [(kind, body)] = reporter_bodies[other["id"]]
    assert kind == "report_reviewed" and "removed" not in body and "Sunset" not in body

    # Emails went to the owner and both reporters; staff notes never reach anyone.
    assert sorted(mail["to"] for mail in mailbox) == [
        "other_user@example.com", "target_user@example.com", "third_user@example.com",
    ]
    owner_mail = next(mail for mail in mailbox if mail["to"] == "target_user@example.com")
    assert owner_mail["subject"] == "We removed your post"
    assert "/support?category=appeal\n\nThe ECHO team" in owner_mail["body"] and "Appeal: http" in owner_mail["body"]
    assert not any("repeat offender" in mail["body"] for mail in mailbox)
    with app.state.Session() as db:
        assert {row.email_status for row in db.query(Notice)} == {"sent"}

    # The owner sees it in the app, with an unread count on /api/auth/me until read.
    assert user_client.get("/api/auth/me").json()["user"]["unread_notices"] == 1
    listed = user_client.get("/api/notices").json()
    assert listed["unread"] == 1 and listed["notices"][0]["link_label"] == "Appeal"
    # A fresh sign-in carries the count too, so the banner shows without a reload.
    with TestClient(app) as again:
        signed_in = again.post("/api/auth/login", json={"identifier": "target_user", "password": PASSWORD})
        assert signed_in.status_code == 200, signed_in.text
        assert signed_in.json()["user"]["unread_notices"] == 1
    assert mutate(user_client, "POST", "/api/notices/read").json() == {"unread": 0}
    assert user_client.get("/api/auth/me").json()["user"]["unread_notices"] == 0


def test_suspend_from_a_report_emails_the_suspended_account(app, staff, mailbox):
    mod_client, _ = staff["mod"]
    _, target = staff["user"]
    other_client, _ = staff["other"]
    report_id = report_on(other_client, "user", target["id"], "spam")
    suspended = mutate(mod_client, "PATCH", f"/api/moderation/reports/{report_id}", {"action": "suspend_user", "rule": "harassment"})
    assert suspended.status_code == 200
    [notice] = user_notices(app, target["id"])
    assert notice.kind == "account_suspended"
    assert "@target_user" in notice.body and "community rules: Harassment" in notice.body
    assert "signed out" in notice.body
    suspended_mail = next(mail for mail in mailbox if mail["to"] == "target_user@example.com")
    assert suspended_mail["subject"] == "Your ECHO account is suspended"


def test_console_actions_notify_with_the_chosen_rule_or_the_rules_as_a_whole(app, staff, mailbox):
    admin_client, _ = staff["admin"]
    mod_client, _ = staff["mod"]
    _, target = staff["user"]
    post_id = create_post(app, target["id"], title="Alps")
    removed = mutate(mod_client, "POST", f"/api/admin/content/post/{post_id}/remove", {"reason": "spam ring", "rule": "spam"})
    assert removed.status_code == 200, removed.text
    suspended = mutate(mod_client, "POST", f"/api/admin/users/{target['id']}/suspend", REASON)
    assert suspended.status_code == 200, suspended.text
    reinstated = mutate(admin_client, "POST", f"/api/admin/users/{target['id']}/reinstate", REASON)
    assert reinstated.status_code == 200
    pack_id = create_pack(app, target["id"])
    assert mutate(mod_client, "POST", f"/api/admin/content/pack/{pack_id}/remove", REASON).status_code == 200
    restored = mutate(admin_client, "POST", f"/api/admin/content/pack/{pack_id}/restore", REASON)
    assert restored.status_code == 200, restored.text
    notices = user_notices(app, target["id"])
    assert [row.kind for row in notices] == [
        "content_removed", "account_suspended", "account_reinstated", "content_removed", "content_restored",
    ]
    assert "community rules: Spam" in notices[0].body
    # No rule chosen: the text names the rules as a whole.
    assert "community rules." in notices[1].body and "rules:" not in notices[1].body
    assert notices[4].title == "We restored your Reel Pack" and "back as a draft" in notices[4].body
    assert not any(text in notice.body for notice in notices for text in ("spam ring", "staff test"))
    assert mutate(mod_client, "POST", f"/api/admin/users/{target['id']}/suspend", {"reason": "abc", "rule": "nope"}).status_code == 422


def test_smtp_unset_keeps_the_notice_and_logs_that_no_email_went(app, staff, monkeypatch, caplog):
    monkeypatch.delenv("SX_SMTP_HOST", raising=False)
    monkeypatch.delenv("SX_SMTP_FROM", raising=False)
    mod_client, _ = staff["mod"]
    _, target = staff["user"]
    post_id = create_post(app, target["id"])
    with caplog.at_level(logging.WARNING, logger="server.social.notices"):
        assert mutate(mod_client, "POST", f"/api/admin/content/post/{post_id}/remove", REASON).status_code == 200
    [notice] = user_notices(app, target["id"])
    assert notice.email_status == "off"
    assert "SX_SMTP_HOST or SX_SMTP_FROM is unset" in caplog.text


def test_a_failed_send_is_logged_and_recorded(app, staff, monkeypatch, caplog):
    monkeypatch.setenv("SX_SMTP_HOST", "smtp.example.invalid")
    monkeypatch.setenv("SX_SMTP_FROM", "echo@example.com")

    def broken(_message):
        raise OSError("connection refused")

    monkeypatch.setattr(email_module, "_deliver", broken)
    mod_client, _ = staff["mod"]
    _, target = staff["user"]
    post_id = create_post(app, target["id"])
    with caplog.at_level(logging.ERROR, logger="server.social.email"):
        assert mutate(mod_client, "POST", f"/api/admin/content/post/{post_id}/remove", REASON).status_code == 200
    [notice] = user_notices(app, target["id"])
    assert notice.email_status == "failed"
    assert "Email delivery failed: We removed your post" in caplog.text


def test_the_rule_comes_from_staff_never_from_the_reporters_reason(app, staff):
    mod_client, _ = staff["mod"]
    _, target = staff["user"]
    other_client, _ = staff["other"]
    graver = create_post(app, target["id"], title="Cat video")
    plain = create_post(app, target["id"], title="Dog video")
    # A reporter calls a spam post child abuse: the owner is told Spam, the rule staff picked.
    first = report_on(other_client, "post", graver, "child_safety")
    assert mutate(mod_client, "PATCH", f"/api/moderation/reports/{first}", {"action": "remove_content", "rule": "spam"}).status_code == 200
    # No rule picked: the community rules as a whole, whatever the reporter chose.
    second = report_on(other_client, "post", plain, "sexual")
    assert mutate(mod_client, "PATCH", f"/api/moderation/reports/{second}", {"action": "remove_content"}).status_code == 200
    bodies = [row.body for row in user_notices(app, target["id"])]
    assert "community rules: Spam" in bodies[0] and "minors" not in bodies[0]
    assert "community rules." in bodies[1] and "rules:" not in bodies[1]
    assert mutate(mod_client, "PATCH", f"/api/moderation/reports/{report_on(other_client, 'user', target['id'])}", {"action": "resolve", "rule": "nope"}).status_code == 422


def test_closing_an_account_emails_its_old_address_once(app, staff, mailbox):
    admin_client, _ = staff["admin"]
    _, target = staff["user"]
    deleted = mutate(admin_client, "POST", f"/api/admin/users/{target['id']}/delete", {"reason": "privacy request", "confirm_username": "target_user"})
    assert deleted.status_code == 200, deleted.text
    [mail] = [mail for mail in mailbox if mail["to"] == "target_user@example.com"]
    assert mail["subject"] == "Your ECHO account was closed"
    assert "@target_user" in mail["body"] and "privacy request" not in mail["body"]
    assert "Support: http" in mail["body"]


def test_closing_a_demo_account_emails_nobody(app, staff, mailbox):
    admin_client, _ = staff["admin"]
    _, target = staff["user"]
    with app.state.Session() as db:
        db.get(User, target["id"]).account_type = "demo"
        db.commit()
    deleted = mutate(admin_client, "POST", f"/api/admin/users/{target['id']}/delete", {"reason": "cleanup", "confirm_username": "target_user"})
    assert deleted.status_code == 200, deleted.text
    assert [mail for mail in mailbox if mail["to"] == "target_user@example.com"] == []


# --- Item 3: other open reports on the target -------------------------------------------


def test_suspend_from_a_post_report_also_closes_reports_on_the_account(app, staff, third):
    mod_client, _ = staff["mod"]
    _, target = staff["user"]
    other_client, _ = staff["other"]
    third_client, third_user = third
    post_id = create_post(app, target["id"])
    on_post = report_on(other_client, "post", post_id)
    on_user = report_on(third_client, "user", target["id"])
    suspended = mutate(mod_client, "PATCH", f"/api/moderation/reports/{on_post}", {"action": "suspend_user"})
    assert suspended.json()["closed_reports"] == [on_user]
    with app.state.Session() as db:
        assert db.get(Report, on_user).status == "resolved"
    assert ("report.auto_resolve", "report", on_user, on_user) in actions(app)
    # The account report's reporter hears back too, with the same neutral text.
    assert [row.kind for row in user_notices(app, third_user["id"])] == ["report_reviewed"]


def test_dismiss_leaves_other_reports_on_the_target_open(app, staff, third):
    mod_client, _ = staff["mod"]
    _, target = staff["user"]
    other_client, other = staff["other"]
    third_client, _ = third
    post_id = create_post(app, target["id"])
    spam = report_on(other_client, "post", post_id, "spam")
    grave = report_on(third_client, "post", post_id, "child_safety")
    dismissed = mutate(mod_client, "PATCH", f"/api/moderation/reports/{spam}", {"action": "dismiss"})
    assert dismissed.json()["closed_reports"] == []
    with app.state.Session() as db:
        assert db.get(Report, grave).status == "open"
    # The reporter hears the same neutral text as after a removal.
    assert [row.kind for row in user_notices(app, other["id"])] == ["report_reviewed"]


def test_console_removal_and_suspension_close_open_reports_with_an_audit_row_each(app, staff, third):
    mod_client, _ = staff["mod"]
    _, target = staff["user"]
    other_client, other = staff["other"]
    third_client, third_user = third
    post_id = create_post(app, target["id"])
    on_post = [report_on(other_client, "post", post_id), report_on(third_client, "post", post_id)]
    on_user = report_on(other_client, "user", target["id"])
    assert mutate(mod_client, "POST", f"/api/admin/content/post/{post_id}/remove", REASON).status_code == 200
    assert mutate(mod_client, "POST", f"/api/admin/users/{target['id']}/suspend", REASON).status_code == 200
    with app.state.Session() as db:
        for report_id in [*on_post, on_user]:
            report = db.get(Report, report_id)
            assert report.status == "resolved" and db.get(User, report.moderator_id).username == "mod_user"
    logged = actions(app)
    for report_id in [*on_post, on_user]:
        assert ("report.auto_resolve", "report", report_id, report_id) in logged
    listed = mod_client.get("/api/moderation/reports").json()["reports"]
    assert listed == []
    # Every reporter hears back once per closing action, with the same neutral text.
    assert [row.kind for row in user_notices(app, other["id"])] == ["report_reviewed", "report_reviewed"]
    assert [row.kind for row in user_notices(app, third_user["id"])] == ["report_reviewed"]


# --- Item 2: queues page past 100 --------------------------------------------------------


def test_report_queue_pages_past_100_in_priority_then_age_order(app, staff):
    mod_client, mod = staff["mod"]
    _, target = staff["user"]
    start = utcnow() - timedelta(days=1)
    with app.state.Session() as db:
        for index in range(130):
            db.add(Report(
                reporter_id=mod["id"], target_type="user", target_id=target["id"],
                reason="illegal" if index % 10 == 0 else "spam",
                # Pairs share a timestamp, so the id breaks ties.
                created_at=start + timedelta(seconds=index // 2),
            ))
        db.commit()
        expected = [row.id for row in db.query(Report).all()]
    seen, cursor, pages = [], None, 0
    while True:
        params = {"limit": 50, **({"cursor": cursor} if cursor else {})}
        page = mod_client.get("/api/moderation/reports", params=params).json()
        seen += [(row["id"], row["priority"]) for row in page["reports"]]
        pages += 1
        cursor = page["next_cursor"]
        if not cursor:
            break
    assert pages == 3 and len(seen) == 130 and sorted(row_id for row_id, _ in seen) == sorted(expected)
    priorities = [priority for _, priority in seen]
    assert priorities == sorted(priorities, reverse=True) and priorities.count(True) == 13
    assert mod_client.get("/api/moderation/reports", params={"cursor": "not-a-cursor"}).status_code == 422


def test_support_queue_pages_past_100(app, staff):
    mod_client, _ = staff["mod"]
    start = utcnow() - timedelta(days=1)
    with app.state.Session() as db:
        for index in range(105):
            db.add(SupportRequest(category="bug", email=f"p{index}@example.com", body="x", created_at=start + timedelta(seconds=index)))
        db.commit()
    first = mod_client.get("/api/moderation/support", params={"limit": 100}).json()
    assert len(first["requests"]) == 100 and first["next_cursor"]
    second = mod_client.get("/api/moderation/support", params={"limit": 100, "cursor": first["next_cursor"]}).json()
    assert [row["email"] for row in second["requests"]] == [f"p{index}@example.com" for index in range(100, 105)]
    assert second["next_cursor"] is None


# --- Item 5: support replies -------------------------------------------------------------


def test_staff_reply_reaches_a_signed_in_requester_in_the_app_and_by_email(app, staff, mailbox):
    mod_client, _ = staff["mod"]
    user_client, target = staff["user"]
    created = mutate(user_client, "POST", "/api/support", {"category": "account", "subject": "Login", "body": "Cannot sign in on Quest."})
    assert created.status_code == 202, created.text
    request_id = created.json()["id"]
    queued = mod_client.get("/api/moderation/support").json()["requests"]
    # The email field was left blank: staff see the account's address.
    assert queued[0]["email"] is None and queued[0]["account_email"] == "target_user@example.com"

    replied = mutate(mod_client, "POST", f"/api/moderation/support/{request_id}/reply", {"body": "Try signing out of the Quest browser first."})
    assert replied.status_code == 200, replied.text
    request = replied.json()["request"]
    assert request["status"] == "in_progress"
    assert [(row["author"], row["body"]) for row in request["replies"]] == [("mod_user", "Try signing out of the Quest browser first.")]

    mail = next(mail for mail in mailbox if mail["subject"] == "ECHO support replied to your request")
    assert mail["to"] == "target_user@example.com"
    assert "Try signing out of the Quest browser first." in mail["body"] and request_id in mail["body"]
    with app.state.Session() as db:
        assert db.query(SupportReply).one().email_status == "sent"
    [notice] = user_notices(app, target["id"])
    assert notice.kind == "support_reply" and notice.email_status == "none"

    mine = user_client.get("/api/support/mine").json()["requests"]
    assert mine[0]["id"] == request_id and mine[0]["replies"][0]["body"] == "Try signing out of the Quest browser first."
    assert "moderator_note" not in mine[0]
    assert ("support.reply", "support", request_id, None) in actions(app)


def test_staff_reply_to_a_signed_out_request_is_emailed_only(app, staff, mailbox, monkeypatch):
    mod_client, _ = staff["mod"]
    monkeypatch.setattr("server.routers.support.verify_turnstile", lambda *args: None)
    with TestClient(app) as anonymous:
        created = anonymous.post(
            "/api/support", json={"category": "appeal", "email": "appeal@example.com", "body": "Please review."},
            headers={"origin": "http://testserver"},
        )
    assert created.status_code == 202, created.text
    request_id = created.json()["id"]
    replied = mutate(mod_client, "POST", f"/api/moderation/support/{request_id}/reply", {"body": "We reinstated your account."})
    assert replied.status_code == 200, replied.text
    assert [mail["to"] for mail in mailbox if mail["subject"].startswith("ECHO support")] == ["appeal@example.com"]
    with app.state.Session() as db:
        assert db.query(Notice).count() == 0
    assert code(mutate(mod_client, "POST", f"/api/moderation/support/{request_id}/reply", {"body": "   "})) == "BODY_REQUIRED"


def test_deleting_an_account_deletes_its_notices(app, staff):
    admin_client, _ = staff["admin"]
    mod_client, _ = staff["mod"]
    _, target = staff["user"]
    post_id = create_post(app, target["id"])
    assert mutate(mod_client, "POST", f"/api/admin/content/post/{post_id}/remove", REASON).status_code == 200
    assert len(user_notices(app, target["id"])) == 1
    deleted = mutate(admin_client, "POST", f"/api/admin/users/{target['id']}/delete", {"reason": "gdpr request", "confirm_username": "target_user"})
    assert deleted.status_code == 200, deleted.text
    assert user_notices(app, target["id"]) == []
