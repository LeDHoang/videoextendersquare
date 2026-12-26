import type { StageResult, UploadFile, UploadPost, PublishBody, View } from './types';

// Which view a file plays in. Ported from the web app (web/src/components/upload/mediaItems.js and
// web/src/utils/mediaFormat.js), so both make the same post of the same file.

type Pair = 'sbs' | 'tb';
const EYE_MIN = 64;
const near = (ratio: number, want: number) => Math.abs(ratio / want - 1) <= 0.01;

export const TOO_SMALL = 'This file is too small for 3D.';

/** Whether an eye would be smaller than the server takes. */
export function eyeTooSmall(stereo: Pair, width: number, height: number): boolean {
  return Math.floor(stereo === 'sbs' ? width / 2 : width) < EYE_MIN || Math.floor(stereo === 'tb' ? height / 2 : height) < EYE_MIN;
}

/** The 3D layout the shape of the frame suggests. */
function shapeStereo({ width, height }: StageResult, projection: View['projection']): Pair | null {
  const ratio = width / height;
  if (projection === 'equirect360') return width === height ? 'tb' : width === 4 * height ? 'sbs' : null;
  if (near(ratio, 2) || near(ratio, 32 / 9)) return 'sbs';
  return near(ratio, 1 / 2) || near(ratio, 9 / 32) ? 'tb' : null;
}

/** The layout the file suggests when it plays in this shape. */
export function suggestedStereo(result: StageResult, projection: View['projection']): View['stereo'] {
  const { candidate, detected } = result.stereo;
  const stereo = candidate ? (detected ? candidate : null) : shapeStereo(result, projection);
  return stereo && !eyeTooSmall(stereo, result.width, result.height) ? stereo : 'mono';
}

/** The view the server's findings lead to. */
export function suggestedView(result: StageResult): View {
  const projection = result.fisheye360 ? 'equirect360' : result.fisheye ? 'equirect180' : result.projection.projection;
  return { projection, stereo: suggestedStereo(result, projection) };
}

/** The view after a tap on another one. A layout that was only suggested follows the new shape, as on the website. */
export function pickedView(result: StageResult, from: View, to: View): View {
  const follows = to.projection !== from.projection && from.stereo === suggestedStereo(result, from.projection);
  return follows ? { ...to, stereo: suggestedStereo(result, to.projection) } : to;
}

/** The frame could hold two pictures and the server cannot tell: a wrong guess shows everything double, so a person decides. */
export function isGuess(result: StageResult): boolean {
  const { candidate, detected } = result.stereo;
  if (!candidate || detected || suggestedView(result).projection !== 'flat') return false;
  return !eyeTooSmall(candidate, result.width, result.height);
}

/** Two whole photos in one file: in 2D it would show both. */
const isPair = (result: StageResult) => result.stereo_half === false;

/** Why this file cannot play in `view`, or null. */
export function viewProblem(result: StageResult, view: View): string | null {
  if (view.stereo === 'mono') return isPair(result) ? 'A spatial photo holds two pictures, so it can only play in 3D.' : null;
  return eyeTooSmall(view.stereo, result.width, result.height) ? TOO_SMALL : null;
}

const results = (files: UploadFile[]) => files.flatMap((file) => file.result ?? []);

/** How the post plays: the person's choice, else what the server found in the first file. Null while nothing is known. */
export function viewOf({ view, files }: Pick<UploadPost, 'view' | 'files'>): View | null {
  const [cover] = results(files);
  return view ?? (cover ? suggestedView(cover) : null);
}

/** What the person must settle about the view before the post can go out, or null. */
export function viewQuestion(post: Pick<UploadPost, 'view' | 'files'>): string | null {
  const known = results(post.files);
  if (!post.view && known.some(isGuess)) return 'This may be a 3D file with a picture for each eye. ECHO is not sure. Choose how it plays.';
  if (!post.view && new Set(known.map((result) => JSON.stringify(suggestedView(result)))).size > 1) {
    return 'These photos do not all play the same way. Choose one view for the whole post, or remove a photo.';
  }
  const view = viewOf(post);
  if (!view) return null;
  if (known.length > 1 && view.projection !== 'flat' && known.some((result) => result.fisheye || result.fisheye360)) return 'A fisheye photo can only be posted on its own.';
  return known.map((result) => viewProblem(result, view)).find(Boolean) ?? null;
}

const DEPTH = { mono: null, sbs: '3D side by side', tb: '3D top and bottom' };

/** "Normal", "3D side by side", "360°", "180°, 3D side by side". */
export function viewLabel({ projection, stereo }: View): string {
  const around = projection === 'flat' ? null : projection === 'equirect360' ? '360°' : '180°';
  return [around, DEPTH[stereo]].filter(Boolean).join(', ') || 'Normal';
}

/** What the server found, in a sentence. Null for a plain photo or video. */
export function finding(result: StageResult): string | null {
  const { projection, stereo } = suggestedView(result);
  const thing = result.duration === undefined ? 'photo' : 'video';
  if (result.spatial?.converted === false) return 'This is a spatial video, but its 3D version could not be made. It will play in 2D.';
  if (result.spatial || isPair(result)) return `This is a spatial ${thing}. It plays in 3D in a headset and in 2D on a phone.`;
  if (projection !== 'flat') return `This is a ${projection === 'equirect360' ? '360' : '180'}° ${thing}${stereo === 'mono' ? '' : ' in 3D'}. People can look around in it.`;
  return stereo === 'mono' ? null : `This is a 3D ${thing} with a picture for each eye.`;
}

/** Whether the server can use the raw lens circles of a frame of this size (server/fisheye.py output_size). */
function fisheyeFits(width: number, height: number, layout: View['stereo'] | '360'): boolean {
  if (layout === 'mono') return Math.min(width, height) >= EYE_MIN;
  if (layout === '360') return width !== height && Math.min(Math.floor(Math.max(width, height) / 2), width, height) >= EYE_MIN;
  if (width === height || (layout === 'sbs') !== width > height) return false;
  const even = (value: number) => value - (value % 2);
  const [half, across, circle] = width > height ? [Math.floor(width / 2), height, 0.979] : [Math.floor(height / 2), width, 1.021];
  return even(Math.min(2880, even(Math.min(Math.round(circle * half), across)))) >= EYE_MIN;
}

type ViewFields = Pick<PublishBody, 'stereo_layout' | 'stereo_half' | 'projection' | 'eye_order' | 'fisheye'>;

/** The fields of the publish request that say how the post plays. */
export function viewFields(cover: StageResult, { projection, stereo }: View, alone: boolean): ViewFields {
  const fields: ViewFields = {};
  if (projection !== 'flat') fields.projection = projection;
  if (stereo !== 'mono') {
    fields.stereo_layout = stereo;
    fields.eye_order = cover.geometry.eye_order ?? 'lr';
    // Whole pictures for each eye, not squeezed ones. Only the pair as it was found.
    if (projection === 'flat' && stereo === 'sbs' && (isPair(cover) || cover.spatial?.converted)) fields.stereo_half = false;
  }
  const lens = projection === 'equirect180' ? stereo : projection === 'equirect360' && stereo === 'mono' ? '360' : null;
  if (alone && lens && (cover.fisheye || cover.fisheye360) && fisheyeFits(cover.width, cover.height, lens)) fields.fisheye = true;
  return fields;
}
