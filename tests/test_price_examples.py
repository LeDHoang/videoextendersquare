"""The public pricing page lists every credit model priced on a reference job."""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from core import models
from core.pricing import quote_extend_plus, quote_image, quote_video
from server.billing.parameters import extend_plus_parameters, image_parameters, video_parameters
from server.billing.price_examples import REFERENCE, price_examples
from server.routers import billing
from server.social.database import Base, get_db
from server.social.models import AppSetting


def _credit_models(catalog):
    return {entry["model"] for entry in catalog if entry.get("credit_enabled")}


def test_every_credit_model_has_one_example():
    examples = price_examples()
    by_task = {}
    for example in examples:
        by_task.setdefault(example["task"], set()).add(example["model"])
    assert by_task["video_extend"] == _credit_models(models.VIDEO_OUTPAINT)
    assert by_task["video_upscale"] == _credit_models(models.VIDEO_UPSCALE)
    assert by_task["image_extend"] == _credit_models(models.IMAGE_OUTPAINT)
    assert by_task["image_upscale"] == _credit_models(models.IMAGE_UPSCALE)
    for example in examples:
        assert example["credits"] > 0
        assert example["usd"] == f"{example['credits'] / 100:.2f}"
        assert example["label"]


def test_example_credits_match_the_quote_a_job_would_get():
    ltx = next(e for e in price_examples() if e["model"] == "fal-ai/ltx-2.3-quality/outpaint")
    clip = REFERENCE["video"]
    quote = quote_video(
        width=clip["width"], height=clip["height"], duration=clip["seconds"],
        source_fps=clip["fps"], source_frames=clip["frames"],
        params=video_parameters({"target_aspect": "1:1", "outpaint_model": ltx["model"]}),
    )
    assert ltx["credits"] == quote["credits"]
    assert ltx["option"] == "720p"

    clarity = next(e for e in price_examples() if e["model"] == "fal-ai/clarity-upscaler")
    photo = REFERENCE["image"]
    quote = quote_image(
        width=photo["width"], height=photo["height"],
        params=image_parameters({"upscale_only": True, "upscale_engine": "fal", "upscale_model": clarity["model"]}),
    )
    assert clarity["credits"] == quote["credits"]


def test_a_model_with_credits_turned_off_is_left_out(monkeypatch):
    target = next(e for e in models.VIDEO_OUTPAINT if e["model"] == "minimax/h3-max/reframe-video")
    monkeypatch.setitem(target, "credit_enabled", False)
    assert "minimax/h3-max/reframe-video" not in {e["model"] for e in price_examples()}


@pytest.fixture
def client():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine)
    app = FastAPI()
    app.include_router(billing.router)

    def db():
        with factory() as session:
            yield session

    app.dependency_overrides[get_db] = db
    with TestClient(app) as anonymous:
        anonymous.factory = factory
        yield anonymous


def _open_extend_plus(client, monkeypatch, access="all"):
    monkeypatch.setenv("SX_EXTEND_PLUS_ENABLED", "1")
    with client.factory() as session:
        session.add(AppSetting(key="extend_plus_access", value=access))
        session.commit()


def test_route_is_public(client):
    response = client.get("/api/billing/price-examples")
    assert response.status_code == 200
    body = response.json()
    assert body["reference"] == REFERENCE
    assert body["examples"] == price_examples()


def test_extend_plus_is_listed_at_its_quote_once_open_to_everyone(client, monkeypatch):
    _open_extend_plus(client, monkeypatch)
    examples = client.get("/api/billing/price-examples").json()["examples"]
    extend_plus = [e for e in examples if e["task"] == "video_extend_plus"]
    quote = quote_extend_plus(duration=REFERENCE["video"]["seconds"], params=extend_plus_parameters({}))
    assert extend_plus == [{
        "task": "video_extend_plus", "model": models.VIDEO_EXTEND_PLUS[0]["model"],
        "label": models.VIDEO_EXTEND_PLUS[0]["label"], "option": "",
        "credits": quote["credits"], "usd": f"{quote['credits'] / 100:.2f}",
    }]
    assert extend_plus[0]["credits"] == 64  # the 10 s reference clip


@pytest.mark.parametrize(("enabled", "access"), [("0", "all"), ("1", "admin"), ("1", "allowlist")])
def test_extend_plus_is_left_out_while_not_open_to_everyone(client, monkeypatch, enabled, access):
    _open_extend_plus(client, monkeypatch, access)
    monkeypatch.setenv("SX_EXTEND_PLUS_ENABLED", enabled)
    examples = client.get("/api/billing/price-examples").json()["examples"]
    assert not [e for e in examples if e["task"] == "video_extend_plus"]
