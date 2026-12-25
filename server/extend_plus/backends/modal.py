"""Modal backend: the deployed app's ``Worker.job`` method runs one job (contract v1) and returns its report.

The app and class come from SX_MODAL_APP (default vrop-extend-plus) and SX_MODAL_CLASS (default
Worker). A running job's stage and progress come from the Dict SX_MODAL_PROGRESS_DICT (default
vrop-extend-plus-progress), which the worker writes. Credentials are Modal's own: MODAL_TOKEN_ID / MODAL_TOKEN_SECRET or ~/.modal.toml.
``modal`` is imported only when a method runs, so the app and the tests start without it.
"""
from __future__ import annotations

import os
import re

from .base import BackendError, RemoteState, RemoteStatus

_URL = re.compile(r"\w+://\S+")


def _text(ex: BaseException) -> str:
    """Short one-line "Type: message" with every URL removed (the payload holds presigned URLs)."""
    msg = getattr(ex, "exception_repr", None) or str(ex)  # FunctionCallError: skip the remote traceback
    msg = " ".join(_URL.sub("<url>", f"{type(ex).__name__}: {msg}").split())
    return msg[:300]


def _remote(ex: BaseException) -> bool:
    """True for an exception the remote function raised: the SDK sets __line_cache__ when it
    re-raises one with its remote traceback (modal._traceback.append_modal_tb)."""
    return hasattr(ex, "__line_cache__")


def _modal():
    try:
        import modal
        import modal.exception
    except ImportError:
        raise BackendError("modal: the modal package is not installed", refused=True) from None
    return modal, modal.exception


def _auth(exc) -> tuple:
    return (exc.AuthError, exc.PermissionDeniedError)


class ModalBackend:
    name = "modal"

    def __init__(self):
        self.app = os.environ.get("SX_MODAL_APP") or "vrop-extend-plus"
        self.cls = os.environ.get("SX_MODAL_CLASS") or "Worker"
        self.progress_dict = os.environ.get("SX_MODAL_PROGRESS_DICT") or "vrop-extend-plus-progress"

    def submit(self, job_id: str, payload: dict) -> str:
        modal, exc = _modal()
        try:
            # Look the class up first: an error here comes before any input was sent.
            ref = modal.Cls.from_name(self.app, self.cls)
            ref.hydrate()
            fn = ref().job
        except _auth(exc) as ex:
            raise BackendError(f"modal: {_text(ex)}", auth=True) from None
        except Exception as ex:  # not deployed (NotFoundError), a dropped lookup: no run exists
            raise BackendError(f"modal: {_text(ex)}", refused=True) from None
        try:
            call = fn.spawn(payload)
        except _auth(exc) as ex:
            raise BackendError(f"modal: {_text(ex)}", auth=True) from None
        except (exc.NotFoundError, exc.InvalidError, exc.ResourceExhaustedError,
                exc.SerializationError, exc.RequestSizeError) as ex:
            # An error answer from Modal: the input was not taken.
            raise BackendError(f"modal: {_text(ex)}", refused=True) from None
        except Exception as ex:
            # A timeout or a dropped connection: the input may exist without its id.
            raise BackendError(f"modal: {_text(ex)}") from None
        return call.object_id

    def status(self, remote_id: str) -> RemoteStatus:
        modal, exc = _modal()
        try:
            report = modal.FunctionCall.from_id(remote_id).get(timeout=0)
        except exc.OutputExpiredError:  # no output and nothing unfinished: expired, or an unknown id
            return RemoteStatus(RemoteState.UNKNOWN)
        except exc.FunctionTimeoutError as ex:  # the function's own timeout; a modal TimeoutError
            # The same limit as the worker's deadline_s, so the same verdict: never a second run.
            return RemoteStatus(RemoteState.FAILED, error=_text(ex), output={
                "ok": False, "error_code": "DEADLINE", "retryable": False, "detail": _text(ex)})
        except TimeoutError as ex:
            if _remote(ex):
                return RemoteStatus(RemoteState.FAILED, error=_text(ex))
            # Not done yet. Modal 1.7 raises the builtin TimeoutError here, not modal's own.
            # Modal does not tell queued from running, but the worker writes its progress entry as
            # the job starts on a container (vrop_modal.py): none yet means Modal still waits for
            # a GPU or boots one, so QUEUED, and past the queued deadline the dispatcher cancels
            # it as NO_CAPACITY. An unreadable entry counts as started: never cancel a live run.
            progress = self._progress(modal, remote_id)
            if progress is None:
                return RemoteStatus(RemoteState.QUEUED)
            return RemoteStatus(RemoteState.RUNNING, **progress)
        except _auth(exc) as ex:
            raise BackendError(f"modal: {_text(ex)}", auth=True) from None
        except exc.NotFoundError:
            return RemoteStatus(RemoteState.UNKNOWN)
        except exc.RemoteError as ex:
            if type(ex) is exc.RemoteError:
                # A cancelled input comes back as GENERIC_STATUS_TERMINATED, which the SDK raises
                # as a bare RemoteError. Other container failures with no data land here too.
                return RemoteStatus(RemoteState.CANCELLED, error=_text(ex))
            return RemoteStatus(RemoteState.FAILED, error=_text(ex))  # FunctionCallError
        except (exc.ExecutionError, exc.InternalFailure) as ex:  # an unreadable remote error; a lost input
            return RemoteStatus(RemoteState.FAILED, error=_text(ex))
        except Exception as ex:
            # Any other modal error, an OSError or a grpclib / h2 error answers the poll (a rate
            # limit, a dropped connection), not the job. Never FAILED for those: the dispatcher
            # would start a second paid run while this one may live.
            transport = isinstance(ex, (exc.Error, OSError)) or type(ex).__module__.split(".")[0] in ("grpclib", "h2")
            if transport and not _remote(ex):
                raise BackendError(f"modal: {_text(ex)}") from None
            return RemoteStatus(RemoteState.FAILED, error=_text(ex))  # the remote function raised
        if not isinstance(report, dict):
            return RemoteStatus(RemoteState.FAILED, error=f"modal: result is {type(report).__name__}, not a report")
        return RemoteStatus(RemoteState.SUCCEEDED if report.get("ok") else RemoteState.FAILED, output=report)

    def _progress(self, modal, remote_id: str) -> dict | None:
        """The worker's last stage and progress for this call (vrop_modal.py writes them to a Dict): None when
        there is no entry (the job has not started on a container), {} when the read failed or the entry is
        unreadable. Never raises."""
        try:
            entry = modal.Dict.from_name(self.progress_dict).get(remote_id)
        except Exception:
            return {}
        if entry is None:
            return None
        if not isinstance(entry, dict):
            return {}
        out = {}
        if isinstance(entry.get("progress"), (int, float)):
            out["progress"] = max(0.0, min(1.0, float(entry["progress"])))
        if isinstance(entry.get("stage"), str):
            out["stage"] = entry["stage"][:32]
        return out

    def cancel(self, remote_id: str) -> None:
        modal, exc = _modal()
        try:
            modal.FunctionCall.from_id(remote_id).cancel()
        except exc.NotFoundError:
            pass
        except _auth(exc) as ex:
            raise BackendError(f"modal: {_text(ex)}", auth=True) from None
        except Exception as ex:
            raise BackendError(f"modal: {_text(ex)}") from None

    def set_min_workers(self, n: int) -> None:
        """Warm containers of the deployed class; 0 scales them away. A redeploy resets it."""
        modal, exc = _modal()
        try:
            modal.Cls.from_name(self.app, self.cls)().update_autoscaler(min_containers=n)
        except _auth(exc) as ex:
            raise BackendError(f"modal: {_text(ex)}", auth=True) from None
        except Exception as ex:
            raise BackendError(f"modal: {_text(ex)}") from None
