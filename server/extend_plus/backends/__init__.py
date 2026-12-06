from __future__ import annotations

import os

from .base import GpuBackend
from .fake import FakeBackend

_BACKENDS = {"fake": FakeBackend}


def get_backend(name: str | None = None) -> GpuBackend:
    name = name or os.environ.get("SX_EXTEND_PLUS_BACKEND") or "fake"
    try:
        cls = _BACKENDS[name]
    except KeyError:
        raise ValueError(f"unknown Extend+ backend: {name!r}") from None
    return cls()
