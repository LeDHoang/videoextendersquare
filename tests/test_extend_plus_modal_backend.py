"""ModalBackend against a fake ``modal`` module (no network, no Modal account).

The fake mirrors modal 1.7.0: a call that is not done raises the builtin TimeoutError;
OutputExpiredError and FunctionTimeoutError are modal TimeoutErrors (not builtin ones); a cancelled
input comes back as a bare RemoteError; FunctionCallError is a RemoteError.
"""
import sys
import types

import pytest

from server.extend_plus.backends import get_backend
from server.extend_plus.backends.base import BackendError, RemoteState
from server.extend_plus.backends.modal import ModalBackend

URL = "https://gpu-bucket.r2.example/extend-plus/j1/a1/master.mp4?X-Amz-Signature=abc"


def _exceptions():
    exc = types.ModuleType("modal.exception")

    class Error(Exception):
        pass

    class RemoteError(Error):
        pass

    class FunctionCallError(RemoteError):
        def __init__(self, exception_repr, remote_traceback=""):
            super().__init__(f"{exception_repr}\n\nRemote traceback:\n{remote_traceback}")
            self.exception_repr = exception_repr

    class ModalTimeoutError(Error):
        pass

    exc.Error, exc.RemoteError, exc.FunctionCallError = Error, RemoteError, FunctionCallError
    exc.TimeoutError = ModalTimeoutError
    exc.FunctionTimeoutError = type("FunctionTimeoutError", (ModalTimeoutError,), {})
    exc.OutputExpiredError = type("OutputExpiredError", (ModalTimeoutError,), {})
    for name in ("AuthError", "PermissionDeniedError", "NotFoundError", "InvalidError", "ResourceExhaustedError",
                 "ServiceError", "InternalError", "ConnectionError", "ClientClosed", "SerializationError",
                 "RequestSizeError", "ExecutionError", "InternalFailure"):
        setattr(exc, name, type(name, (Error,), {}))
    return exc


class _Modal:
    """State of the fake: errors to raise and the calls made."""

    def __init__(self):
        self.exc = _exceptions()
        self.hydrate_error = self.spawn_error = self.get_error = self.cancel_error = self.scale_error = None
        self.result = None
        self.progress, self.dict_error = {}, None
        self.calls = []

    def module(self):
        fake = self

        class _Call:
            def __init__(self, object_id):
                self.object_id = object_id

            def get(self, timeout=None):
                fake.calls.append(("get", self.object_id, timeout))
                if fake.get_error:
                    raise fake.get_error
                return fake.result

            def cancel(self):
                fake.calls.append(("cancel", self.object_id))
                if fake.cancel_error:
                    raise fake.cancel_error

        class _Method:
            def spawn(self, payload):
                fake.calls.append(("spawn", payload))
                if fake.spawn_error:
                    raise fake.spawn_error
                return _Call("fc-123")

        class _Obj:
            job = _Method()

            def update_autoscaler(self, **kw):
                fake.calls.append(("update_autoscaler", kw))
                if fake.scale_error:
                    raise fake.scale_error

        class _ClsRef:
            def hydrate(self):
                if fake.hydrate_error:
                    raise fake.hydrate_error
                return self

            def __call__(self):
                return _Obj()

        class Cls:
            @staticmethod
            def from_name(app, name):
                fake.calls.append(("from_name", app, name))
                return _ClsRef()

        class FunctionCall:
            @staticmethod
            def from_id(object_id):
                return _Call(object_id)

        class Dict:
            @staticmethod
            def from_name(name):
                fake.calls.append(("dict", name))
                if fake.dict_error:
                    raise fake.dict_error
                return fake.progress

        mod = types.ModuleType("modal")
        mod.Cls, mod.FunctionCall, mod.Dict, mod.exception = Cls, FunctionCall, Dict, self.exc
        return mod


@pytest.fixture
def fake_modal(monkeypatch):
    fake = _Modal()
    monkeypatch.setitem(sys.modules, "modal", fake.module())
    monkeypatch.setitem(sys.modules, "modal.exception", fake.exc)
    return fake


def test_submit_returns_call_id_and_passes_payload(fake_modal, monkeypatch):
    monkeypatch.setenv("SX_MODAL_APP", "app-x")
    monkeypatch.setenv("SX_MODAL_CLASS", "Cls-y")
    payload = {"contract": 1, "job_id": "j1", "source": {"url": URL}}
    assert ModalBackend().submit("j1", payload) == "fc-123"
    assert ("from_name", "app-x", "Cls-y") in fake_modal.calls
    assert ("spawn", payload) in fake_modal.calls


def test_default_app_and_class(monkeypatch):
    monkeypatch.delenv("SX_MODAL_APP", raising=False)
    monkeypatch.delenv("SX_MODAL_CLASS", raising=False)
    be = ModalBackend()
    assert (be.name, be.app, be.cls) == ("modal", "vrop-extend-plus", "Worker")


def test_get_backend_modal_needs_no_package(monkeypatch):
    monkeypatch.setitem(sys.modules, "modal", None)
    assert get_backend("modal").name == "modal"


def test_missing_package_is_refused(monkeypatch):
    monkeypatch.setitem(sys.modules, "modal", None)
    with pytest.raises(BackendError) as e:
        ModalBackend().submit("j1", {})
    assert e.value.refused and not e.value.auth


@pytest.mark.parametrize("name", ["AuthError", "PermissionDeniedError"])
def test_submit_auth_error(fake_modal, name):
    fake_modal.hydrate_error = getattr(fake_modal.exc, name)("token invalid")
    with pytest.raises(BackendError) as e:
        ModalBackend().submit("j1", {})
    assert e.value.auth and e.value.refused


def test_submit_auth_error_at_spawn(fake_modal):
    fake_modal.spawn_error = fake_modal.exc.AuthError("token expired")
    with pytest.raises(BackendError) as e:
        ModalBackend().submit("j1", {})
    assert e.value.auth


def test_submit_not_deployed_is_refused(fake_modal):
    fake_modal.hydrate_error = fake_modal.exc.NotFoundError("App 'vrop-extend-plus' not found")
    with pytest.raises(BackendError) as e:
        ModalBackend().submit("j1", {})
    assert e.value.refused and not e.value.auth
    assert not any(c[0] == "spawn" for c in fake_modal.calls)


def test_submit_lookup_dropped_is_refused(fake_modal):
    fake_modal.hydrate_error = fake_modal.exc.ServiceError("unavailable")
    with pytest.raises(BackendError) as e:
        ModalBackend().submit("j1", {})
    assert e.value.refused


@pytest.mark.parametrize("name", ["InvalidError", "NotFoundError", "RequestSizeError"])
def test_submit_error_answer_is_refused(fake_modal, name):
    fake_modal.spawn_error = getattr(fake_modal.exc, name)("no")
    with pytest.raises(BackendError) as e:
        ModalBackend().submit("j1", {})
    assert e.value.refused and not e.value.auth


@pytest.mark.parametrize("error", [TimeoutError(), ConnectionResetError("reset")])
def test_submit_ambiguous_error_is_not_refused(fake_modal, error):
    fake_modal.spawn_error = error
    with pytest.raises(BackendError) as e:
        ModalBackend().submit("j1", {})
    assert not e.value.refused and not e.value.auth


def test_submit_modal_service_error_is_not_refused(fake_modal):
    fake_modal.spawn_error = fake_modal.exc.ServiceError("deadline exceeded")
    with pytest.raises(BackendError) as e:
        ModalBackend().submit("j1", {})
    assert not e.value.refused


def test_submit_error_text_has_no_url(fake_modal):
    fake_modal.spawn_error = fake_modal.exc.ServiceError(f"stream reset while sending {URL}")
    with pytest.raises(BackendError) as e:
        ModalBackend().submit("j1", {"source": {"url": URL}})
    assert "://" not in str(e.value) and "Signature" not in str(e.value)
    assert e.value.__cause__ is None and e.value.__suppress_context__


def test_status_not_started_is_queued(fake_modal):
    fake_modal.get_error = TimeoutError()  # what modal 1.7 raises for get(timeout=0) before the output
    st = ModalBackend().status("fc-1")  # no progress entry: no container has taken the job yet
    assert st.state == RemoteState.QUEUED and st.output is None
    assert ("get", "fc-1", 0) in fake_modal.calls


def test_status_started_is_running(fake_modal):
    fake_modal.get_error = TimeoutError()
    fake_modal.progress = {"fc-1": {"stage": "starting", "progress": 0.0, "at": 1.0}}
    st = ModalBackend().status("fc-1")
    assert st.state == RemoteState.RUNNING and st.output is None


def test_status_running_carries_the_workers_progress(fake_modal):
    fake_modal.get_error = TimeoutError()
    fake_modal.progress = {"fc-1": {"stage": "render", "progress": 0.437, "at": 1.0}}
    st = ModalBackend().status("fc-1")
    assert (st.state, st.progress, st.stage) == (RemoteState.RUNNING, 0.437, "render")
    assert ("dict", "vrop-extend-plus-progress") in fake_modal.calls


@pytest.mark.parametrize("entry", ["junk", {"stage": 3, "progress": "x"}])
def test_status_running_ignores_missing_or_bad_progress(fake_modal, entry):
    fake_modal.get_error = TimeoutError()
    fake_modal.progress = {"fc-1": entry}
    st = ModalBackend().status("fc-1")
    assert (st.state, st.progress, st.stage) == (RemoteState.RUNNING, None, None)


def test_status_running_when_the_progress_read_fails(fake_modal):
    fake_modal.get_error = TimeoutError()
    fake_modal.dict_error = OSError("dropped")
    st = ModalBackend().status("fc-1")
    assert (st.state, st.progress) == (RemoteState.RUNNING, None)


def test_status_succeeded(fake_modal):
    fake_modal.result = {"ok": True, "files": {"master": {}}, "timings": {"render": 1}}
    st = ModalBackend().status("fc-1")
    assert st.state == RemoteState.SUCCEEDED and st.output == fake_modal.result


def test_status_failed_report(fake_modal):
    fake_modal.result = {"ok": False, "error_code": "OOM", "retryable": True, "detail": "out of memory"}
    st = ModalBackend().status("fc-1")
    assert st.state == RemoteState.FAILED and st.output["error_code"] == "OOM"


def test_status_not_a_dict_fails(fake_modal):
    fake_modal.result = "done"
    assert ModalBackend().status("fc-1").state == RemoteState.FAILED


def test_status_remote_crash_fails_without_url(fake_modal):
    fake_modal.get_error = RuntimeError(f"PUT failed for {URL}")
    st = ModalBackend().status("fc-1")
    assert st.state == RemoteState.FAILED and st.output is None
    assert st.error.startswith("RuntimeError: PUT failed for") and "://" not in st.error


def test_status_function_call_error_uses_repr(fake_modal):
    fake_modal.get_error = fake_modal.exc.FunctionCallError("ValueError('bad')", f"File x, {URL}")
    st = ModalBackend().status("fc-1")
    assert st.state == RemoteState.FAILED and st.error == "FunctionCallError: ValueError('bad')"


def test_status_function_timeout_fails(fake_modal):
    fake_modal.get_error = fake_modal.exc.FunctionTimeoutError("timed out after 1800 s")
    st = ModalBackend().status("fc-1")
    assert st.state == RemoteState.FAILED
    # Modal's own 1800 s limit is the worker's DEADLINE: the same clip would run into it again.
    assert st.output["error_code"] == "DEADLINE" and st.output["retryable"] is False


@pytest.mark.parametrize("name", ["ExecutionError", "InternalFailure"])
def test_status_unreadable_remote_error_fails(fake_modal, name):
    fake_modal.get_error = getattr(fake_modal.exc, name)(f"remote traceback ... {URL}")
    st = ModalBackend().status("fc-1")
    assert st.state == RemoteState.FAILED and "://" not in st.error


def test_status_grpclib_error_raises(fake_modal):
    fake_modal.get_error = type("StreamTerminatedError", (Exception,), {"__module__": "grpclib.exceptions"})()
    with pytest.raises(BackendError):
        ModalBackend().status("fc-1")


def test_status_remote_oserror_fails(fake_modal):
    err = OSError("No space left on device")
    err.__line_cache__ = {}  # set by the SDK on an exception the remote function raised
    fake_modal.get_error = err
    assert ModalBackend().status("fc-1").state == RemoteState.FAILED


def test_status_cancelled(fake_modal):
    fake_modal.get_error = fake_modal.exc.RemoteError("")  # GENERIC_STATUS_TERMINATED
    assert ModalBackend().status("fc-1").state == RemoteState.CANCELLED


@pytest.mark.parametrize("name", ["OutputExpiredError", "NotFoundError"])
def test_status_expired_or_unknown(fake_modal, name):
    fake_modal.get_error = getattr(fake_modal.exc, name)()
    assert ModalBackend().status("fc-1").state == RemoteState.UNKNOWN


def test_status_auth_error(fake_modal):
    fake_modal.get_error = fake_modal.exc.AuthError("token invalid")
    with pytest.raises(BackendError) as e:
        ModalBackend().status("fc-1")
    assert e.value.auth


@pytest.mark.parametrize("error", [ConnectionResetError("reset"), "ServiceError", "ConnectionError",
                                   "ResourceExhaustedError", "InvalidError"])
def test_status_transient_error_raises(fake_modal, error):
    fake_modal.get_error = getattr(fake_modal.exc, error)(URL) if isinstance(error, str) else error
    with pytest.raises(BackendError) as e:
        ModalBackend().status("fc-1")
    assert not e.value.auth and "://" not in str(e.value)


def test_cancel_idempotent(fake_modal):
    be = ModalBackend()
    be.cancel("fc-1")
    fake_modal.cancel_error = fake_modal.exc.NotFoundError("gone")
    be.cancel("fc-1")
    assert [c for c in fake_modal.calls if c[0] == "cancel"] == [("cancel", "fc-1")] * 2


def test_cancel_error_raises_backend_error(fake_modal):
    fake_modal.cancel_error = fake_modal.exc.ServiceError("unavailable")
    with pytest.raises(BackendError):
        ModalBackend().cancel("fc-1")


@pytest.mark.parametrize("n", [0, 1])
def test_set_min_workers(fake_modal, monkeypatch, n):
    monkeypatch.delenv("SX_MODAL_APP", raising=False)
    monkeypatch.delenv("SX_MODAL_CLASS", raising=False)
    ModalBackend().set_min_workers(n)
    assert ("from_name", "vrop-extend-plus", "Worker") in fake_modal.calls
    assert ("update_autoscaler", {"min_containers": n}) in fake_modal.calls


def test_set_min_workers_auth_error(fake_modal):
    fake_modal.scale_error = fake_modal.exc.AuthError("token invalid")
    with pytest.raises(BackendError) as e:
        ModalBackend().set_min_workers(1)
    assert e.value.auth
