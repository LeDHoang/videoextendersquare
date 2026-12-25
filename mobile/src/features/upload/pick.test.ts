import AsyncStorage from '@react-native-async-storage/async-storage';
import { getDocumentAsync } from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { Platform } from 'react-native';

import { identify } from './format';
import { lostPick, markPick, pick, take } from './pick';

const mockDisk = new Map<string, { head: string; size: number }>();
const mockRemoved: string[] = [];
const bytes = (text: string) => Uint8Array.from(text, (letter) => letter.charCodeAt(0));
jest.mock('./files', () => ({
  keep: async (uri: string) => uri,
  firstBytes: async (uri: string) => Uint8Array.from(mockDisk.get(uri)!.head, (letter) => letter.charCodeAt(0)),
  sizeOf: (uri: string) => mockDisk.get(uri)!.size,
  remove: (uri: string) => void mockRemoved.push(uri),
}));
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(),
  launchCameraAsync: jest.fn(),
  requestMediaLibraryPermissionsAsync: jest.fn(),
  getPendingResultAsync: jest.fn(),
  UIImagePickerPreferredAssetRepresentationMode: { Current: 'current' },
  VideoExportPreset: { Passthrough: 0 },
}));

const JPEG = '\xff\xd8\xff\xe0';
const HEIC = '\0\0\0\x18ftypheic\0\0\0\0mif1heic';
const MP4 = '\0\0\0\x18ftypisom';
const MOV = '\0\0\0\x14ftypqt  ';

describe('identify', () => {
  it.each([
    ['a HEIC photo that Android calls .jpeg', HEIC, 'IMG_1.jpeg', 'image', 'IMG_1.heic'],
    ['a plain photo', JPEG, 'IMG_1.JPG', 'image', 'IMG_1.JPG'],
    ['a stereo photo, whose name tells the server so', JPEG, 'P1.vr.jpg', 'image', 'P1.vr.jpg'],
    ['a pair of photos', JPEG, 'P1.mpo', 'image', 'P1.mpo'],
    ['a photo of a 360° camera', JPEG, 'IMG_2.insp', 'image', 'IMG_2.insp'],
    ['a photo without a name', '\x89PNG\r\n', null, 'image', 'photo.png'],
    ['an iPhone video', MOV, 'IMG_1.MOV', 'video', 'IMG_1.MOV'],
    ['an iTunes video, which the server knows as mp4', '\0\0\0\x1cftypM4V ', 'film.m4v', 'video', 'film.mp4'],
    ['a video of a 360° camera', MP4, 'VID_1.insv', 'video', 'VID_1.insv'],
    ['a video without an ending', MP4, 'clip', 'video', 'clip.mp4'],
    ['a Matroska video', '\x1a\x45\xdf\xa3\x93\x42\x82\x88matroska', 'a.mkv', 'video', 'a.mkv'],
    ['a WebM video', '\x1a\x45\xdf\xa3\x93\x42\x82\x84webm', 'a.webm', 'video', 'a.webm'],
    ['an old QuickTime video', '\0\0\0\x08wide', 'old.mov', 'video', 'old.mov'],
    ['bytes that say nothing', 'abcdefghijkl', 'a.mov', 'video', 'a.mov'],
  ])('knows %s', (_what, head, name, kind, sent) => {
    expect(identify(bytes(head), name)).toEqual({ kind, name: sent });
  });

  it.each([
    ['a GIF', 'GIF89a', 'a.gif'],
    ['an AVIF photo called .jpg', '\0\0\0\x20ftypavif', 'a.jpg'],
    ['an AVIF photo that hides behind mif1', '\0\0\0\x20ftypmif1\0\0\0\0mif1avif', 'a.heic'],
    ['a raw photo', 'II*\0\x10\0\0\0', 'a.dng'],
    ['a text', 'hello', 'a.txt'],
  ])('refuses %s', (_what, head, name) => {
    expect(identify(bytes(head), name)).toBeNull();
  });
});

const put = (uri: string, head: string, size = 1000, more = {}) => {
  mockDisk.set(uri, { head, size });
  return { uri, name: uri, ...more };
};
const LIMITS = { image_mb: 50, video_mb: 95, image_pixels: 50_000_000 };
const MB = 1024 * 1024;
beforeEach(() => void (mockRemoved.length = 0));

it('refuses single files with a reason and keeps the others', async () => {
  const { files, refused } = await take(
    [put('a.jpg', JPEG), put('b.gif', 'GIF89a'), put('c.jpg', JPEG, 51 * MB), put('d.jpg', JPEG, 9, { width: 8160, height: 6144 }), put('e.jpg', JPEG, 0), put('f.mov', MOV), put('g.jpg', JPEG)],
    [],
    LIMITS,
  );
  expect(files.map(({ name }) => name)).toEqual(['a.jpg', 'g.jpg']);
  expect(refused).toEqual([
    expect.stringMatching(/^b\.gif: ECHO cannot use/),
    'c.jpg: It is 51 MB, and ECHO takes photos up to 50 MB.',
    'd.jpg: It has 51 megapixels, and ECHO takes photos up to 50.',
    'e.jpg: This file is empty.',
    'f.mov: Photos and videos cannot share a post.',
  ]);
  expect(mockRemoved).toEqual(['b.gif', 'c.jpg', 'd.jpg', 'e.jpg', 'f.mov']);
});

it('counts what the post has already', async () => {
  const { files, refused } = await take([put('a.jpg', JPEG), put('b.jpg', JPEG)], Array(9).fill('image'), undefined);
  expect(files).toHaveLength(1);
  expect(refused).toEqual(['b.jpg: A post holds at most 10 photos.']);
});

it('asks the library for the original files, and for no permission', async () => {
  jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValue({ canceled: true, assets: null });
  await expect(pick('library', [], LIMITS)).resolves.toBeNull();
  expect(ImagePicker.launchImageLibraryAsync).toHaveBeenCalledWith(
    expect.objectContaining({ quality: 1, allowsEditing: false, preferredAssetRepresentationMode: 'current', videoExportPreset: 0, selectionLimit: 10, orderedSelection: true }),
  );
  await pick('library', ['image', 'image'], LIMITS);
  expect(ImagePicker.launchImageLibraryAsync).toHaveBeenLastCalledWith(expect.objectContaining({ mediaTypes: ['images'], selectionLimit: 8 }));
  expect(ImagePicker.requestMediaLibraryPermissionsAsync).not.toHaveBeenCalled();
  expect(ImagePicker.launchCameraAsync).not.toHaveBeenCalled();
});

it('says so when the phone cannot open a picked file', async () => {
  jest.mocked(getDocumentAsync).mockRejectedValue(new Error('no metadata'));
  await expect(pick('files', [], LIMITS)).resolves.toEqual({ files: [], refused: [expect.stringContaining('could not open')] });
});

it('takes back a pick that Android lost, only for the account that was picking', async () => {
  const os = jest.replaceProperty(Platform, 'OS', 'android');
  put('file:///x.jpeg', HEIC);
  jest.mocked(ImagePicker.getPendingResultAsync).mockResolvedValue({ canceled: false, assets: [{ uri: 'file:///x.jpeg', fileName: null, width: 1, height: 1 }] });
  await expect(lostPick('me', LIMITS)).resolves.toBeNull();
  await markPick({ account: 'me', post: 'p1' });
  await expect(lostPick('other', LIMITS)).resolves.toBeNull();
  await expect(lostPick('me', LIMITS)).resolves.toMatchObject({ post: 'p1', files: [{ name: 'photo.heic', kind: 'image' }] });
  await expect(AsyncStorage.getItem('echo.upload-picking')).resolves.toBeNull();
  os.restore();
});
