"""Fill a local ECHO server with demo people, reels, packs and conversations for the phone app.

Everything goes through the HTTP API the app itself uses, so a run also proves sign-up, upload, publishing, follows,
likes, comments, packs, messages, support and reports. The one exception is the caption file of one reel, which the
server only makes with its optional speech model. Local only; no paid API is called.

  mobile/scripts/sim-backend.sh start --seed      (the usual way)
  .venv/bin/python scripts/dev/experiment_seed_mobile_demo.py --origin http://localhost:8787 \
      --media mobile/sim-output/media --out mobile/sim-output/backend/demo.json
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import uuid
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent))
from experiment_mobile_demo_media import draw_all  # noqa: E402

PASSWORD = "demo-only-password-1"

PEOPLE = {
    "nightferry": ("Night Ferry", "Harbour lights and last departures. Mostly filmed from the top deck.", "https://example.com/nightferry"),
    "paperplanet": ("Paper Planet", "Cut paper, ink and slow loops.", "https://example.com/paperplanet"),
    "tidewatch": ("Tidewatch", "One horizon a day.", ""),
    "orbitroom": ("Orbit Room", "360° and VR180 scenes you can stand inside. Best with a headset, fine without.", "https://example.com/orbitroom"),
    "farside": ("Far Side", "Night skies and other slow things.", ""),
    # Joined just now: no posts, no picture, and a message request waiting at nightferry.
    "juno": ("Juno", "", ""),
    # Staff (SX_ADMIN_USERS in sim-backend.sh): answers support and reports, which is where notices come from.
    "helpdesk": ("ECHO Help Desk", "", ""),
}

OSAKA = {"city": "Osaka", "country": "Japan", "display_name": "Osaka, Japan", "lat": 34.6937, "lon": 135.5023}
SEOUL = {"city": "Seoul", "country": "South Korea", "display_name": "Seoul, South Korea", "lat": 37.5665, "lon": 126.978}
CHIANG_MAI = {"city": "Chiang Mai", "country": "Thailand", "display_name": "Chiang Mai, Thailand", "lat": 18.7883, "lon": 98.9853}
LISBON = {"city": "Lisbon", "country": "Portugal", "display_name": "Lisbon, Portugal", "lat": 38.7223, "lon": -9.1393}
REYKJAVIK = {"city": "Reykjavík", "country": "Iceland", "display_name": "Reykjavík, Iceland", "lat": 64.1466, "lon": -21.9426}
SWAKOPMUND = {"city": "Swakopmund", "country": "Namibia", "display_name": "Swakopmund, Namibia", "lat": -22.6792, "lon": 14.5272}
ZERMATT = {"city": "Zermatt", "country": "Switzerland", "display_name": "Zermatt, Switzerland", "lat": 46.0207, "lon": 7.7491}

# name of the media: owner, title, caption, tags, place, more publish fields. The first is the oldest.
POSTS = {
    "compass_room.jpg": ("orbitroom", "Compass room", "Which way is front? Turn around and check: every wall says its own name.", ["360", "test"], {}, {"projection": "equirect360"}),
    "contour_study.jpg": ("paperplanet", "An island that isn't there", "Every line is ten metres. The ferry timetable is still being drawn.", ["paper", "maps", "print"], {}, {}),
    "moonrise.jpg": ("nightferry", "Moonrise, not graded yet", "Keeping this one to myself until the horizon is straight.", ["night", "sea"], {}, {"visibility": "private"}),
    "harbour_wall.jpg": ("nightferry", "The whole harbour, end to end", "Nine frames, one long wall of windows.", ["night", "city", "panorama"], OSAKA, {}),
    "lift_shaft.mp4": ("paperplanet", "Between floors", "Three seconds, forever.", ["loop", "geometry"], {}, {}),
    "inside_the_globe.jpg": ("orbitroom", "Stand inside the globe", "The world drawn on the inside. North is up, home is probably behind you.", ["360", "maps"], {}, {"projection": "equirect360"}),
    "two_inks.jpg": ("paperplanet", "Two inks, one sun", "Vermilion over yellow, then blue. The misregistration stays.", ["print", "paper"], {}, {}),
    "blue_hour.jpg": ("nightferry", "Blue hour, all twelve minutes", "", ["city", "bluehour"], SEOUL, {}),
    "green_hour.mp4": ("farside", "Green hour", "It started while we were packing up. Nobody packed up.", ["aurora", "night", "sky"], REYKJAVIK, {}),
    "three_mornings": ("tidewatch", "Dawn, noon, dusk", "The same ridge three times. I moved about four steps all day.", ["mountains", "light"], ZERMATT, {}),
    "four_turns.mp4": ("paperplanet", "Four turns", "Eight rings, eight speeds, one meeting point. Blink and you miss it.", ["loop", "geometry", "print"], {}, {}),
    "wind_writes.mp4": ("tidewatch", "The wind writes twice", "Up over the crest before the sun is. By noon every line is gone and it starts again.", ["desert", "light"], SWAKOPMUND, {}),
    "five_nights": ("farside", "Five nights, one moon", "Same roof, same lens, five clear nights in a row. Swipe for the full one.", ["moon", "night", "sky"], {}, {}),
    "lanterns_vr180.mp4": ("orbitroom", "Lanterns, close enough to touch", "VR180. The nearest one is a metre and a half from your nose.", ["vr180", "lanterns", "night"], CHIANG_MAI, {"projection": "equirect180", "stereo_layout": "sbs"}),
    "paper_tide.mp4": ("paperplanet", "Small boat, big paper", "Five sheets of blue and one stubborn little boat.", ["paper", "loop", "sea"], {}, {}),
    "turning_sky.mp4": ("farside", "Forty minutes of turning", "The tent stays, the sky goes. 80 frames, one flask of tea.", ["stars", "night", "timelapse", "sky"], {}, {}),
    "midnight_lake_360.mp4": ("orbitroom", "Midnight on the lake, all around", "Look up first. Then look down: the water has it too.", ["360", "aurora", "night"], REYKJAVIK, {"projection": "equirect360"}),
    "paper_mountains.mp4": ("paperplanet", "Paper mountains", "Six sheets, one red sun, a lot of glue.", ["paper", "mountains", "loop"], {}, {}),
    "lantern_night.mp4": ("nightferry", "Lantern night", "Everyone lets go at the same moment and for a while nobody says anything.", ["lanterns", "night"], CHIANG_MAI, {}),
    "slack_tide.mp4": ("tidewatch", "Slack tide", "The ten minutes when the sea cannot decide. No wind, no boats, just this.", ["sea", "light", "dusk"], LISBON, {}),
    "last_ferry.mp4": ("nightferry", "Last ferry, 23:40", "The city keeps its lights on a little longer than we do. Filmed from the stern, no tripod, one long breath.", ["night", "city", "sea"], OSAKA, {}),
}

FOLLOWS = {
    "nightferry": ["paperplanet", "tidewatch", "orbitroom", "farside"],
    "paperplanet": ["nightferry", "tidewatch"],
    "tidewatch": ["nightferry", "farside", "paperplanet"],
    "orbitroom": ["nightferry", "farside", "tidewatch", "paperplanet"],
    "farside": ["nightferry", "orbitroom", "tidewatch"],
    "juno": ["nightferry", "paperplanet"],
}

# post: (who, second or None, text, replies)
COMMENTS = {
    "last_ferry": [
        ("tidewatch", 1.6, "That violet band right above the roofs. You waited for that, admit it.", [("nightferry", "I missed two ferries for it."), ("tidewatch", "Worth both.")]),
        ("paperplanet", 4.2, "The reflection is doing all the work here and I love it", [("farside", "Agreed. I could watch only the bottom half.")]),
        ("farside", 6.0, "波の音がいいですね。", []),
        ("orbitroom", None, "Please do this one in 360 next time. I will carry the camera, the tripod, the snacks and the spare batteries, and I will not say a word until the city is out of sight.", []),
        ("juno", None, "First post I saw here. Staying.", [("nightferry", "Welcome aboard.")]),
    ],
    "slack_tide": [
        ("nightferry", 2.0, "This is my phone wallpaper now", []),
        ("farside", 5.5, "المشهد رائع", [("tidewatch", "شكرا!")]),
        ("orbitroom", None, "Ten minutes a day like this and nobody would need a calendar.", []),
    ],
    "lantern_night": [
        ("orbitroom", 3.1, "The big one, top left 🏮", []),
        ("juno", 6.4, "Đẹp quá!", []),
    ],
    "paper_mountains": [("tidewatch", 0.8, "I can smell the glue", [("paperplanet", "The whole studio can.")]), ("nightferry", None, "How many layers?", [("paperplanet", "Six, and the sky.")])],
    "midnight_lake_360": [("nightferry", 1.2, "Looked down second, as told. Worth it.", []), ("farside", None, "Which direction were you facing when it started?", [("orbitroom", "All of them.")])],
    "turning_sky": [("tidewatch", 7.2, "The trail right over the tent!", []), ("paperplanet", None, "Tea recipe please", [])],
    "five_nights": [("nightferry", None, "Night three. Print it.", [])],
    "three_mornings": [("farside", None, "Dusk wins, but only just.", [("tidewatch", "Noon has no fans.")])],
    "wind_writes": [("paperplanet", 3.4, "That edge is sharper than my scissors", [])],
    "lanterns_vr180": [("farside", 2.5, "I reached out. I admit it.", [])],
}

LIKES = {
    "nightferry": ["slack_tide", "paper_mountains", "midnight_lake_360", "turning_sky", "five_nights", "wind_writes", "four_turns"],
    "paperplanet": ["last_ferry", "slack_tide", "lantern_night", "three_mornings", "turning_sky"],
    "tidewatch": ["last_ferry", "lantern_night", "paper_mountains", "turning_sky", "green_hour", "paper_tide", "blue_hour"],
    "orbitroom": ["last_ferry", "slack_tide", "lantern_night", "turning_sky", "five_nights", "inside_the_globe", "harbour_wall"],
    "farside": ["last_ferry", "slack_tide", "midnight_lake_360", "lanterns_vr180", "three_mornings", "contour_study"],
    "juno": ["last_ferry", "lantern_night", "paper_mountains", "slack_tide"],
}
SAVES = {"nightferry": ["slack_tide", "contour_study", "midnight_lake_360"], "tidewatch": ["last_ferry"], "juno": ["last_ferry", "paper_tide"]}

PACKS = {
    "slow_nights": ("nightferry", "Slow nights", "For the hour after the last train. Lights off, sound on.", ["night"], OSAKA, "last_ferry",
                    ["last_ferry", "turning_sky", "lantern_night", "green_hour", "midnight_lake_360", "five_nights"]),
    "paper_and_tide": ("paperplanet", "Paper & tide", "Things that fold, things that roll in.", ["paper", "sea"], {}, "paper_tide",
                       ["paper_tide", "slack_tide", "paper_mountains", "two_inks"]),
}

# with whom: (sender, kind, text, emote, post or pack)
TALK = [
    ("nightferry", "text", "Your paper boat made it into my week. Twice."),
    ("paperplanet", "text", "It nearly sank. The glue was still wet when I pressed record."),
    ("nightferry", "text", "You can't tell. Is the sun one sheet or two?"),
    ("paperplanet", "text", "One. The shadow is a sheet of tracing paper, half a centimetre behind it."),
    ("nightferry", "text", "That explains the soft edge"),
    ("paperplanet", "emote", "👀"),
    ("nightferry", "reel", "Shot this on the way home, thought of your blues", "last_ferry"),
    ("paperplanet", "text", "Oh that horizon."),
    ("paperplanet", "text", "Can I borrow the colours for the next one? I was thinking five layers: roofs, windows, the warm strip, the violet, and then a very dark, very flat sea with almost nothing on it."),
    ("nightferry", "text", "Only if I get a print."),
    ("paperplanet", "emote", "🔥"),
    ("nightferry", "pack", "Put them all in here so far", "slow_nights"),
    ("paperplanet", "text", "Watching it tonight with the lights off."),
]

CAPTIONS = """WEBVTT

00:00:00.300 --> 00:00:02.400
[Water against the hull]

00:00:02.600 --> 00:00:04.900
[A slow, low chord]

00:00:05.200 --> 00:00:07.800
[The harbour, getting quieter]
"""


class Person:
    """One signed-in browser's worth of cookies. Each has an address of its own, so sign-up limits do not add up."""

    def __init__(self, origin: str, name: str, number: int) -> None:
        self.name = name
        self.http = httpx.Client(base_url=origin, trust_env=False, timeout=180, headers={"X-Forwarded-For": f"10.20.30.{number}"})

    def call(self, method: str, path: str, **request) -> dict:
        token = self.http.cookies.get("echo_csrf")
        answer = self.http.request(method, path, headers={"X-CSRF-Token": token} if token else {}, **request)
        if answer.status_code >= 400:
            sys.exit(f"{method} {path} as {self.name}: {answer.status_code} {answer.text[:500]}")
        return answer.json() if answer.content else {}

    def get(self, path: str, **params) -> dict:
        return self.call("GET", path, params=params)

    def post(self, path: str, **body) -> dict:
        return self.call("POST", path, json=body)

    def put(self, path: str) -> dict:
        return self.call("PUT", path)

    def join(self) -> dict:
        display, bio, website = PEOPLE[self.name]
        email = f"{self.name}@example.com"
        sent = self.post("/api/auth/register", email=email, username=self.name, password=PASSWORD, display_name=display, accept_terms=True, confirm_age=True)
        # sim-backend.sh sets SX_PASSWORD_RESET_EXPOSE_TOKEN, so the answer holds what the e-mail would.
        user = self.post("/api/auth/verify-email", token=sent["debug_token"])["user"]
        if bio or website:
            self.call("PATCH", "/api/users/me", json={"display_name": display, "bio": bio, "website": website})
        return {"id": user["id"], "username": self.name, "display_name": display, "email": email, "password": PASSWORD}

    def upload(self, path: Path) -> str:
        kind = "video" if path.suffix == ".mp4" else "image"
        with path.open("rb") as file:
            staged = self.call("POST", f"/api/{kind}/upload", files={"file": (path.name, file)})
        while staged.get("processing"):
            time.sleep(0.5)
            staged = self.get(f"/api/video/upload/{staged['stage_id']}")
        return staged["stage_id"]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--origin", required=True)
    parser.add_argument("--media", type=Path, required=True, help="where the demo media is kept, or drawn on the first run")
    parser.add_argument("--out", type=Path, required=True, help="the JSON file for the tests")
    parser.add_argument("--server-data", type=Path, help="the server's data folder, for the caption file")
    args = parser.parse_args()
    started = time.monotonic()

    def say(what: str) -> None:
        print(f"  {time.monotonic() - started:4.0f} s  {what}", flush=True)

    media = draw_all(args.media)
    people = {name: Person(args.origin, name, number) for number, name in enumerate(PEOPLE, 1)}
    accounts = {name: person.join() for name, person in people.items()}
    media["avatars"].result()
    for picture in sorted((args.media / "avatars").iterdir()):
        with picture.open("rb") as file:
            people[picture.stem].call("POST", "/api/users/me/avatar", files={"file": (picture.name, file)})
    say(f"{len(accounts)} accounts")

    for name, followed in FOLLOWS.items():
        for other in followed:
            people[name].put(f"/api/users/{other}/follow")

    posts: dict[str, dict] = {}
    for name, (owner, title, caption, tags, place, more) in POSTS.items():
        media[name].result()
        source = args.media / name
        files = sorted(source.iterdir()) if source.is_dir() else [source]
        kind = "video" if source.suffix == ".mp4" else "image"
        stages = [people[owner].upload(file) for file in files]
        published = people[owner].post(
            "/api/uploads/publish", kind=kind, title=title, caption=caption, tags=tags, location=place, stage_id=stages[0],
            extra_items=[{"stage_id": stage} for stage in stages[1:]], **more)
        key = source.stem
        posts[key] = {"id": published["post_id"], "owner": owner, "title": title, "kind": kind, "images": len(files) if kind == "image" else 0,
                      "projection": "flat", "stereo_layout": "mono", "visibility": "public", **more}
        if key == "last_ferry" and args.server_data:
            # Before the media worker lists this post's files.
            (args.server_data / "output" / published["rel_path"]).with_suffix(".vtt").write_text(CAPTIONS, encoding="utf-8")
        say(f"{owner}: {title}")

    for name, liked in LIKES.items():
        for key in liked:
            people[name].post(f"/api/posts/{posts[key]['id']}/view", watch_ms=8000, foreground_ms=8000, duration_ms=8000, completed=True)
            people[name].put(f"/api/posts/{posts[key]['id']}/like")
    for name, saved in SAVES.items():
        for key in saved:
            people[name].put(f"/api/posts/{posts[key]['id']}/save")
    said = {}
    for key, threads in COMMENTS.items():
        for name, second, text, replies in threads:
            comment = people[name].post(f"/api/posts/{posts[key]['id']}/comments", text=text, timestamp=second)
            said.setdefault(key, []).append(comment["id"])
            for replier, reply in replies:
                people[replier].post(f"/api/posts/{posts[key]['id']}/comments", text=reply, parent_id=comment["id"])
    for name in ("nightferry", "orbitroom", "farside"):
        people[name].put(f"/api/comments/{said['last_ferry'][0]}/like")
    say("likes, saves, comments")

    packs = {}
    for key, (owner, title, description, tags, place, cover, members) in PACKS.items():
        pack = people[owner].post("/api/packs", title=title, description=description, tags=tags, location=place,
                                  cover_post_id=posts[cover]["id"], post_ids=[posts[member]["id"] for member in members])["pack"]
        people[owner].post(f"/api/packs/{pack['id']}/publish", expected_revision=pack["revision"])
        packs[key] = {"id": pack["id"], "owner": owner, "title": title, "posts": members}
    people["tidewatch"].put(f"/api/packs/{packs['slow_nights']['id']}/like")
    people["nightferry"].put(f"/api/packs/{packs['paper_and_tide']['id']}/save")

    def message(sender: str, to: str, kind: str, text: str, target: str = "") -> str:
        body = {"text": "", "emote": text} if kind == "emote" else {"text": text}
        if kind == "reel":
            body["post_id"] = posts[target]["id"]
        if kind == "pack":
            body["pack_id"] = packs[target]["id"]
        return people[sender].post("/api/messages/direct", username=to, kind=kind, client_id=uuid.uuid4().hex, **body)["conversation"]["id"]

    conversations = {}
    for sender, kind, text, *target in TALK:
        conversations["paperplanet"] = message(sender, "paperplanet" if sender == "nightferry" else "nightferry", kind, text, *target)
    conversations["tidewatch"] = message("tidewatch", "nightferry", "reel", "Slack tide, as promised. Sound on.", "slack_tide")
    conversations["request"] = message("juno", "nightferry", "text", "Hi! Is the 23:40 still running in winter? I would love to film it too.")
    say("packs and conversations")

    desk = people["helpdesk"]
    asked = people["nightferry"].post("/api/support", category="account", subject="Two-line display name", body="Can my display name have a line break?")
    desk.post(f"/api/moderation/support/{asked['id']}/reply", body="Not today: a display name is one line. Your bio can have as many as fit in 150 characters.")
    report = people["nightferry"].post("/api/reports", target_type="comment", target_id=said["last_ferry"][3], reason="spam", details="Offers to carry my batteries.")["report"]
    desk.post(f"/api/moderation/reports/{report['id']}/claim")
    desk.call("PATCH", f"/api/moderation/reports/{report['id']}", json={"action": "dismiss", "resolution": "A friendly offer, not spam."})

    # The media worker makes the grid clips, posters and headset copies one video at a time.
    waiting = {key: post for key, post in posts.items() if post["kind"] == "video"}
    deadline = time.monotonic() + 600
    while waiting:
        for key, post in list(waiting.items()):
            card = people[post["owner"]].get(f"/api/posts/{post['id']}")["post"]
            if card.get("poster_url"):
                del waiting[key]
        if time.monotonic() > deadline:
            sys.exit(f"The media worker did not finish: {', '.join(waiting)} (see worker.log)")
        time.sleep(1 if waiting else 0)
    say("video copies")

    args.out.write_text(json.dumps({
        "origin": args.origin, "accounts": accounts, "posts": posts, "packs": packs, "conversations": conversations,
        "tag": "night", "place": "osaka--japan",
    }, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    say(f"done: {args.out}")


if __name__ == "__main__":
    main()
