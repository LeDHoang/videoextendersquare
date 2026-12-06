"""media_store helpers for the private GPU bucket: presign, head, copy, prefix delete."""
from __future__ import annotations

import pytest

from server import media_store


class ClientError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.response = {"Error": {"Code": code}}


class FakeClient:
    def __init__(self, keys=(), copy_fails=False, head_error=None, pages=1000):
        self.calls, self.copy_fails, self.head_error = [], copy_fails, head_error
        self.keys, self.pages = list(keys), pages
        self.objects = {}
        self.deleted = []

    def generate_presigned_url(self, op, Params, ExpiresIn):
        self.calls.append((op, Params, ExpiresIn))
        return f"https://r2/{Params['Key']}?X-Amz-Signature=s"

    def head_object(self, Bucket, Key):
        if self.head_error:
            raise self.head_error
        return {"ContentLength": 42}

    def upload_file(self, filename, Bucket, Key, ExtraArgs=None):
        self.calls.append(("upload_file", Bucket, Key))

    def copy_object(self, **kwargs):
        self.calls.append(("copy_object", kwargs))
        if self.copy_fails:
            raise ClientError("AccessDenied")

    def download_fileobj(self, Bucket, Key, Fileobj):
        Fileobj.write(b"payload")

    def upload_fileobj(self, Fileobj, Bucket, Key, ExtraArgs=None):
        self.objects[(Bucket, Key)] = (Fileobj.read(), ExtraArgs)

    def list_objects_v2(self, Bucket, Prefix, **kwargs):
        start = int(kwargs.get("ContinuationToken") or 0)
        page = self.keys[start:start + self.pages]
        more = start + self.pages < len(self.keys)
        return {
            "Contents": [{"Key": key} for key in page],
            "IsTruncated": more,
            "NextContinuationToken": str(start + self.pages) if more else None,
        }

    def delete_objects(self, Bucket, Delete):
        self.deleted.append([item["Key"] for item in Delete["Objects"]])
        return {}


@pytest.fixture
def use(monkeypatch):
    monkeypatch.setenv("R2_PUBLIC_BUCKET", "public")

    def put(fake):
        media_store.set_client(fake)
        return fake

    yield put
    media_store.set_client(None)


def test_presign_put_signs_content_type(use):
    fake = use(FakeClient())
    url = media_store.presign_put("gpu", "jobs/1/out.mp4", 900, "video/mp4")
    op, params, ttl = fake.calls[0]
    assert op == "put_object" and url.startswith("https://r2/")
    assert params == {"Bucket": "gpu", "Key": "jobs/1/out.mp4", "ContentType": "video/mp4"}
    assert ttl == 900


def test_presign_get(use):
    fake = use(FakeClient())
    media_store.presign_get("gpu", "k", 60)
    assert fake.calls[0] == ("get_object", {"Bucket": "gpu", "Key": "k"}, 60)


def test_head_returns_size(use):
    use(FakeClient())
    assert media_store.head("gpu", "k") == 42


def test_head_missing_returns_none(use):
    use(FakeClient(head_error=ClientError("404")))
    assert media_store.head("gpu", "k") is None


def test_head_other_error_raises(use):
    use(FakeClient(head_error=ClientError("500")))
    with pytest.raises(media_store.MediaStoreError):
        media_store.head("gpu", "k")


def test_upload_to(use, tmp_path):
    fake = use(FakeClient())
    f = tmp_path / "a.mp4"
    f.write_bytes(b"x")
    media_store.upload_to("gpu", f, "k")
    assert fake.calls[0] == ("upload_file", "gpu", "k")


def test_copy_to_public_server_side(use):
    fake = use(FakeClient())
    media_store.copy_to_public("gpu", "jobs/1/out.mp4", "uploads/out.mp4")
    kwargs = fake.calls[0][1]
    assert kwargs["Bucket"] == "public" and kwargs["Key"] == "uploads/out.mp4"
    assert kwargs["CopySource"] == {"Bucket": "gpu", "Key": "jobs/1/out.mp4"}
    assert kwargs["ContentType"] == "video/mp4"
    assert kwargs["CacheControl"] == media_store.CACHE_CONTROL
    assert kwargs["MetadataDirective"] == "REPLACE"


def test_copy_to_public_falls_back_to_stream(use):
    fake = use(FakeClient(copy_fails=True))
    media_store.copy_to_public("gpu", "jobs/1/out.mp4", "uploads/out.mp4")
    body, extra = fake.objects[("public", "uploads/out.mp4")]
    assert body == b"payload"
    assert extra == {"ContentType": "video/mp4", "CacheControl": media_store.CACHE_CONTROL}


def test_delete_prefix_batches(use):
    fake = use(FakeClient(keys=[f"jobs/1/{i}" for i in range(2500)], pages=1000))
    assert media_store.delete_prefix("gpu", "jobs/1/") == 2500
    assert [len(b) for b in fake.deleted] == [1000, 1000, 500]


def test_delete_prefix_never_raises(use):
    fake = use(FakeClient(keys=["a"]))
    fake.list_objects_v2 = lambda **kw: (_ for _ in ()).throw(RuntimeError("down"))
    assert media_store.delete_prefix("gpu", "jobs/1/") == 0


def test_gpu_bucket(monkeypatch):
    monkeypatch.setenv("SX_GPU_BUCKET", "  gpu  ")
    assert media_store.gpu_bucket() == "gpu"
    monkeypatch.delenv("SX_GPU_BUCKET")
    assert media_store.gpu_bucket() == ""


def test_redact_drops_query():
    assert media_store.redact("https://x/a.mp4?X-Amz-Signature=s") == "https://x/a.mp4"
    assert media_store.redact("https://x/a.mp4") == "https://x/a.mp4"
