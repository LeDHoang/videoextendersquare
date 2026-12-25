"""Minimal SMTP delivery for account recovery, verification, support and staff-decision messages."""

from __future__ import annotations

import logging
import os
import smtplib
from email.message import EmailMessage
from urllib.parse import urlencode

logger = logging.getLogger(__name__)


def _public_base() -> str:
    return os.environ.get("SX_PUBLIC_URL", "http://localhost:5173").rstrip("/")


def public_url(path: str) -> str:
    return _public_base() + path


def password_reset_link(token: str) -> str:
    return _public_base() + "/reset-password?" + urlencode({"token": token})


def email_verification_link(token: str) -> str:
    return _public_base() + "/verify-email?" + urlencode({"token": token})


def verification_ttl_minutes() -> int:
    """``SX_EMAIL_VERIFY_TTL_MIN`` (default 1440 = 24 h); bad values fall back."""
    try:
        value = int(os.environ.get("SX_EMAIL_VERIFY_TTL_MIN", "1440").strip())
    except ValueError:
        return 1440
    return value if value > 0 else 1440


def send_password_reset_email(recipient: str, token: str) -> bool:
    message = EmailMessage()
    message["Subject"] = "Reset your ECHO password"
    message["To"] = recipient
    message.set_content(
        "A password reset was requested for your ECHO account.\n\n"
        + password_reset_link(token)
        + "\n\nThis link expires in 30 minutes. If you did not request it, ignore this email.\n"
    )
    return _deliver(message)


def send_verification_email(recipient: str, token: str) -> bool:
    minutes = verification_ttl_minutes()
    window = f"{minutes // 60} hours" if minutes % 60 == 0 and minutes >= 120 else f"{minutes} minutes"
    message = EmailMessage()
    message["Subject"] = "Confirm your email to finish creating your ECHO account"
    message["To"] = recipient
    message.set_content(
        "Confirm this email address to finish creating your ECHO account.\n\n"
        + email_verification_link(token)
        + f"\n\nThis link works once and expires in {window}. "
        "If you did not sign up, ignore this email and no account will be created.\n"
    )
    return _deliver(message)


def send_account_exists_email(recipient: str) -> bool:
    """Sign-up with an address that already has an active account: tell the owner,
    so the sign-up form itself never says whether the address is registered."""
    message = EmailMessage()
    message["Subject"] = "You already have an ECHO account"
    message["To"] = recipient
    message.set_content(
        "Someone tried to create an ECHO account with this email address, "
        "but it already belongs to an account.\n\n"
        "Sign in: " + _public_base() + "/login\n"
        "Forgot your password? " + _public_base() + "/forgot-password\n\n"
        "If this was not you, ignore this email. Nothing has changed on your account.\n"
    )
    return _deliver(message)


def support_inbox_link() -> str:
    base = os.environ.get("SX_PUBLIC_URL", "http://localhost:5173").rstrip("/")
    return base + "/moderation?" + urlencode({"tab": "support"})


def send_report_alert(report_id: str, reason: str, target_type: str) -> bool:
    """Tell the support inbox about a report that cannot wait. Runs as a background task.

    Like the support notification it carries no names and no content, only what is needed to find the report.
    """
    label = reason.replace("_", " ")
    recipient = os.environ.get("SX_SUPPORT_EMAIL", "").strip()
    if not recipient:
        logger.warning("Urgent report %s (%s) received; SX_SUPPORT_EMAIL is unset", report_id, label)
        return False
    message = EmailMessage()
    message["Subject"] = f"[ECHO urgent] Report: {label}"
    message["To"] = recipient
    message.set_content(
        "A report arrived that needs action now.\n\n"
        f"Reason: {label}\n"
        f"About: a {target_type}\n"
        f"Report ID: {report_id}\n\n"
        "Open the queue: " + public_url("/moderation?" + urlencode({"tab": "reports"})) + "\n"
    )
    try:
        return _deliver(message)
    except Exception:
        logger.exception("Alert delivery failed for report %s", report_id)
        return False


def send_support_notification(request_id: str, category: str, subject: str) -> bool:
    """Tell the support inbox a request arrived. Runs as a background task.

    Only the category, id, subject and an inbox link are sent; the body and the
    requester's email stay in the database to keep PII out of mailboxes.
    """
    recipient = os.environ.get("SX_SUPPORT_EMAIL", "").strip()
    if not recipient:
        logger.info("Support request %s (%s) received; SX_SUPPORT_EMAIL is unset", request_id, category)
        return False
    message = EmailMessage()
    clean_subject = " ".join(str(subject or "").split())[:120]
    message["Subject"] = f"[ECHO support] {category}: {clean_subject or '(no subject)'}"
    message["To"] = recipient
    message.set_content(
        "A new support request arrived.\n\n"
        f"Category: {category}\n"
        f"Request ID: {request_id}\n"
        f"Subject: {clean_subject or '(no subject)'}\n\n"
        "Open the inbox: " + support_inbox_link() + "\n"
    )
    try:
        return _deliver(message)
    except Exception:
        logger.exception("Support notification delivery failed for request %s", request_id)
        return False


SUPPORT_TOPICS = {
    "appeal": "Appeal a moderation decision",
    "report_content": "Report a post, Reel Pack or profile",
    "intimate_image": "Remove an intimate image shared without consent",
    "copyright": "Copyright complaint",
    "privacy": "Privacy or data request",
    "account": "Account help",
    "bug": "Bug report",
    "other": "Something else",
}


def send_support_receipt(recipient: str, request_id: str, category: str) -> bool:
    """Confirm a support request to the person who sent it. Runs as a background task.

    A signed-out request can name any address, so nothing the requester typed is
    echoed back: only the reference and the topic. That keeps the form from
    being used to send arbitrary text to someone else.
    """
    message = EmailMessage()
    message["Subject"] = "We received your ECHO support request"
    message["To"] = recipient
    message.set_content(
        "We received your support request.\n\n"
        f"Reference: {request_id}\n"
        f"Topic: {SUPPORT_TOPICS.get(category, category)}\n\n"
        "Our team reads every request and replies to this address. "
        "Quote the reference if you need to follow up.\n\n"
        "If you did not contact ECHO support, ignore this email.\n"
    )
    try:
        return _deliver(message)
    except Exception:
        logger.exception("Support receipt delivery failed for request %s", request_id)
        return False


def smtp_configured() -> bool:
    return bool(os.environ.get("SX_SMTP_HOST", "").strip() and os.environ.get("SX_SMTP_FROM", "").strip())


def send_text_email(recipient: str, subject: str, text: str) -> str:
    """Send a notice or support reply. Returns "sent", "off" (SMTP unset) or "failed" (logged)."""
    message = EmailMessage()
    message["Subject"] = subject
    message["To"] = recipient
    message.set_content(text)
    try:
        return "sent" if _deliver(message) else "off"
    except Exception:
        logger.exception("Email delivery failed: %s", subject)
        return "failed"


def _deliver(message: EmailMessage) -> bool:
    host = os.environ.get("SX_SMTP_HOST", "").strip()
    sender = os.environ.get("SX_SMTP_FROM", "").strip()
    if not host or not sender:
        logger.warning("Email not sent: SX_SMTP_HOST or SX_SMTP_FROM is unset")
        return False
    message["From"] = sender

    port = int(os.environ.get("SX_SMTP_PORT", "465"))
    username = os.environ.get("SX_SMTP_USERNAME", "")
    password = os.environ.get("SX_SMTP_PASSWORD", "")
    use_ssl = os.environ.get("SX_SMTP_SSL", "1").lower() in {"1", "true", "yes"}

    client_class = smtplib.SMTP_SSL if use_ssl else smtplib.SMTP
    with client_class(host, port, timeout=15) as client:
        if not use_ssl and os.environ.get("SX_SMTP_STARTTLS", "1").lower() in {"1", "true", "yes"}:
            client.starttls()
        if username:
            client.login(username, password)
        client.send_message(message)
    return True
