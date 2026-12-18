"""Every text ECHO sends to a person about a staff decision, a report or a support reply.

They are all here so the owner can review the wording in one place. Each one
is shown in the app (Support page, NOTICES) and, where SMTP is set, emailed:
the email is the title as subject, the body, then the link as a full URL.

Rules for these texts:
- Short and plain.
- Never include a moderator's note or reason: those are internal.
- A reporter never learns what happened to another person's account or content.
  Every report outcome (removed, suspended, dismissed, no action) gets the same
  text, so the text itself cannot reveal the action.
"""

from __future__ import annotations

# The rules a person can be told they broke. Keys match the console's RULE
# choice; names match "2. What is not allowed" on /rules.
RULES = {
    "illegal": "Illegal content",
    "minors": "Sexual content involving minors",
    "non_consensual": "Non-consensual content",
    "harassment": "Harassment",
    "copyright": "Copyright infringement",
    "spam": "Spam",
}

# Report reason -> rule. None means no single rule fits: the text then names
# the community rules as a whole.
REASON_RULES = {
    "child_safety": "minors",
    "illegal": "illegal",
    "spam": "spam",
    "impersonation": "spam",
    "harassment": "harassment",
    "hate": "harassment",
    "violence": "harassment",
    "sexual": "non_consensual",
    "privacy": None,
    "other": None,
}

THINGS = {
    "post": "post",
    "pack": "Reel Pack",
    "comment": "comment",
    "message": "message",
    "user": "profile",
}

APPEAL_LINK = "/support?category=appeal"
SUPPORT_LINK = "/support"

# Label of the link under a notice in the app, and before the URL in an email.
LINK_LABELS = {
    "content_removed": "Appeal",
    "account_suspended": "Appeal",
    "support_reply": "Your requests",
}

TEMPLATES = {
    "content_removed": (
        "We removed your {thing}",
        "We removed your {thing}{label} because it breaks our community rules{rule}.\n\n"
        "If you think we got this wrong, you can appeal.",
    ),
    "account_suspended": (
        "Your ECHO account is suspended",
        "We suspended your account @{username} because it breaks our community rules{rule}. "
        "You cannot sign in while it is suspended.\n\n"
        "If you think we got this wrong, you can appeal. The appeal form works while you are signed out.",
    ),
    "account_reinstated": (
        "Your ECHO account is active again",
        "We lifted the suspension on @{username}. You can sign in again.",
    ),
    "content_restored": (
        "We restored your {thing}",
        "We restored your {thing}{label} after another review.{draft}",
    ),
    "report_reviewed": (
        "We reviewed your report",
        "Thanks for reporting a {thing}. Our team reviewed it against our community rules. "
        "To protect everyone's privacy, we do not share what action we take on other people's "
        "accounts or posts.",
    ),
    "support_reply": (
        "ECHO support replied to your request",
        "{reply}\n\n"
        "Reference: {request_id}\n"
        "To follow up, send a new request on the Support page and quote this reference.",
    ),
}

PACK_DRAFT = " It is back as a draft. Publish it again when you are ready."
EMAIL_SIGNATURE = "The ECHO team"


def rule_phrase(rule: str | None) -> str:
    """': Spam' after "community rules", or nothing when no single rule applies."""
    return f": {RULES[rule]}" if rule in RULES else ""


def label_phrase(label: str | None) -> str:
    """The person's own title or text, quoted, so they know which item it was."""
    text = " ".join(str(label or "").split())
    if not text:
        return ""
    if len(text) > 60:
        text = text[:59].rstrip() + "…"
    return f" “{text}”"


def render(kind: str, **values) -> tuple[str, str]:
    title, body = TEMPLATES[kind]
    return title.format(**values), body.format(**values)


def email_text(body: str, link_label: str | None, link_url: str | None) -> str:
    parts = [body]
    if link_label and link_url:
        parts.append(f"{link_label}: {link_url}")
    parts.append(EMAIL_SIGNATURE)
    return "\n\n".join(parts) + "\n"
