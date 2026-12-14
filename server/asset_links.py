"""Digital Asset Links for the Meta Quest app (docs/horizon-store.md).

The Horizon Store app is a Trusted Web Activity: an Android package that opens this
site full screen. It launches only when /.well-known/assetlinks.json names its package
and its signing certificate. Set SX_ANDROID_PACKAGE_ID and SX_ANDROID_CERT_SHA256 in
production only; while either is unset (or no certificate is valid) the route is 404.
"""

from __future__ import annotations

import os
import re

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse

router = APIRouter(include_in_schema=False)

_HEX = re.compile(r"^[0-9A-F]{64}$")


def fingerprints() -> list[str]:
    """SX_ANDROID_CERT_SHA256 as colon-hex, uppercase. Comma-separated; bad entries dropped."""
    found = []
    for entry in os.environ.get("SX_ANDROID_CERT_SHA256", "").split(","):
        digits = entry.strip().replace(":", "").upper()
        if _HEX.match(digits):
            found.append(":".join(digits[i : i + 2] for i in range(0, 64, 2)))
    return found


@router.api_route("/.well-known/assetlinks.json", methods=["GET", "HEAD"])
def asset_links() -> JSONResponse:
    package = os.environ.get("SX_ANDROID_PACKAGE_ID", "").strip()
    certs = fingerprints()
    if not package or not certs:
        raise HTTPException(status_code=404)
    return JSONResponse(
        [
            {
                "relation": ["delegate_permission/common.handle_all_urls"],
                "target": {"namespace": "android_app", "package_name": package, "sha256_cert_fingerprints": certs},
            }
        ],
        headers={"Cache-Control": "public, max-age=3600"},
    )
