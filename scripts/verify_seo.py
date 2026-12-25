"""Check what crawlers see on an ECHO deployment: robots.txt, sitemaps and page HTML.

Reads public pages only; needs no account. Exit 0 when every check passes, 1 otherwise.

    python -I scripts/verify_seo.py --base http://127.0.0.1:8000 --all
    python -I scripts/verify_seo.py --base https://sit.echomultiverse.com --access-headers \
        --private-post <id> --unlisted-pack <id> --deleted-post <id> --unknown-user <name>

--access-headers sends SIT_ACCESS_CLIENT_ID / SIT_ACCESS_CLIENT_SECRET as Cloudflare Access headers.
"""

from __future__ import annotations

import argparse
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from urllib.parse import urlsplit

USER_AGENTS = {
    "googlebot": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "gptbot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
    "plain": "python-urllib",
}
SM = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
PAUSE = 0.2
ROBOTS_RULES = ("User-agent: *", "Allow: /", "Allow: /api/users/", "Allow: /api/auth/me", "Disallow: /api/",
                "Disallow: /messages", "Disallow: /settings/")
REQUIRED_LD = {
    "VideoObject": ("name", "description", "thumbnailUrl", "uploadDate"),
    "ImageObject": ("name", "thumbnailUrl", "uploadDate"),
    "ProfilePage": ("mainEntity",),
    "ItemList": ("itemListElement",),
    "CollectionPage": ("name", "url"),
    "WebSite": ("name", "url"),
    "Organization": ("name", "url", "logo"),
    "FAQPage": ("mainEntity",),
    "BreadcrumbList": ("itemListElement",),
}
_NONCE_META = re.compile(r'<meta property="csp-nonce"[^>]*>')
_NONCE_ATTR = re.compile(r'\snonce="[^"]*"')


def strip_nonce(html: str) -> str:
    """The page without its per-request CSP nonce, so two fetches compare equal."""
    return _NONCE_ATTR.sub("", _NONCE_META.sub("", html))


class _Page(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.title: str | None = None
        self.meta: dict[str, str] = {}
        self.canonical: str | None = None
        self.json_ld: list[str] = []
        self.body_text: list[str] = []
        self._in_title = self._in_ld = False
        self._main_depth = 0

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "title":
            self._in_title, self.title = True, ""
        elif tag == "meta" and (a.get("name") or a.get("property")):
            self.meta[a.get("name") or a.get("property")] = a.get("content") or ""
        elif tag == "link" and a.get("rel") == "canonical":
            self.canonical = a.get("href")
        elif tag == "script" and a.get("type") == "application/ld+json":
            self._in_ld = True
            self.json_ld.append("")
        elif tag == "main" and "sx-seo" in (a.get("class") or "").split():
            self._main_depth = 1
        elif self._main_depth:
            self._main_depth += 1

    def handle_endtag(self, tag):
        if tag == "title":
            self._in_title = False
        elif tag == "script":
            self._in_ld = False
        elif self._main_depth:
            self._main_depth -= 1

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        elif self._in_ld:
            self.json_ld[-1] += data
        elif self._main_depth:
            self.body_text.append(data.strip())


def parse(html: str) -> _Page:
    page = _Page()
    page.feed(html)
    return page


def check_page(url: str, html: str, status: int) -> list[str]:
    """Problems with an indexable page as a crawler sees it; empty when it is fine."""
    problems = []
    page = parse(html)
    if status != 200:
        problems.append(f"status {status}")
    if not (page.title or "").strip():
        problems.append("missing <title>")
    if not page.meta.get("description"):
        problems.append("missing description")
    if page.canonical != url.split("?")[0]:
        problems.append(f"canonical {page.canonical!r} is not the URL")
    if not page.meta.get("og:image"):
        problems.append("missing og:image")
    elif re.search(r"[\x00-\x20\x7f]", page.meta["og:image"]):
        problems.append("og:image is not a valid URL (unescaped space or control character)")
    if "noindex" in page.meta.get("robots", ""):
        problems.append("noindex on indexable page")
    if not "".join(page.body_text):
        problems.append("empty text body")
    for raw in page.json_ld:
        try:
            item = json.loads(raw)
        except ValueError:
            problems.append("JSON-LD does not parse")
            continue
        missing = [key for key in REQUIRED_LD.get(item.get("@type"), ()) if not item.get(key)]
        if item.get("@context") != "https://schema.org" or missing:
            problems.append(f"JSON-LD {item.get('@type')} missing {missing or '@context'}")
    return problems


class Client:
    def __init__(self, base: str, access_headers: bool):
        self.base = base.rstrip("/")
        self.headers = {}
        if access_headers:
            self.headers = {
                "CF-Access-Client-Id": os.environ["SIT_ACCESS_CLIENT_ID"],
                "CF-Access-Client-Secret": os.environ["SIT_ACCESS_CLIENT_SECRET"],
            }

    def get(self, url: str, agent: str = "googlebot") -> tuple[int, str, str]:
        """(status, content type, body) of url, without raising on 4xx/5xx."""
        time.sleep(PAUSE)
        request = urllib.request.Request(url, headers={**self.headers, "User-Agent": USER_AGENTS[agent]})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return response.status, response.headers.get("Content-Type", ""), response.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as error:
            return error.code, error.headers.get("Content-Type", ""), error.read().decode("utf-8", "replace")

    def local(self, url: str) -> str:
        """A sitemap URL rewritten onto --base (sitemaps name the production host)."""
        parts = urlsplit(url)
        return self.base + parts.path + (f"?{parts.query}" if parts.query else "")


def _locs(xml: str) -> list[str]:
    return [element.text or "" for element in ET.fromstring(xml.encode()).iter(f"{SM}loc")]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", required=True)
    parser.add_argument("--all", action="store_true", help="check every sitemap URL, not a sample")
    parser.add_argument("--sample", type=int, default=30, help="URLs per sitemap kind (default 30)")
    parser.add_argument("--access-headers", action="store_true")
    parser.add_argument("--private-post")
    parser.add_argument("--unlisted-pack")
    parser.add_argument("--deleted-post")
    parser.add_argument("--unknown-user")
    args = parser.parse_args(argv)
    client = Client(args.base, args.access_headers)
    failures: list[str] = []
    rows: list[tuple[str, str, str]] = []

    def fail(where: str, problem: str) -> None:
        failures.append(f"{where}: {problem}")

    status, ctype, robots = client.get(client.base + "/robots.txt")
    for rule in (*ROBOTS_RULES, "Sitemap: "):
        if rule not in robots:
            fail("/robots.txt", f"missing {rule!r}")
    if status != 200 or not ctype.startswith("text/plain"):
        fail("/robots.txt", f"status {status} {ctype}")

    status, _, index = client.get(client.base + "/sitemap.xml")
    by_kind: dict[str, list[str]] = {}
    all_urls: list[str] = []
    try:
        children = _locs(index)
    except ET.ParseError as error:
        children = []
        fail("/sitemap.xml", f"XML: {error}")
    for child in children:
        status, _, xml = client.get(client.local(child))
        kind = urlsplit(child).path.rsplit("/", 1)[-1].split("-")[0]
        try:
            urls = _locs(xml)
        except ET.ParseError as error:
            fail(child, f"XML: {error}")
            continue
        if status != 200 or not urls:
            fail(child, f"status {status}, {len(urls)} URLs")
        by_kind.setdefault(kind, []).extend(urls)
        all_urls += urls
    print("sitemaps: " + ", ".join(f"{kind} {len(urls)}" for kind, urls in by_kind.items()))

    to_check: list[str] = []
    for kind, urls in by_kind.items():
        to_check += urls if args.all or kind == "static" else random.sample(urls, min(args.sample, len(urls)))

    titles: dict[str, str] = {}
    images_checked: set[str] = set()
    for url in to_check:
        local = client.local(url)
        fetched = {agent: client.get(local, agent) for agent in USER_AGENTS}
        status, _, html = fetched["googlebot"]
        problems = check_page(url, html, status)
        bodies = {strip_nonce(body) for _, _, body in fetched.values()}
        if len(bodies) != 1:
            problems.append("HTML differs between Googlebot, GPTBot and a plain client")
        page = parse(html)
        image = page.meta.get("og:image", "")
        if image and image not in images_checked and not re.search(r"[\x00-\x20\x7f]", image):
            images_checked.add(image)
            image_status, image_type, _ = client.get(client.local(image) if image.startswith(client_root(url)) else image)
            if image_status != 200 or not image_type.startswith("image/"):
                problems.append(f"og:image {image} answers {image_status} {image_type}")
        title = (page.title or "").strip()
        if title in titles and titles[title] != url:
            print(f"  note: title {title!r} also on {titles[title]}")
        titles.setdefault(title, url)
        rows.append((url, str(status), "ok" if not problems else "; ".join(problems)))
        for problem in problems:
            fail(url, problem)

    negatives = [
        ("private post", f"/reels/{args.private_post}", 200, args.private_post),
        ("unlisted pack", f"/packs/{args.unlisted_pack}", 200, args.unlisted_pack),
        ("deleted post", f"/reels/{args.deleted_post}", 404, args.deleted_post),
        ("unknown user", f"/profile/{args.unknown_user}", 404, args.unknown_user),
    ]
    for label, path, want, value in negatives:
        if not value:
            continue
        status, _, html = client.get(client.base + path)
        page = parse(html)
        problems = []
        if status != want:
            problems.append(f"status {status}, want {want}")
        if "noindex" not in page.meta.get("robots", ""):
            problems.append("no noindex")
        if page.json_ld or "og:video" in page.meta:
            problems.append("carries JSON-LD or og:video")
        if any("/media/" in v or "media." in urlsplit(v).netloc for v in page.meta.values() if v.startswith("http")):
            problems.append("meta names a media URL")
        if any(value in url for url in all_urls):
            problems.append("listed in a sitemap")
        rows.append((f"{label} {path}", str(status), "ok" if not problems else "; ".join(problems)))
        for problem in problems:
            fail(f"{label} {path}", problem)

    width = max((len(row[0]) for row in rows), default=10)
    for url, status, result in rows:
        print(f"{url:<{width}}  {status}  {result}")
    print(f"\n{len(rows)} pages checked, {len(failures)} problems")
    for failure in failures:
        print("FAIL", failure)
    return 1 if failures else 0


def client_root(url: str) -> str:
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


if __name__ == "__main__":
    sys.exit(main())
