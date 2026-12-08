// Whether this browser decodes a made file's master, by the reels player's rules
// (ui/assets/reels.html, <reels-playable>): H.264 everywhere up to level 5.2's
// frame size, HEVC/AV1/VP9 where canPlayType says so, anything else nowhere.
// width/height are the whole decoded frame. Past 4096x2304 HEVC needs level 6.0.
const LEVEL_5_2_PIXELS = 4096 * 2304;
const HEVC = 'video/mp4; codecs="hvc1.1.6.L150.90"';
const HEVC_6 = 'video/mp4; codecs="hvc1.1.6.L180.90"';
const TYPES = { av1: 'video/mp4; codecs="av01.0.08M.08"', vp9: 'video/webm; codecs="vp9"' };

function canPlay(video, type) {
  try { return !!(video && video.canPlayType && video.canPlayType(type)); } catch { return false; }
}

export function masterPlayable(entry, video = document.createElement('video')) {
  const codec = entry && entry.master_codec;
  const big = entry && entry.width * entry.height > LEVEL_5_2_PIXELS;
  if (codec == null) return true;
  if (codec === 'h264') return !big;
  if (codec === 'hevc') return canPlay(video, big ? HEVC_6 : HEVC);
  return !!TYPES[codec] && canPlay(video, TYPES[codec]);
}

// The file the stage plays for a made result: the master where its codec is
// known and this browser decodes it (an Extend+ 4K master on a Quest), else the
// browser copy (the 2048² preview).
export function resultPlayUrl(result, video) {
  if (!result) return null;
  const master = result.master_url && result.master_codec
    && masterPlayable({ master_codec: result.master_codec, width: result.master_width, height: result.master_height }, video);
  return master ? result.master_url : result.preview_url || result.download_url;
}
