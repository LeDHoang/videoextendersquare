"""The public pricing page lists every credit model priced on a reference job."""

from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient

from core import models
from core.pricing import quote_image, quote_video
from server.billing.parameters import image_parameters, video_parameters
from server.billing.price_examples import REFERENCE, price_examples
from server.routers import billing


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
    target = next(e for e in models.VIDEO_OUTPAINT if e["model"] == "luma/agent/ray/v3.2/reframe")
    monkeypatch.setitem(target, "credit_enabled", False)
    assert "luma/agent/ray/v3.2/reframe" not in {e["model"] for e in price_examples()}


def test_route_is_public():
    app = FastAPI()
    app.include_router(billing.router)
    with TestClient(app) as anonymous:
        response = anonymous.get("/api/billing/price-examples")
    assert response.status_code == 200
    body = response.json()
    assert body["reference"] == REFERENCE
    assert body["examples"] == price_examples()
