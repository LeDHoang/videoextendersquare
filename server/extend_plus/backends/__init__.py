from __future__ import annotations

import os

from .base import GpuBackend
from .fake import FakeBackend
from .modal import ModalBackend

_BACKENDS = {"fake": FakeBackend, "modal": ModalBackend}
_instances: dict[str, GpuBackend] = {}


def get_backend(name: str | None = None) -> GpuBackend:
    name = name or os.environ.get("SX_EXTEND_PLUS_BACKEND") or "fake"
    try:
        cls = _BACKENDS[name]
    except KeyError:
        raise ValueError(f"unknown Extend+ backend: {name!r}") from None
    if name not in _instances:
        _instances[name] = cls()
    return _instances[name]
