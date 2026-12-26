"""Forget what the recommender learned about one person (Clear personalization, account deletion)."""

from __future__ import annotations

from sqlalchemy import or_
from sqlalchemy.orm import Session

from server.social.models import (
    ActorCreatorAffinity,
    ActorItemAffinity,
    ActorTagAffinity,
    CoWatchPair,
    EngagementEvent,
    RecommendationDismissal,
    RecommendationImpression,
    RecommendationRequest,
    RecommendationSession,
)


def forget_person(db: Session, user_id: str) -> None:
    """Delete the person's recommendation state; the caller commits.

    Their raw events stay as anonymous counts. Without the link nothing can learn from
    them again: the feed reads the last days' events by person to skip watched reels.
    ``view_dedup`` is not touched, so a reel watched again the same day is not a new view.
    """
    # Requests, impressions and event links are cleared explicitly rather than
    # left to ON DELETE, which SQLite skips without its foreign_keys pragma.
    # The anonymous id is cleared too, so the cookie's earlier signed-out
    # history cannot be tied back to the account.
    actor_key = f"u:{user_id}"
    session_ids = [
        row[0]
        for row in db.query(RecommendationSession.id).filter(
            or_(RecommendationSession.user_id == user_id, RecommendationSession.actor_key == actor_key)
        )
    ]
    if session_ids:
        db.query(EngagementEvent).filter(EngagementEvent.recommendation_session_id.in_(session_ids)).update(
            {
                EngagementEvent.recommendation_session_id: None,
                EngagementEvent.recommendation_request_id: None,
                EngagementEvent.recommendation_impression_id: None,
            },
            synchronize_session=False,
        )
        for model in (RecommendationImpression, RecommendationRequest):
            db.query(model).filter(model.session_id.in_(session_ids)).delete(synchronize_session=False)
        db.query(RecommendationSession).filter(RecommendationSession.id.in_(session_ids)).delete(
            synchronize_session=False
        )
    for model in (RecommendationDismissal, ActorItemAffinity, ActorCreatorAffinity, ActorTagAffinity):
        db.query(model).filter(or_(model.user_id == user_id, model.actor_key == actor_key)).delete(
            synchronize_session=False
        )
    db.query(CoWatchPair).filter(CoWatchPair.actor_key == actor_key).delete(synchronize_session=False)
    db.query(EngagementEvent).filter(EngagementEvent.user_id == user_id).update(
        {EngagementEvent.user_id: None, EngagementEvent.anonymous_id: None}, synchronize_session=False
    )
