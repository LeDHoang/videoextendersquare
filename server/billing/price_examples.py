"""Example job prices for the public pricing page.

Every credit-enabled model is priced on one reference clip or photo through the
same quote functions a real job uses, so the page follows the live fal price
sync and never holds a hand-written number. Informational only: a job is still
charged from its own quote.
"""

from __future__ import annotations

from typing import Any

from core import models
from core.pricing import PricingError, quote_image, quote_video

from .parameters import image_parameters, video_parameters

# A 10 s vertical phone clip at 30 fps, and a vertical phone photo.
REFERENCE = {
    "video": {"width": 1080, "height": 1920, "seconds": 10, "fps": 30, "frames": 300},
    "image": {"width": 1080, "height": 1920},
}


def _video(params: dict[str, Any]) -> dict[str, Any]:
    clip = REFERENCE["video"]
    return quote_video(
        width=clip["width"], height=clip["height"], duration=clip["seconds"],
        source_fps=clip["fps"], source_frames=clip["frames"], params=video_parameters(params),
    )


def _image(params: dict[str, Any]) -> dict[str, Any]:
    photo = REFERENCE["image"]
    return quote_image(width=photo["width"], height=photo["height"], params=image_parameters(params))


# task, catalog, quote function, request parameters for one model
_TASKS = (
    ("video_extend", models.VIDEO_OUTPAINT, _video, lambda m: {"target_aspect": "1:1", "outpaint_model": m}),
    ("video_upscale", models.VIDEO_UPSCALE, _video, lambda m: {"upscale_only": True, "upscale_engine": "fal", "upscale_model": m}),
    ("image_extend", models.IMAGE_OUTPAINT, _image, lambda m: {"target_aspect": "1:1", "outpaint_model": m}),
    ("image_upscale", models.IMAGE_UPSCALE, _image, lambda m: {"upscale_only": True, "upscale_engine": "fal", "upscale_model": m}),
)


def price_examples() -> list[dict[str, Any]]:
    examples = []
    for task, catalog, quote, params in _TASKS:
        for entry in catalog:
            if not entry.get("credit_enabled"):
                continue
            try:
                result = quote(params(entry["model"]))
            except PricingError:
                continue
            if not result["stages"]:
                continue
            credits = int(result["credits"])
            examples.append({
                "task": task,
                "model": entry["model"],
                "label": entry["label"],
                "option": str(result["stages"][0]["details"].get("resolution") or ""),
                "credits": credits,
                "usd": f"{credits / 100:.2f}",
            })
    return examples
