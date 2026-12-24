"""The files that tie the apps to this site.

The Horizon Store app (docs/horizon-store.md) is a Trusted Web Activity: an Android package
that opens this site full screen. It launches only when /.well-known/assetlinks.json names
its package and its signing certificate. Set SX_ANDROID_PACKAGE_ID and
SX_ANDROID_CERT_SHA256 in production only.

The phone app (docs/mobile-release.md) opens links to the pages it has a screen for. For
Android the same file names it (SX_MOBILE_ANDROID_PACKAGE_ID, SX_MOBILE_ANDROID_CERT_SHA256);
for iPhone there is /.well-known/apple-app-site-association (SX_IOS_APP_ID).

An app with an unset variable or no valid certificate is left out. With no app a file is 404.
"""

from __future__ import annotations

import os
import re

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse

router = APIRouter(include_in_schema=False)

_HEX = re.compile(r"^[0-9A-F]{64}$")
# Apple's team id, a dot and the bundle id.
_IOS_APP = re.compile(r"^[A-Z0-9]{10}\.[A-Za-z0-9.-]+$")

# The pages the phone app has a screen for. Every other page stays in the browser: home, the
# landing pages, prices, legal and staff pages. mobile/app.config.ts has the same list for Android.
APP_PATHS = (
    "/reels", "/reels/*", "/packs/*", "/profile/*", "/explore", "/explore/*", "/messages", "/messages/*",
    "/verify-email", "/reset-password", "/forgot-password", "/login", "/signup", "/notices",
)
# A staff page that looks like a reel. It comes first: the first match decides.
_STAFF_PAGE = "/reels/immersive-preview"


def fingerprints(name: str) -> list[str]:
    """The variable's certificates as colon-hex, uppercase. Comma-separated; bad entries dropped."""
    found = []
    for entry in os.environ.get(name, "").split(","):
        digits = entry.strip().replace(":", "").upper()
        if _HEX.match(digits):
            found.append(":".join(digits[i : i + 2] for i in range(0, 64, 2)))
    return found


@router.api_route("/.well-known/assetlinks.json", methods=["GET", "HEAD"])
def asset_links() -> JSONResponse:
    statements = []
    for prefix in ("SX_ANDROID", "SX_MOBILE_ANDROID"):
        package = os.environ.get(f"{prefix}_PACKAGE_ID", "").strip()
        certs = fingerprints(f"{prefix}_CERT_SHA256")
        if package and certs:
            statements.append({
                "relation": ["delegate_permission/common.handle_all_urls"],
                "target": {"namespace": "android_app", "package_name": package, "sha256_cert_fingerprints": certs},
            })
    if not statements:
        raise HTTPException(status_code=404)
    return JSONResponse(statements, headers={"Cache-Control": "public, max-age=3600"})


@router.api_route("/.well-known/apple-app-site-association", methods=["GET", "HEAD"])
def apple_app_site_association() -> JSONResponse:
    app_id = os.environ.get("SX_IOS_APP_ID", "").strip()
    if not _IOS_APP.match(app_id):
        raise HTTPException(status_code=404)
    components = [{"/": _STAFF_PAGE, "exclude": True}, *({"/": path} for path in APP_PATHS)]
    return JSONResponse(
        {
            "applinks": {"details": [{"appIDs": [app_id], "components": components}]},
            # Offers a password saved on this site in the app's login form.
            "webcredentials": {"apps": [app_id]},
        },
        headers={"Cache-Control": "public, max-age=3600"},
    )
