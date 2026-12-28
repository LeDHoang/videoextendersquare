"""Counts kept next to their rows (likes, saves, comments, followers, views, posts).

Two requests at the same moment read the same old number, so the step is made
by the database in the UPDATE itself, and only by the request that really
added or removed the row.
"""

from __future__ import annotations

from sqlalchemy import case
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session


def stepped(column, step: int, floor=0):
    """The new value to assign to a counter: *column* moved by *step*, never under *floor*."""
    return case((column + step > floor, column + step), else_=floor)


def insert_once(db: Session, row) -> bool:
    """Add a row that may exist only once. False when a request at the same moment added it
    first: the transaction is rolled back, so call this before any other change."""
    db.add(row)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        return False
    return True


def delete_once(db: Session, row) -> bool:
    """Delete *row*. False when a request at the same moment deleted it first."""
    model = type(row)
    return bool(db.query(model).filter(model.id == row.id).delete(synchronize_session=False))
