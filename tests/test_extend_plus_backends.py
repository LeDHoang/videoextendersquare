import json
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from server.extend_plus.backends import get_backend
from server.extend_plus.backends.base import BackendError, RemoteState
from server.extend_plus.backends.fake import FakeBackend


class _Recorder(BaseHTTPRequestHandler):
    puts: list = []

    def do_PUT(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        type(self).puts.append((self.path, self.headers["Content-Type"], body))
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *args):
        pass


@pytest.fixture
def put_server():
    _Recorder.puts = []
    srv = HTTPServer(("127.0.0.1", 0), _Recorder)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_port}", _Recorder.puts
    srv.shutdown()


@pytest.fixture(autouse=True)
def _clean_script():
    FakeBackend.script = {}
    yield
    FakeBackend.script = {}


def _payload(base, job_id="j1"):
    return {
        "contract": 1,
        "job_id": job_id,
        "preset": "speed_4k",
        "source": {"url": f"{base}/src", "trim_start": 0.0, "trim_duration": 1.0},
        "outputs": {
            "master": {"put_url": f"{base}/master", "content_type": "video/mp4"},
            "preview": {"put_url": f"{base}/preview", "content_type": "video/mp4"},
            "poster": {"put_url": f"{base}/poster", "content_type": "image/jpeg"},
        },
        "deadline_s": 1800,
    }


def _run_to_end(be, rid, limit=6):
    for _ in range(limit):
        st = be.status(rid)
        if st.state not in (RemoteState.QUEUED, RemoteState.RUNNING):
            return st
    return st


def _probe(data, tmp_path):
    f = tmp_path / "probe.mp4"
    f.write_bytes(data)
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0",
         "-show_entries", "stream=codec_name,codec_tag_string,width,height,nb_read_frames",
         "-of", "json", str(f)],
        capture_output=True, text=True, check=True,
    ).stdout
    return json.loads(out)["streams"][0]


def test_fake_happy_path_puts_three_files(put_server, tmp_path):
    base, puts = put_server
    be = FakeBackend()
    rid = be.submit("j1", _payload(base))
    assert rid.startswith("fake-")
    assert be.status(rid).state == RemoteState.RUNNING
    st = be.status(rid)
    assert st.state == RemoteState.SUCCEEDED
    assert st.output["ok"] is True
    assert [p[0] for p in puts] == ["/preview", "/poster", "/master"]
    by = {p[0]: p for p in puts}
    assert by["/master"][1] == "video/mp4"
    assert by["/preview"][1] == "video/mp4"
    assert by["/poster"][1] == "image/jpeg"
    files = st.output["files"]
    assert set(files) == {"master", "preview", "poster"}
    assert files["master"]["frames"] == 17
    assert files["master"]["bytes"] == len(by["/master"][2])
    m = _probe(by["/master"][2], tmp_path)
    assert (m["codec_name"], m["codec_tag_string"], m["width"], m["height"]) == (
        "hevc", "hvc1", 3840, 3840)
    assert m["nb_read_frames"] == "17"
    p = _probe(by["/preview"][2], tmp_path)
    assert (p["codec_name"], p["width"], p["height"]) == ("h264", 2048, 2048)
    assert by["/poster"][2][:2] == b"\xff\xd8"


def test_fake_script_fatal(put_server):
    base, puts = put_server
    FakeBackend.script = {"j1": "fatal"}
    be = FakeBackend()
    st = _run_to_end(be, be.submit("j1", _payload(base)))
    assert st.state == RemoteState.FAILED
    assert st.output["ok"] is False
    assert st.output["error_code"] == "SOURCE_UNREADABLE"
    assert st.output["retryable"] is False
    assert puts == []


def test_fake_script_retryable(put_server):
    base, _ = put_server
    FakeBackend.script = {"j1": "retryable"}
    be = FakeBackend()
    st = _run_to_end(be, be.submit("j1", _payload(base)))
    assert st.state == RemoteState.FAILED
    assert st.output["error_code"] == "OOM" and st.output["retryable"] is True


def test_fake_script_provider_failed(put_server):
    base, _ = put_server
    FakeBackend.script = {"j1": "provider_failed"}
    be = FakeBackend()
    st = _run_to_end(be, be.submit("j1", _payload(base)))
    assert st.state == RemoteState.FAILED and st.output is None and st.error


def test_fake_script_stuck_and_hang(put_server):
    base, _ = put_server
    be = FakeBackend()
    FakeBackend.script = {"a": "stuck_queued", "b": "hang"}
    ra = be.submit("a", _payload(base, "a"))
    rb = be.submit("b", _payload(base, "b"))
    for _ in range(5):
        assert be.status(ra).state == RemoteState.QUEUED
        sb = be.status(rb).state
    assert sb == RemoteState.RUNNING


def test_fake_script_no_upload(put_server):
    base, puts = put_server
    FakeBackend.script = {"j1": "no_upload"}
    be = FakeBackend()
    st = _run_to_end(be, be.submit("j1", _payload(base)))
    assert st.state == RemoteState.SUCCEEDED and st.output["ok"] is True
    assert puts == []


def test_fake_script_bad_codec(put_server, tmp_path):
    base, puts = put_server
    FakeBackend.script = {"j1": "bad_codec"}
    be = FakeBackend()
    st = _run_to_end(be, be.submit("j1", _payload(base)))
    assert st.state == RemoteState.SUCCEEDED
    master = {p[0]: p for p in puts}["/master"][2]
    assert _probe(master, tmp_path)["codec_name"] == "h264"


def test_fake_cancel_and_min_workers(put_server):
    base, _ = put_server
    be = FakeBackend()
    rid = be.submit("j1", _payload(base))
    be.cancel(rid)
    be.cancel(rid)
    assert be.status(rid).state == RemoteState.CANCELLED
    be.set_min_workers(2)
    assert be.min_workers == 2


def test_fake_unknown_remote_id():
    assert FakeBackend().status("fake-nope").state == RemoteState.UNKNOWN


def test_fake_auth_raises_backend_error_auth(put_server):
    base, _ = put_server
    FakeBackend.script = {"j1": "auth"}
    with pytest.raises(BackendError) as e:
        FakeBackend().submit("j1", _payload(base))
    assert e.value.auth is True


def test_get_backend_default_and_env(monkeypatch):
    monkeypatch.delenv("SX_EXTEND_PLUS_BACKEND", raising=False)
    assert get_backend().name == "fake"
    monkeypatch.setenv("SX_EXTEND_PLUS_BACKEND", "fake")
    assert get_backend().name == "fake"


def test_get_backend_unknown_raises():
    with pytest.raises(ValueError):
        get_backend("nope")


def test_get_backend_returns_same_instance(put_server):
    base, _ = put_server
    rid = get_backend().submit("j1", _payload(base))
    assert get_backend() is get_backend("fake")
    assert get_backend().status(rid).state != RemoteState.UNKNOWN


def test_fake_failed_put_reports_upload_failed():
    FakeBackend.script = {}
    be = FakeBackend()
    base = "http://127.0.0.1:9"  # closed port
    st = _run_to_end(be, be.submit("j1", _payload(base)))
    assert st.state == RemoteState.FAILED
    assert st.output["ok"] is False
    assert st.output["error_code"] == "UPLOAD_FAILED" and st.output["retryable"] is True
    assert base not in st.output["detail"]


def test_fake_cancel_keeps_terminal_state(put_server):
    base, _ = put_server
    be = FakeBackend()
    rid = be.submit("j1", _payload(base))
    assert _run_to_end(be, rid).state == RemoteState.SUCCEEDED
    be.cancel(rid)
    assert be.status(rid).state == RemoteState.SUCCEEDED


def test_fake_status_output_is_a_copy(put_server):
    base, _ = put_server
    be = FakeBackend()
    rid = be.submit("j1", _payload(base))
    st = _run_to_end(be, rid)
    st.output["ok"] = False
    assert be.status(rid).output["ok"] is True


def test_frames_formula():
    from server.extend_plus.backends.fake import _frames_for
    assert [_frames_for(d) for d in (1.0, 10, 15, 20)] == [17, 233, 353, 361]


def test_fake_master_encodes_one_frame_at_3840(put_server, tmp_path, monkeypatch):
    """The dispatcher runs the fake under mem_limit 512m. x265 at 3840x3840 needs about
    240 MiB for one frame and grows with each frame it holds, so the master is one encoded
    frame repeated by stream copy."""
    import server.extend_plus.backends.fake as fake

    monkeypatch.setattr(fake, "_CACHE_DIR", tmp_path / "fixtures")
    calls = []
    real_run = subprocess.run

    def recording_run(cmd, *args, **kwargs):
        calls.append(cmd)
        return real_run(cmd, *args, **kwargs)

    monkeypatch.setattr(fake.subprocess, "run", recording_run)
    base, puts = put_server
    be = FakeBackend()
    rid = be.submit("j1", _payload(base))
    assert _run_to_end(be, rid).state == RemoteState.SUCCEEDED
    hevc = [c for c in calls if "libx265" in c]
    assert hevc and all(c[c.index("-frames:v") + 1] == "1" for c in hevc)
    # With B-frames on, ffmpeg's mp4 muxer fails now and then on a one-frame x265 stream.
    assert all("bframes=0" in c[c.index("-x265-params") + 1] for c in hevc)
    m = _probe(dict((p[0], p[2]) for p in puts)["/master"], tmp_path)
    assert (m["codec_name"], m["codec_tag_string"], m["width"], m["height"], m["nb_read_frames"]) == (
        "hevc", "hvc1", 3840, 3840, "17")


class _Source(_Recorder):
    """Also serves the job's source at /src, as the GPU bucket does for the presigned GET."""
    source: bytes = b""

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", str(len(self.source)))
        self.end_headers()
        self.wfile.write(self.source)


def _clip(tmp_path, seconds, audio):
    path = tmp_path / f"src_{seconds}_{audio}.mp4"
    cmd = ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc=size=320x180:rate=30:duration={seconds}"]
    if audio:
        cmd += ["-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}", "-c:a", "aac"]
    subprocess.run(cmd + ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", str(path)],
                   check=True, capture_output=True)
    return path.read_bytes()


def _streams(data, tmp_path):
    f = tmp_path / "streams.mp4"
    f.write_bytes(data)
    out = subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-show_entries",
                          "stream=codec_type,codec_tag_string,nb_read_frames", "-of", "json", str(f)],
                         capture_output=True, text=True, check=True).stdout
    return {s["codec_type"]: s for s in json.loads(out)["streams"]}


@pytest.mark.parametrize("audio", [True, False])
def test_fake_follows_the_source_audio_and_length(tmp_path, audio):
    """Like the worker: the source's audio is muxed in, and a trim past the source's end renders what is there."""
    _Source.puts, _Source.source = [], _clip(tmp_path, 1.5, audio)
    srv = HTTPServer(("127.0.0.1", 0), _Source)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        payload = _payload(f"http://127.0.0.1:{srv.server_port}")
        payload["source"]["trim_duration"] = 15.0
        be = FakeBackend()
        st = _run_to_end(be, be.submit("j1", payload))
    finally:
        srv.shutdown()
    assert st.state == RemoteState.SUCCEEDED
    assert st.output["files"]["master"]["frames"] == 33  # 1.5 s at 24 fps, not frames_for(15) = 353
    by = {p[0]: p[2] for p in _Source.puts}
    for name in ("/master", "/preview"):
        streams = _streams(by[name], tmp_path)
        assert streams["video"]["nb_read_frames"] == "33"
        assert ("audio" in streams) is audio
    assert _streams(by["/master"], tmp_path)["video"]["codec_tag_string"] == "hvc1"
