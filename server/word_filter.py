"""The word filter: public text with a blocked word is refused before it is saved.

The words are in server/blocked_words.py; ``SX_BLOCKED_WORDS`` adds more (comma-separated,
same rules, read at call time). Routes call ``check`` with the values that change, so old
text never blocks an edit. Private messages are not filtered.

Every step passes over the text a fixed number of times, and every repeat in a pattern
has an upper bound, so the time grows with the length of the text and nothing else.
"""

from __future__ import annotations

import os
import re
import unicodedata
from functools import lru_cache
from itertools import groupby

from fastapi import HTTPException

from server.blocked_words import ALLOWED, BLOCKED

# The planes that hold every combining mark and formatting character.
_CHARS = [chr(code) for code in (*range(0x20000), *range(0xE0000, 0xE0200))]
# Apostrophes ("I'll" is read as "ill"), and blank letters that Unicode does not call formatting.
_INVISIBLE = frozenset("'`´‘’ʼ\u115f\u1160\u2800\u3164\uffa0").union(c for c in _CHARS if unicodedata.category(c) == "Cf")
_MARKS = frozenset(c for c in _CHARS if unicodedata.category(c) == "Mn" or unicodedata.combining(c))
# One sign can stand for a whole phrase (U+FDFA is 18 characters).
_PHRASE_SIGNS = frozenset(c for c in _CHARS if len(unicodedata.normalize("NFKC", c)) > 3)
del _CHARS

_LOOK_ALIKES = str.maketrans(
    # Cyrillic, Greek, Latin letters without a plain base letter, and the dollar sign.
    "авеёіїјкмнорсԁһԛѕтухԝ" "αβγεηικνορςτυχω" "đøłıħŧ" "$",
    "abeeiijkmhopcdhqstyxw" "abyenikvopstuxw" "doliht" "s",
)
# "1" stands for i and for l, so both letters are read as i, in the terms too.
_DIGITS = str.maketrans("013457l", "oieasti")

_AT_IN_WORD = re.compile(r"(?<=[^\W_])@(?=[^\W_])")
# Digits before or after a word, as in "name88".
_OUTER_DIGITS = re.compile(r"(?<=[^\W\d_])\d+(?![^\W_])|(?<![^\W_])\d+(?=[^\W\d_])")
# What stands between two single characters ("a b c"), and between two parts of a word ("ab-c").
_BETWEEN_SINGLES = re.compile(r"(?<![^\W_])([^\W_])[\W_]{1,3}(?=[^\W_](?![^\W_]))")
_INSIDE_WORD = re.compile(r"(?<=[^\W_])[._\-]{1,3}(?=[^\W_])")
_NOT_A_LETTER = re.compile(r"[\W_]+")
_LONG_RUN = re.compile(r"(.)\1{2,}")

LABELS = {"display_name": "display name", "text": "comment", "location": "place"}


def _clean(text: str) -> str:
    """Lower case, one form per letter, without invisible characters."""
    if text.isascii():
        return text.replace("'", "").replace("`", "").lower()
    kept, marks = [], 0
    for char in text:
        if char in _INVISIBLE:
            continue
        # Normalizing a long pile of marks takes quadratic time; no real letter has over three.
        marks = marks + 1 if char in _MARKS else 0
        if marks <= 3:
            kept.append(" " if char in _PHRASE_SIGNS else char)
    return unicodedata.normalize("NFC", unicodedata.normalize("NFKC", "".join(kept)).casefold())


def _plain(cleaned: str) -> str:
    """Without accents, look-alikes as the letter they stand for. Digits stay."""
    if not cleaned.isascii():
        bare = "".join([char for char in unicodedata.normalize("NFD", cleaned) if char not in _MARKS])
        cleaned = unicodedata.normalize("NFC", bare)  # Korean letters are back in one piece.
    return _AT_IN_WORD.sub("a", cleaned.translate(_LOOK_ALIKES))


def _words(text: str) -> str:
    return _NOT_A_LETTER.sub(" ", text).strip()


def _folded_words(plain: str) -> str:
    """The words as the patterns read them: digits as letters, no letter more than twice in a row.
    A number stays a number ("Level 1 will kill you")."""
    words = [word if word.isdigit() else word.translate(_DIGITS) for word in _words(plain).split(" ")]
    return _LONG_RUN.sub(r"\1\1", " ".join(words))


def _readings(plain: str) -> set[str]:
    """The text as written, with spelled-out letters joined, and each without outer digits."""
    texts = {plain, _OUTER_DIGITS.sub("", plain)}
    texts |= {joined for text in texts for joined in (_BETWEEN_SINGLES.sub(r"\1", text), _INSIDE_WORD.sub("", text))}
    return {_folded_words(text) for text in texts}


def _spelled(words: str, stretch: bool) -> tuple[str, str]:
    """A pattern for one term, as its first letter and the rest. The spaces are optional;
    with ``stretch`` each letter may be doubled."""
    parts = []
    for char, run in groupby(words):
        count = len(list(run))
        parts.append(" ?" if char == " " else char * count + (char + "?" if stretch and count == 1 else ""))
    return parts[0], "".join(parts[1:])


def _any_of(patterns: set[tuple[str, str]]) -> str:
    """One pattern for all of them. Grouped by first letter: most places in a text fit none."""
    groups = [
        first + "(?:" + "|".join(rest for _, rest in group) + ")"
        for first, group in groupby(sorted(patterns), key=lambda pattern: pattern[0])
    ]
    return "(?:" + "|".join(groups or ["(?!)"]) + ")"


def _compile(blocked: list[str], allowed: list[str], words) -> re.Pattern | None:
    """One pattern for all terms. An allowed phrase that starts first, or at the same
    place, takes its text away from the blocked terms (group ``ok``)."""
    whole, inside, innocent, innocent_starts = set(), set(), set(), set()
    for term in blocked:
        key = words(term)
        if key:
            # Doubling a letter of a short term makes other words ("kyss" is Swedish).
            (inside if term.endswith("*") else whole).add(_spelled(key, stretch=len(key) >= 5))
    for term in allowed:
        key = words(term)
        (innocent if " " in key else innocent_starts).add(_spelled(key, stretch=False))
    if not whole and not inside:
        return None

    start, end = r"(?<![^\W\d_])", r"(?![^\W\d_])"
    return re.compile(
        f"(?P<ok>{_any_of(innocent)}|{start}{_any_of(innocent_starts)})"
        f"|{start}{_any_of(whole)}{end}|{_any_of(inside)}"
    )


@lru_cache(maxsize=4)
def _rules(extra: str) -> tuple[re.Pattern | None, re.Pattern | None]:
    """The patterns for text without accents, and for text with them."""
    terms = [_clean(term.strip()) for term in (*(term for group in BLOCKED.values() for term in group), *extra.split(","))]
    innocent = [_clean(term) for term in ALLOWED]
    return (
        _compile([term for term in terms if term.isascii()], [term for term in innocent if term.isascii()],
                 lambda term: _folded_words(_plain(term))),
        _compile([term for term in terms if not term.isascii()], [term for term in innocent if not term.isascii()], _words),
    )


def has_blocked_words(text: str) -> bool:
    cleaned = _clean(str(text or ""))
    plain_rules, accent_rules = _rules(os.environ.get("SX_BLOCKED_WORDS", ""))
    searches = [(plain_rules, reading) for reading in _readings(_plain(cleaned))]
    if not cleaned.isascii():
        searches.append((accent_rules, _words(cleaned)))
    return any(
        match.lastgroup != "ok"
        for rules, reading in searches if rules
        for match in rules.finditer(reading)
    )


def check(field: str, *values: str) -> None:
    """Raise 422 when a value has a blocked word. ``field`` is the name in the request body."""
    if any(has_blocked_words(value) for value in values):
        label = LABELS.get(field, field)
        text = (
            "These tags have words ECHO does not allow. Change them and try again."
            if field == "tags"
            else f"This {label} has words ECHO does not allow. Change it and try again."
        )
        raise HTTPException(status_code=422, detail={"code": "CONTENT_NOT_ALLOWED", "message": text, "field": field})


def check_changed(field: str, new: str, old: str) -> None:
    """Check an edited text. One that stays as it was is not checked: clients send whole forms."""
    if new != old:
        check(field, new)


def check_location(new: dict, old: dict | None = None) -> None:
    """Check the parts of a place (city, country, name) that differ from ``old``. The edit
    routes take any JSON, so a part may be a list or an object."""
    old = old if isinstance(old, dict) else {}
    check("location", *(str(value) for key, value in new.items() if value != old.get(key)))
