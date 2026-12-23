"""Copy of the home page and the two search landing pages, shared by the crawler page and React.

web/src/pages/landingText.js holds the same words: keep the two files word for word the same
(tests/test_seo_pages.py checks it). Every fact here comes from the app: file types from
server/stage_convert.py, size limits from the production SX_MAX_*_UPLOAD_MB (docs/seo-presence.md).

A page is (heading, intro, sections, faq); a section is (heading, paragraphs).
"""

HOME_HEADING = "ECHO Multiverse: share your VR180 and 360° video"
HOME_INTRO = (
    "ECHO Multiverse is a VR social media site. Post your VR180, 360° and 3D clips for free and share the link. "
    "People watch on a phone or laptop, or step inside your video on a Meta Quest."
)
HOME_SECTIONS = (
    (
        "Post VR180, 360° and 3D video",
        (
            "Upload the file from your camera or editor. ECHO reads the 180°, 360° and 3D information in it and "
            "sets the right view, and you can change the view before you post.",
        ),
    ),
    (
        "One link that works everywhere",
        (
            "Every public reel has its own page. People open the link in a browser, with no app and no account. "
            "On a flat screen they press LOOK AROUND and drag the view. In the Quest Browser they choose Enter VR "
            "and stand inside the scene.",
        ),
    ),
    (
        "Find people who like VR video",
        (
            "Follow creators, like and comment, and send reels in messages. Put your favourites in a Reel Pack, "
            "or browse Explore by tag and place.",
        ),
    ),
)

SHARE_HEADING = "Share VR180 and 360° video"
SHARE_INTRO = (
    "Post VR180, 360° and 3D video for free on ECHO Multiverse. This page covers which files work, how to keep "
    "the VR view right, and how people watch your link."
)
SHARE_SECTIONS = (
    (
        "Which file do you have?",
        (
            "ECHO usually picks the view for you. If it does not, find the picture that looks like your file.",
            "360° video, 2D: one wide, stretched picture. Pick 360° and 2D.",
            "360° video, 3D: two wide pictures, one above the other. Pick 360° and TB.",
            "VR180 video, 3D: two square pictures next to each other. Pick 180° and SBS.",
        ),
    ),
    (
        "Post in four steps",
        (
            "1. Create a free account and open Upload.",
            "2. Add your file. ECHO looks for 180°, 360° and 3D information in it and picks the view.",
            "3. Check the view: FLAT, 180° or 360°, and 2D, side by side (SBS) or top and bottom (TB).",
            "4. Add a title, tags and a place, choose public or private, and post.",
        ),
    ),
    (
        "Files that work",
        (
            "Video: MP4, MOV, WebM, MKV, AVI, WMV and Insta360 INSV, up to 95 MB each. "
            "Photos: JPG, PNG, WebP, HEIC and Insta360 INSP, up to 50 MB each.",
            "3D video can be side by side or top and bottom. 360° video is read as equirectangular, and YouTube's "
            "cubemap layout is converted to it. Raw fisheye circles straight from a VR180 or 360° camera are "
            "converted too.",
            "If your camera saves one file per lens, export a stitched MP4 from the camera's own app first.",
        ),
    ),
    (
        "Fit your clip into 95 MB",
        (
            "95 MB holds about 25 seconds at 30 Mbps, or about 12 seconds at 60 Mbps. For a longer scene, post the "
            "best part, or export again at a lower bitrate. H.265 keeps more detail than H.264 at the same size.",
        ),
    ),
    (
        "If the view looks wrong",
        (
            "Two pictures next to each other, or one stretched picture: your editor dropped the VR information. "
            "Pick 180° or 360°, then SBS or TB, in the upload window before you post.",
        ),
    ),
    (
        "How people watch your link",
        (
            "On a phone or laptop the link opens in the browser, and LOOK AROUND lets people drag the view. "
            "On a Meta Quest, open the link in the Quest Browser and choose Enter VR. Nobody needs an app or an "
            "account to watch.",
        ),
    ),
)
SHARE_FAQ = (
    (
        "Is it free to share VR180 and 360° video on ECHO?",
        "Yes. Posting, watching and sharing are free. Only the AI tools cost ECHO Credits.",
    ),
    (
        "Can I share a VR video without making it public?",
        "Yes. Post it as private: only you and people with the link can see it, and it stays out of search engines.",
    ),
    (
        "What is the difference between VR180 and 360° video?",
        "VR180 covers the half of the world in front of you, usually in 3D. 360° video covers everything around you "
        "and is often 2D. In 3D, VR180 looks sharper at the same frame size, because each eye covers half as much.",
    ),
)

SOCIAL_HEADING = "VR social media for VR180 and 360° video"
SOCIAL_INTRO = (
    "ECHO Multiverse is a social network for VR video: a feed of VR180, 360° and 3D reels, with profiles, "
    "followers, comments and messages, that you can watch with or without a headset."
)
SOCIAL_SECTIONS = (
    (
        "Two kinds of VR social media",
        (
            "In social VR worlds such as VRChat, people meet as avatars in the same virtual room. On a VR video "
            "network, people post immersive videos and photos, and others watch, follow and comment. ECHO is the "
            "second kind.",
        ),
    ),
    (
        "What you can do on ECHO",
        (
            "Post VR180, 360° and 3D video and photos for free. Watch reels one after another, in VR or on a flat "
            "screen. Follow creators, comment, send reels in messages, and collect reels into Reel Packs you can share.",
        ),
    ),
    (
        "ECHO, YouTube and Vimeo",
        (
            "YouTube and Vimeo take VR180 and 360° uploads too. YouTube has a far larger audience and suits long "
            "films. Vimeo suits hosting a film for your own website. ECHO is for short VR clips in a social feed "
            "that runs in the browser, in a headset or on a phone.",
            "You can use both: put the full film on YouTube and a short cut on ECHO.",
        ),
    ),
    (
        "Open beta",
        (
            "ECHO opened to everyone in November 2026 and is still in beta, so features change often.",
        ),
    ),
)
SOCIAL_FAQ = (
    (
        "Do I need a VR headset to use ECHO?",
        "No. Every reel plays on a phone or computer. A Meta Quest shows 3D, VR180 and 360° reels in full.",
    ),
    (
        "Is ECHO Multiverse the same as Echo VR?",
        "No. Echo VR, also known as Echo Arena, was a VR sports game that closed in 2023. ECHO Multiverse is a "
        "separate site for sharing VR video, at echomultiverse.com.",
    ),
)
