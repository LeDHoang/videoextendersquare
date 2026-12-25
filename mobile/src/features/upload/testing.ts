import { emptyForm } from './form';
import type { LocalFile, StageResult, UploadFile, UploadPost } from './types';

// Sample data for the tests of this folder.

/** What the server says about a plain photo; `over` changes what it found. */
export function stage(over: Partial<StageResult> = {}): StageResult {
  return {
    stage_id: 'a1b2c3d4e5', filename: 'IMG_0001.heic', size_bytes: 1000, width: 4032, height: 3024,
    stereo: { candidate: null, detected: false, method: null }, projection: { projection: 'flat', method: null },
    fisheye: false, fisheye360: false, geometry: {}, ...over,
  };
}

export function local(over: Partial<LocalFile> = {}): LocalFile {
  return { key: 'f1', uri: 'file:///cache/ImagePicker/one.mov', name: 'IMG_0001.mov', size: 5_000_000, kind: 'video', width: 1920, height: 1080, ...over };
}

export function uploadFile(over: Partial<UploadFile> = {}): UploadFile {
  return { ...local(), phase: 'waiting', uploadId: null, received: 0, stageId: null, result: null, restarts: 0, problem: null, final: false, ...over };
}

export function uploadPost(over: Partial<UploadPost> = {}): UploadPost {
  return { key: 'p1', files: [uploadFile()], form: emptyForm(), view: null, phase: 'editing', body: null, problem: null, postId: null, live: null, posterUrl: null, ...over };
}
