"Authoritative ECHO Credit pricing for supported Fal-backed stages."

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass, replace
from decimal import Decimal, ROUND_CEILING, ROUND_HALF_UP
from typing import Any

from core import models
from pipeline.stereo_detect import eye_size
from pipeline.utils import aspect_canvas, aspect_matches, needs_extend

CREDIT_USD = Decimal("0.01")
PRICE_MULTIPLIER = Decimal("1.35")
MICRO_USD = Decimal("1000000")
QUOTE_TTL_SECONDS = 600
IMAGE_OUTPAINT_MAX_SIDE = 1400


class PricingError(ValueError):
    pass


@dataclass(frozen=True)
class StageCost:
    stage: str
    label: str
    model: str
    provider_cost_usd: Decimal
    credits: int
    pricing_version: str
    pricing_verified_at: str
    pricing_source: str
    rounding_rule: str
    constraints: dict[str, Any]
    details: dict[str, Any]
    # Who runs the stage: "fal", or "gpu" for Extend+ on our rented GPU.
    provider: str = "fal"

    def as_dict(self) -> dict[str, Any]:
        return {
            "stage": self.stage,
            "label": self.label,
            "model": self.model,
            "provider_cost_usd": format(self.provider_cost_usd.quantize(Decimal("0.000001")), "f"),
            "provider_cost_microusd": int(
                (self.provider_cost_usd * MICRO_USD).to_integral_value(rounding=ROUND_CEILING)
            ),
            "credits": self.credits,
            "pricing_version": self.pricing_version,
            "pricing_verified_at": self.pricing_verified_at,
            "pricing_source": self.pricing_source,
            "rounding_rule": self.rounding_rule,
            "constraints": self.constraints,
            "details": self.details,
            "provider": self.provider,
        }


def credits_for_cost(cost: Decimal) -> int:
    if cost <= 0:
        return 0
    return int((cost * PRICE_MULTIPLIER * 100).to_integral_value(rounding=ROUND_CEILING))


def _decimal(value: Any) -> Decimal:
    return Decimal(str(value))


def _ceil_seconds(duration: float) -> Decimal:
    return _decimal(max(0.0, duration)).to_integral_value(rounding=ROUND_CEILING)


# Per-second reframe models other than Ray 3.2, and the param holding each one's resolution.
REFRAME_RESOLUTION_PARAMS = {
    "minimax/h3-max/reframe-video": "minimax_resolution",
    "lightricks/ltx-2.5/reframe": "ltx25_resolution",
}


def _catalog_entry(model_id: str, catalog: list[dict]) -> dict | None:
    normalized = models.normalize_model_id(model_id).casefold()
    return next((entry for entry in catalog if entry["model"].casefold() == normalized), None)


def _effective_duration(duration: float, params: dict[str, Any]) -> Decimal:
    source = max(0.0, float(duration or 0.0))
    if not bool(params.get("trim_enabled", False)):
        return _decimal(source)
    start = max(0.0, float(params.get("trim_start", 0.0) or 0.0))
    requested = min(15.0, max(1.0, float(params.get("trim_duration", 15.0) or 15.0)))
    available = max(0.0, source - start)
    return _decimal(min(requested, available))


def check_outpaint_source_seconds(entry: dict | None, seconds: float) -> None:
    """Refuse a source longer than the outpaint model accepts (Ray 3.2: 10 s)."""
    limit = (entry or {}).get("max_source_seconds")
    if limit is not None and seconds > float(limit):
        raise PricingError(
            f"{entry.get('label', 'This model')} accepts a source of {limit} s or less "
            f"(selected segment is {seconds:.2f} s); trim the video to {limit} s or less."
        )


def validate_outpaint_source(duration: float, params: dict[str, Any]) -> None:
    """Server-side source-length gate for a video job, BYOK or credits."""
    if bool(params.get("upscale_only", False)):
        return
    outpaint_model = models.normalize_model_id(
        str(params.get("outpaint_model") or models.DEFAULT_VIDEO_MODELS["outpaint_vid"])
    )
    entry = _catalog_entry(outpaint_model, models.VIDEO_OUTPAINT)
    check_outpaint_source_seconds(entry, float(_effective_duration(duration, params)))
    check_outpaint_aspect(entry, target_aspect(params))


def target_aspect(params: dict[str, Any]) -> str:
    """The shape an extend job fills; a legacy caller that names none gets 1:1."""
    return str(params.get("target_aspect") or "1:1")


def check_outpaint_aspect(entry: dict | None, target: str) -> None:
    """Refuse a shape the outpaint model's aspect_ratio enum does not offer."""
    allowed = (entry or {}).get("aspect_ratios")
    if allowed is not None and target not in allowed:
        raise PricingError(f"{entry.get('label', 'This model')} cannot output {target}; pick another model or shape.")


def _ratio_shape(target: str) -> tuple[int, int]:
    width, height = target.split(":")
    return int(width), int(height)


def _frames(duration: Decimal, fps: int, *, minimum: int, maximum: int) -> int:
    count = int((duration * fps).to_integral_value(rounding=ROUND_HALF_UP)) + 1
    if count < minimum:
        count = minimum
    if count > maximum:
        raise PricingError(
            f"Selected model supports at most {(maximum - 1) / fps:.2f}s at {fps}fps; trim the source."
        )
    return count


def _stage(stage: str, entry: dict, cost: Decimal, **details: Any) -> StageCost:
    if not entry.get("credit_enabled"):
        raise PricingError(f"{entry.get('label', entry.get('model', 'Model'))} requires a personal Fal key.")
    return StageCost(
        stage=stage,
        label=entry["label"],
        model=entry["model"],
        provider_cost_usd=cost,
        credits=credits_for_cost(cost),
        pricing_version=str(entry.get("pricing_version") or models.PRICING_VERSION),
        pricing_verified_at=str(entry.get("pricing_verified_at") or models.PRICING_VERIFIED_AT),
        pricing_source=str(entry.get("pricing_source") or ""),
        rounding_rule=str(entry.get("rounding_rule") or "final credit charge rounds up"),
        constraints=dict(entry.get("constraints") or {}),
        details=details,
    )


def stereo_layout(params: dict[str, Any]) -> str:
    """The 3D layout a job is made in: "sbs", "tb", or "mono" for a flat file."""
    layout = str(params.get("stereo_layout") or "mono")
    return layout if layout in ("sbs", "tb") else "mono"


def _both_eyes(stage: StageCost) -> StageCost:
    """A 3D Cloud AI upscale runs one call per eye: twice one eye's price."""
    return replace(
        stage,
        provider_cost_usd=stage.provider_cost_usd * 2,
        credits=stage.credits * 2,
        details={**stage.details, "eyes": 2},
    )


def quote_video(
    *, width: int, height: int, duration: float, params: dict[str, Any],
    source_fps: float | None = None, source_frames: int | None = None,
    estimate: bool = False,
) -> dict[str, Any]:
    """Price a video job. ``estimate=True`` (informational, never charged)
    also prices chains whose provider output is not deterministic, using an
    approximation that is flagged ``approximate`` in the stage details."""
    effective = _effective_duration(duration, params)
    if effective <= 0:
        raise PricingError("The selected video segment has no billable duration.")

    stages: list[StageCost] = []
    upscale_only = bool(params.get("upscale_only", False))
    is_square = int(width) == int(height)
    target = target_aspect(params)
    extend = not upscale_only and needs_extend(int(width), int(height), target)
    outpaint_model = models.normalize_model_id(
        str(params.get("outpaint_model") or models.DEFAULT_VIDEO_MODELS["outpaint_vid"])
    )
    outpaint_entry = _catalog_entry(outpaint_model, models.VIDEO_OUTPAINT)
    outpaint_frames = None
    outpaint_fps = None
    seedvr_approximate = False

    if extend:
        if not outpaint_entry:
            raise PricingError("Custom video outpainting models require a personal Fal key.")
        check_outpaint_aspect(outpaint_entry, target)
        model_lower = outpaint_model.casefold()
        if "ltx-2.3-quality" in model_lower:
            resolution = str(params.get("ltx_resolution") or outpaint_entry.get("default_resolution", "720p"))
            if resolution not in outpaint_entry["resolutions"]:
                raise PricingError(f"Unsupported LTX resolution: {resolution}")
            side = int(outpaint_entry["resolutions"][resolution])
            outpaint_fps = 24
            low, high = models.frame_limits(outpaint_model, (9, 481))
            outpaint_frames = _frames(effective, outpaint_fps, minimum=low, maximum=high)
            canvas_w, canvas_h = models.ltx_canvas(resolution, target, side)
            generated_mp = math.ceil((canvas_w * canvas_h * outpaint_frames) / 1_000_000)
            cost = _decimal(outpaint_entry["unit_price_usd"]) * generated_mp
            stages.append(
                _stage(
                    "outpaint",
                    outpaint_entry,
                    cost,
                    duration_seconds=float(effective),
                    frames=outpaint_frames,
                    fps=outpaint_fps,
                    output_width=canvas_w,
                    output_height=canvas_h,
                    billed_megapixels=generated_mp,
                    resolution=resolution,
                )
            )
        elif model_lower in REFRAME_RESOLUTION_PARAMS:
            # Exact ids first: both contain "reframe" and would hit the Luma branch.
            check_outpaint_source_seconds(outpaint_entry, float(effective))
            credit_limit = outpaint_entry.get("credit_max_seconds")
            # Past the credit limit fal's billed window overlap is unknown, so a
            # BYOK estimate is flagged approximate and a credit quote is refused.
            over_limit = credit_limit is not None and float(effective) > float(credit_limit)
            if over_limit and not estimate:
                raise PricingError(
                    f"{outpaint_entry['label']} credit quotes cover a segment of {credit_limit} s or less "
                    f"(selected segment is {float(effective):.2f} s); trim it or use a personal Fal key."
                )
            resolution = str(params.get(REFRAME_RESOLUTION_PARAMS[model_lower]) or outpaint_entry["default_resolution"])
            rates = outpaint_entry.get("resolution_rates", {})
            if resolution not in rates:
                raise PricingError(f"Unsupported {outpaint_entry['label']} resolution: {resolution}")
            billed_seconds = _ceil_seconds(float(effective))
            cost = _decimal(rates[resolution]) * billed_seconds
            stages.append(
                _stage(
                    "outpaint",
                    outpaint_entry,
                    cost,
                    duration_seconds=float(effective),
                    billed_seconds=int(billed_seconds),
                    resolution=resolution,
                    aspect_ratio=target,
                    **({"approximate": True} if over_limit else {}),
                )
            )
        elif "luma" in model_lower or "reframe" in model_lower:
            check_outpaint_source_seconds(outpaint_entry, float(effective))
            resolution = str(params.get("luma_resolution") or outpaint_entry.get("default_resolution", "720p"))
            rates = outpaint_entry.get("resolution_rates", {})
            if resolution not in rates:
                raise PricingError(f"Unsupported Luma resolution: {resolution}")
            billed_seconds = _ceil_seconds(float(effective))
            cost = _decimal(rates[resolution]) * billed_seconds
            stages.append(
                _stage(
                    "outpaint",
                    outpaint_entry,
                    cost,
                    duration_seconds=float(effective),
                    billed_seconds=int(billed_seconds),
                    resolution=resolution,
                    aspect_ratio=target,
                )
            )
        else:
            raise PricingError("This video outpainting model requires a personal Fal key.")

    if str(params.get("upscale_engine") or "none").casefold() == "fal":
        upscale_model = models.normalize_model_id(
            str(params.get("upscale_model") or models.DEFAULT_VIDEO_MODELS["upscale_vid"])
        )
        entry = _catalog_entry(upscale_model, models.VIDEO_UPSCALE)
        if not entry:
            raise PricingError("This video upscaling model requires a personal Fal key.")
        model_lower = upscale_model.casefold()
        if "bytedance" in model_lower:
            resolution = str(params.get("bytedance_target_res") or "4k")
            fps_label = str(params.get("bytedance_target_fps") or "30fps")
            tier = str(params.get("bytedance_tier") or "fast")
            try:
                rate = (
                    _decimal(entry["base_rates_usd"][resolution])
                    * _decimal(entry["fps_multiplier"][fps_label])
                    * _decimal(entry["tier_multiplier"][tier])
                )
            except KeyError as exc:
                raise PricingError(f"Unsupported Bytedance pricing option: {exc.args[0]}") from exc
            billed_seconds = _ceil_seconds(float(effective))
            stages.append(
                _stage(
                    "upscale",
                    entry,
                    rate * billed_seconds,
                    duration_seconds=float(effective),
                    billed_seconds=int(billed_seconds),
                    resolution=resolution,
                    fps=fps_label,
                    tier=tier,
                )
            )
        elif "seedvr" in model_lower:
            resolution = str(params.get("seedvr_target") or "1080p")
            if resolution not in entry["resolutions"]:
                raise PricingError(f"Unsupported SeedVR resolution: {resolution}")
            side = int(entry["resolutions"][resolution])
            if outpaint_frames is not None:
                fps = int(outpaint_fps or 24)
                frame_count = outpaint_frames
            else:
                if not (source_fps and source_frames):
                    raise PricingError("SeedVR credit quotes require source frame metadata.")
                chained = extend
                if chained and not estimate:
                    raise PricingError("Reframe-to-SeedVR chaining is BYOK-only because output frame count is not deterministic.")
                fps = float(source_fps)
                frame_count = (
                    max(1, int((effective * _decimal(source_fps)).to_integral_value(rounding=ROUND_CEILING)))
                    if bool(params.get("trim_enabled", False)) or chained
                    else int(source_frames)
                )
                if chained:
                    # Estimate only: assume the reframe model returns the source frame rate.
                    seedvr_approximate = True
            # After an extend the upscaler gets the target canvas, else the source
            # shape: one eye of a 3D frame.
            shape = _ratio_shape(target) if extend else eye_size(stereo_layout(params), int(width), int(height))
            out_w, out_h = models.short_side_dims(side, *shape)
            generated_mp = _decimal(out_w * out_h * frame_count) / MICRO_USD
            cost = _decimal(entry["unit_price_usd"]) * generated_mp
            stages.append(
                _stage(
                    "upscale",
                    entry,
                    cost,
                    duration_seconds=float(effective),
                    frames=frame_count,
                    fps=fps,
                    output_width=out_w,
                    output_height=out_h,
                    generated_megapixels=float(generated_mp),
                    resolution=resolution,
                    **({"approximate": True} if seedvr_approximate else {}),
                )
            )
        else:
            raise PricingError("This video upscaling model requires a personal Fal key.")
        if stereo_layout(params) != "mono":
            stages[-1] = _both_eyes(stages[-1])

    return _quote_payload(
        "video", stages, effective_duration=float(effective), square_input=is_square,
        target_aspect=target, extend=extend, source_fps=source_fps, source_frames=source_frames,
    )


def extend_plus_frames(trim_duration: float) -> int:
    """Frames an Extend+ worker renders for a trim, at 24 fps: 8k+1, at most 361 (15 s)."""
    return min(361, 8 * ((math.floor(trim_duration * 24) - 1) // 8) + 1)


def quote_extend_plus(*, duration: float, params: dict[str, Any]) -> dict[str, Any]:
    """Price an Extend+ job, a clip of 1-15 s on our rented GPU: the start-up price (the same for
    any clip) plus the price per started second."""
    entry = models.VIDEO_EXTEND_PLUS[0]
    effective = _effective_duration(duration, params)
    if effective < 1:
        raise PricingError(f"{entry['label']} needs a segment of 1 s or more.")
    check_outpaint_source_seconds(entry, float(effective))
    # The seconds the worker renders (it snaps the trim down to its frame grid), per started second.
    seconds = _ceil_seconds((extend_plus_frames(float(effective)) - 1) / 24)
    cost = _decimal(entry["startup_usd"]) + seconds * _decimal(entry["per_second_usd"])
    stage = _stage("extend_plus", entry, cost, duration_seconds=float(effective), billed_seconds=int(seconds))
    return _quote_payload("extend_plus", [replace(stage, provider="gpu")], effective_duration=float(effective))


def image_work_dimensions(width: int, height: int, target: str = "1:1") -> tuple[int, int, float]:
    width = max(1, int(width))
    height = max(1, int(height))
    longest = max(width, height)
    scale = min(1.0, IMAGE_OUTPAINT_MAX_SIDE / longest)
    if target != "1:1" and not aspect_matches(width, height, target):
        # The total expand also stays within IMAGE_OUTPAINT_MAX_SIDE; the slack
        # absorbs the even round-up of the canvas after the resize.
        canvas_w, canvas_h = aspect_canvas(width, height, target)
        expand = (canvas_w - width) + (canvas_h - height)
        scale = min(scale, (IMAGE_OUTPAINT_MAX_SIDE - 4) / expand)
    return max(1, round(width * scale)), max(1, round(height * scale)), scale


def image_canvas(work_w: int, work_h: int, target: str = "1:1") -> tuple[int, int]:
    """Outpainted image size: square keeps today's longest-side canvas."""
    if target == "1:1":
        side = max(work_w, work_h)
        return side, side
    return aspect_canvas(work_w, work_h, target)


def quote_image(*, width: int, height: int, params: dict[str, Any]) -> dict[str, Any]:
    stages: list[StageCost] = []
    upscale_only = bool(params.get("upscale_only", False))
    is_square = int(width) == int(height)
    target = target_aspect(params)
    extend = not upscale_only and needs_extend(int(width), int(height), target)
    work_w, work_h, scale = image_work_dimensions(width, height, target)
    canvas_w, canvas_h = image_canvas(work_w, work_h, target)

    if extend:
        model_id = models.normalize_model_id(str(params.get("outpaint_model") or models.IMAGE_MODELS["outpaint_img"]))
        entry = _catalog_entry(model_id, models.IMAGE_OUTPAINT)
        if not entry:
            raise PricingError("Custom image outpainting models require a personal Fal key.")
        output_mp = _decimal(canvas_w * canvas_h) / MICRO_USD
        cost = _decimal(entry["unit_price_usd"]) * output_mp
        stages.append(
            _stage(
                "outpaint",
                entry,
                cost,
                source_width=int(width),
                source_height=int(height),
                work_width=work_w,
                work_height=work_h,
                work_scale=scale,
                output_width=canvas_w,
                output_height=canvas_h,
                output_megapixels=float(output_mp),
            )
        )

    if str(params.get("upscale_engine") or "none").casefold() == "fal":
        model_id = models.normalize_model_id(str(params.get("upscale_model") or models.IMAGE_MODELS["upscale_img"]))
        entry = _catalog_entry(model_id, models.IMAGE_UPSCALE)
        if not entry:
            raise PricingError("This image upscaling model requires a personal Fal key.")
        if not entry.get("credit_enabled"):
            raise PricingError(f"{entry['label']} requires a personal Fal key.")
        factor = _decimal(entry.get("default_factor", 2))
        if extend:
            input_w, input_h = canvas_w, canvas_h
        else:
            # A 3D frame is upscaled one eye at a time.
            input_w, input_h = eye_size(stereo_layout(params), int(width), int(height))
        output_mp = _decimal(input_w * input_h) * factor * factor / MICRO_USD
        cost = _decimal(entry["unit_price_usd"]) * output_mp
        stages.append(
            _stage(
                "upscale",
                entry,
                cost,
                input_width=input_w,
                input_height=input_h,
                upscale_factor=float(factor),
                output_megapixels=float(output_mp),
            )
        )
        if stereo_layout(params) != "mono":
            stages[-1] = _both_eyes(stages[-1])

    return _quote_payload("image", stages, square_input=is_square, target_aspect=target, extend=extend)


def _quote_payload(kind: str, stages: list[StageCost], **details: Any) -> dict[str, Any]:
    provider_cost = sum((stage.provider_cost_usd for stage in stages), Decimal("0"))
    return {
        "kind": kind,
        "pricing_version": models.PRICING_VERSION,
        "provider_cost_usd": format(provider_cost.quantize(Decimal("0.000001")), "f"),
        "provider_cost_microusd": int((provider_cost * MICRO_USD).to_integral_value(rounding=ROUND_CEILING)),
        "credits": sum(stage.credits for stage in stages),
        "stages": [stage.as_dict() for stage in stages],
        "details": details,
    }


def parameter_hash(*, kind: str, stage_id: str, params: dict[str, Any]) -> str:
    payload = json.dumps(
        {"kind": kind, "stage_id": stage_id, "params": params},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()
