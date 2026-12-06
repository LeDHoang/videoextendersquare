from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Protocol


class RemoteState(str, Enum):
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    SUCCEEDED = "SUCCEEDED"
    FAILED = "FAILED"
    CANCELLED = "CANCELLED"
    UNKNOWN = "UNKNOWN"


@dataclass
class RemoteStatus:
    state: RemoteState
    output: dict | None = None  # the worker's JSON report when SUCCEEDED / FAILED
    error: str | None = None  # provider-level error text
    progress: float | None = None


class BackendError(Exception):
    """Provider call failed. auth=True for 401/403, so the dispatcher pauses."""

    def __init__(self, message: str = "", auth: bool = False):
        super().__init__(message)
        self.auth = auth


class GpuBackend(Protocol):
    name: str

    def submit(self, job_id: str, payload: dict) -> str: ...  # returns remote_id

    def status(self, remote_id: str) -> RemoteStatus: ...

    def cancel(self, remote_id: str) -> None: ...  # best effort, idempotent

    def set_min_workers(self, n: int) -> None: ...  # warm workers
