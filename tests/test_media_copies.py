from fractions import Fraction
from pathlib import Path

from server import mvhevc
from server.media_copies import CopySource, copies_command, copy_paths, poster_command


def _src(**kw) -> CopySource:
    base = dict(
        src=Path("/x/clip.mp4"), width=1920, height=1080, sar=Fraction(1), duration=10.0, has_audio=True,
        layout="mono", projection="flat", half=None, geometry=None, mvhevc=False,
    )
    base.update(kw)
    return CopySource(**base)


def _cmd(source: CopySource) -> str:
    parts = {key: path.with_name("." + path.name + ".part") for key, path in copy_paths(source.src).items()}
    return " ".join(copies_command(source, parts))


def test_copy_paths_use_todays_sibling_names():
    paths = copy_paths(Path("/x/clip.mp4"))
    assert {k: p.name for k, p in paths.items()} == {
        "headset": "clip-2k.mp4", "flat": "clip-mono.mp4", "grid": "clip-explore.mp4", "poster": "clip-poster.jpg",
    }


def test_stereo_grid_and_poster_sit_beside_the_2d_copy():
    # The feed reads a stereo post's grid assets from its left-eye 2D copy.
    for layout in ("sbs", "tb"):
        paths = copy_paths(Path("/x/clip.mp4"), layout)
        assert {k: p.name for k, p in paths.items()} == {
            "headset": "clip-2k.mp4", "flat": "clip-mono.mp4", "grid": "clip-mono-explore.mp4",
            "poster": "clip-mono-poster.jpg",
        }


def test_sbs_8k_headset_is_4096x2048_and_2d_is_left_half_1080():
    cmd = _cmd(_src(width=7680, height=3840, layout="sbs", projection="equirect180"))
    assert "scale=4096:2048" in cmd
    assert "crop=iw/2:ih:0:0" in cmd
    assert "scale=1080:1080" in cmd
    assert "-maxrate 12M" in cmd and "-maxrate 3M" in cmd
    assert "libx264" in cmd and "-profile:v high" in cmd and "+faststart" in cmd
    assert "libx265" not in cmd


def test_stereo_360_2d_copy_and_grid_keep_the_sphere_shape():
    # Two square eyes of a 360 post: the left eye is drawn back to 2:1.
    cmd = _cmd(_src(width=256, height=128, layout="sbs", projection="equirect360"))
    assert "crop=iw/2:ih:0:0,scale=256:128" in cmd
    assert "scale=1280:640" in cmd


def test_q360_tb_headset_is_2048x4096():
    cmd = _cmd(_src(width=3840, height=7680, layout="tb", projection="equirect180"))
    assert "scale=2048:4096" in cmd
    assert "crop=iw:ih/2:0:0" in cmd


def test_rl_eye_order_takes_right_half_for_2d():
    cmd = _cmd(_src(width=3840, height=1080, layout="sbs", geometry={"eye_order": "rl"}))
    assert "crop=iw/2:ih:iw/2:0" in cmd


def test_rl_tb_takes_bottom_half_for_2d():
    cmd = _cmd(_src(width=1920, height=2160, layout="tb", geometry={"eye_order": "rl"}))
    assert "crop=iw:ih/2:0:ih/2" in cmd


def test_fisheye_sbs_inverts_eye_for_2d():
    lens = {"lens": {"kind": "fisheye", "arrangement": "sbs", "fov": 190, "circle": 0.979}}
    cmd = _cmd(_src(width=4096, height=2048, layout="sbs", projection="equirect180", geometry=lens))
    assert "crop=iw/2:ih:iw/2:0" in cmd


def test_mono_360_keeps_whole_frame():
    cmd = _cmd(_src(width=5760, height=2880, projection="equirect360", geometry={"lens": {"kind": "fisheye", "arrangement": "360"}}))
    assert "crop=" not in cmd
    assert "scale=2896:1448" in cmd
    assert "scale=2160:1080" in cmd


def test_headset_long_side_capped_at_4096():
    cmd = _cmd(_src(width=8192, height=1024))
    assert "scale=4096:512" in cmd


def test_non_square_pixels_scale_to_display_width():
    cmd = _cmd(_src(width=1440, height=1080, sar=Fraction(4, 3)))
    assert "scale=1920:1080,setsar=1" in cmd


def test_rotated_phone_video_uses_display_dims():
    cmd = _cmd(_src(width=1080, height=1920))
    assert "scale=1080:1920,setsar=1" in cmd
    assert "transpose" not in cmd


def test_no_audio_adds_silent_track():
    cmd = _cmd(_src(has_audio=False))
    assert "anullsrc" in cmd
    assert cmd.count("-map 1:a") == 2
    assert "-shortest" in cmd


def test_audio_is_mapped_to_headset_and_2d_only():
    cmd = _cmd(_src())
    assert cmd.count("-map 0:a:0?") == 2
    assert cmd.count("-c:a aac") == 2


def test_mvhevc_stacks_views_sbs():
    cmd = _cmd(_src(width=3840, height=1080, layout="sbs", mvhevc=True))
    assert mvhevc.FILTER.replace("[v]", "") in cmd
    assert "scale=3840:1080" in cmd


def test_grid_and_poster_come_from_2d_branch():
    cmd = _cmd(_src(width=3840, height=1080, layout="sbs"))
    # The 2D branch splits into the 2D copy and the grid/poster source.
    assert "crop=iw/2:ih:0:0" in cmd and cmd.count("crop=") == 1
    assert "scale=1280:720" in cmd
    assert "-an" in cmd
    # No poster branch: one that waits for its frame makes ffmpeg hold every
    # branch's frames until then (+620 MB on an 8K source).
    assert "trim=" not in cmd and "mjpeg" not in cmd


def test_poster_is_cut_from_the_grid_clip():
    cmd = " ".join(poster_command(_src(duration=10.0), Path("/x/.g.part"), Path("/x/.p.part")))
    assert cmd == "ffmpeg -y -hide_banner -v error -ss 1 -i /x/.g.part -frames:v 1 -q:v 5 -f mjpeg /x/.p.part"
    # A clip under two seconds: its middle.
    assert "-ss 0.6 " in " ".join(poster_command(_src(duration=1.2), Path("g"), Path("p")))


def test_headset_encoder_holds_few_frames():
    # Sliced threads and a short lookahead: the 4096 px headset encoder held
    # ~750 MB of frames at veryfast's defaults.
    args = copies_command(_src(width=7680, height=3840, layout="sbs"), {k: Path(k) for k in ("headset", "flat", "grid", "poster")})
    headset = args[: args.index("headset") + 1]
    assert headset[headset.index("-x264-params") + 1] == "sliced-threads=1:rc-lookahead=5"
    assert args.count("-x264-params") == 1


def test_threads_are_limited():
    cmd = _cmd(_src())
    assert cmd.startswith("ffmpeg")
    assert "-threads 2 -i" in cmd
    assert "-filter_threads 1" in cmd
