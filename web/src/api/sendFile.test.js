import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './client.js';
import { PIECE, POLL, sendFile, uploadResult } from './sendFile.js';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), sendPart: vi.fn(), putDirect: vi.fn(), form: vi.fn(), upload: vi.fn() }));

vi.mock('./client.js', async (real) => ({
  ...(await real()),
  api: {
    get: (...args) => mocks.get(...args),
    post: (...args) => mocks.post(...args),
    sendPart: (...args) => mocks.sendPart(...args),
    putDirect: (...args) => mocks.putDirect(...args),
    form: (...args) => mocks.form(...args),
    upload: (...args) => mocks.upload(...args),
  },
}));

const MB = 1024 * 1024;
const fileOf = (name, size) => new File([new Uint8Array(size)], name, { type: 'video/mp4' });
// What each piece sent: [upload id, offset, size].
const pieces = () => mocks.sendPart.mock.calls.map(([path, blob]) => {
  const [, id, offset] = path.match(/parts\/(\w+)\?offset=(\d+)/);
  return [id, Number(offset), blob.size];
});

beforeEach(() => {
  let n = 0;
  mocks.post.mockImplementation(async () => ({ upload_id: `u${++n}`, part_max: 16 * MB }));
  // As XMLHttpRequest does: half the piece, then all of it.
  mocks.sendPart.mockImplementation(async (path, blob, { onProgress }) => {
    onProgress(0.5);
    onProgress(1);
    return { received: Number(path.split('offset=')[1]) + blob.size };
  });
  mocks.form.mockImplementation(async (_path, _form, _method, { onProgress }) => {
    onProgress(1);
    return { stage_id: 's1' };
  });
  mocks.upload.mockResolvedValue({ stage_id: 's0' });
});

afterEach(() => vi.clearAllMocks());

describe('sendFile', () => {
  it('PUTs a large file straight to storage when the server gives a link', async () => {
    mocks.post.mockResolvedValueOnce({ upload_id: 'u1', part_max: 16 * MB, put_url: 'https://r2.test/u1?sig' });
    mocks.putDirect.mockImplementation(async (_url, _file, { onProgress }) => {
      onProgress(0.5);
      onProgress(1);
      return null;
    });
    const file = fileOf('big.mp4', 3 * MB);
    const shares = [];
    await sendFile('/api/video/upload', { file }, 'video', (share) => shares.push(share));
    expect(mocks.putDirect).toHaveBeenCalledWith('https://r2.test/u1?sig', file, expect.objectContaining({ stallMs: PIECE.stallMs }));
    expect(mocks.sendPart).not.toHaveBeenCalled();
    expect(Object.fromEntries(mocks.form.mock.calls[0][1].entries())).toEqual({ upload_id: 'u1', defer: '1' });
    expect(shares).toEqual([0.5, 1, 1]);
  });

  it('sends pieces to the same upload when the PUT to storage fails', async () => {
    mocks.post.mockResolvedValueOnce({ upload_id: 'u1', part_max: 16 * MB, put_url: 'https://r2.test/u1?sig' });
    mocks.putDirect.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await sendFile('/api/video/upload', { file: fileOf('big.mp4', 2 * MB) }, 'video', () => {});
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(pieces()[0]).toEqual(['u1', 0, PIECE.first]);
    expect(Object.fromEntries(mocks.form.mock.calls[0][1].entries())).toEqual({ upload_id: 'u1', defer: '1' });
  });

  it('sends a small file in one request, as before', async () => {
    const file = new File([new Uint8Array(1000)], 'a.png', { type: 'image/png' });
    const onProgress = vi.fn();
    await expect(sendFile('/api/image/upload', { file }, 'image', onProgress)).resolves.toEqual({ stage_id: 's0' });
    expect(mocks.upload).toHaveBeenCalledWith('/api/image/upload', file, 'file', { onProgress });
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('asks for a small video reply at once, so a reloaded page finds its work again', async () => {
    const file = fileOf('a.mp4', 1000);
    await expect(sendFile('/api/video/upload', { file }, 'video', () => {})).resolves.toEqual({ stage_id: 's1' });
    const form = mocks.form.mock.calls[0][1];
    expect(form.get('file').name).toBe('a.mp4');
    expect(form.get('defer')).toBe('1');
  });

  it('sends a large file a piece at a time, then hands its id to the upload route', async () => {
    const file = fileOf('big.mp4', 3 * MB + 5);
    const shares = [];
    await sendFile('/api/video/upload', { file }, 'video', (share) => shares.push(share));
    expect(mocks.post).toHaveBeenCalledWith('/api/uploads/parts', { name: 'big.mp4', size: 3 * MB + 5, kind: 'video' });
    // The first piece is small; the next grows to what the line carries in time.
    expect(pieces()).toEqual([['u1', 0, PIECE.first], ['u1', PIECE.first, 2 * MB + 5]]);
    const [path, form] = mocks.form.mock.calls[0];
    expect(path).toBe('/api/video/upload');
    expect(Object.fromEntries(form.entries())).toEqual({ upload_id: 'u1', defer: '1' });
    expect(shares.at(-1)).toBe(1);
    expect(shares).toEqual([...shares].sort((a, b) => a - b));
  });

  it('sends a piece again, smaller, when it is cut or times out', async () => {
    mocks.sendPart.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await sendFile('/api/video/upload', { file: fileOf('big.mp4', 2 * MB) }, 'video', () => {});
    expect(pieces().slice(0, 2)).toEqual([['u1', 0, PIECE.first], ['u1', 0, PIECE.first / 2]]);
    expect(mocks.sendPart.mock.calls[0][2].timeoutMs).toBe(PIECE.timeoutMs);
  });

  it('picks up where the server says it is', async () => {
    mocks.sendPart.mockRejectedValueOnce(new ApiError('gap', 409, null, { message: 'gap', received: 4096 }));
    await sendFile('/api/video/upload', { file: fileOf('big.mp4', 2 * MB) }, 'video', () => {});
    expect(pieces()[1][1]).toBe(4096);
  });

  it('gives up after a few cuts in a row, and at once on a refusal', async () => {
    mocks.sendPart.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(sendFile('/api/video/upload', { file: fileOf('big.mp4', 2 * MB) }, 'video', () => {})).rejects.toThrow(TypeError);
    expect(mocks.sendPart).toHaveBeenCalledTimes(PIECE.tries);
    mocks.sendPart.mockReset();
    mocks.sendPart.mockRejectedValue(new ApiError('Too big', 400));
    await expect(sendFile('/api/video/upload', { file: fileOf('big.mp4', 2 * MB) }, 'video', () => {})).rejects.toThrow('Too big');
    expect(mocks.sendPart).toHaveBeenCalledTimes(1);
  });

  it('sends one file at a time, so pieces do not share the line', async () => {
    let release;
    mocks.sendPart.mockImplementationOnce((path, blob) => new Promise((resolve) => {
      release = () => resolve({ received: blob.size });
    }));
    const first = sendFile('/api/video/upload', { file: fileOf('one.mp4', 2 * MB) }, 'video', () => {});
    const second = sendFile('/api/video/upload', { file: fileOf('two.mp4', 2 * MB) }, 'video', () => {});
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(mocks.post).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(pieces().map(([id]) => id)).toEqual(['u1', 'u1', 'u2', 'u2']);
  });

  it('sends a lens pair: the large lens in pieces, the small one with the upload request', async () => {
    const file = fileOf('VID_00_1.insv', 2 * MB);
    const pair = fileOf('VID_10_1.insv', 500);
    await sendFile('/api/video/upload', { file, pair }, 'video', () => {});
    const form = mocks.form.mock.calls[0][1];
    expect(form.get('upload_id')).toBe('u1');
    expect(form.get('pair').name).toBe('VID_10_1.insv');
    expect(form.get('file')).toBeNull();
  });
});

describe('sendFile while the server is still converting', () => {
  beforeEach(() => {
    POLL.firstMs = 0;
    POLL.everyMs = 0;
  });

  it('asks for the result until the server has it', async () => {
    mocks.form.mockResolvedValue({ stage_id: 's9', processing: true });
    mocks.get
      .mockResolvedValueOnce({ stage_id: 's9', processing: true })
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ stage_id: 's9', width: 64 });
    const onKept = vi.fn();
    await expect(sendFile('/api/video/upload', { file: fileOf('a.mp4', 10) }, 'video', () => {}, onKept)).resolves.toEqual({ stage_id: 's9', width: 64 });
    // The server listed the work once it replied: a reload from then finds it.
    expect(onKept).toHaveBeenCalledTimes(1);
    expect(mocks.get.mock.calls.map(([path]) => path)).toEqual(Array(3).fill('/api/video/upload/s9'));
  });

  it('gives the error the server ran into', async () => {
    mocks.form.mockResolvedValue({ stage_id: 's9', processing: true });
    mocks.get.mockRejectedValue(new ApiError('Could not read this video', 400));
    await expect(sendFile('/api/video/upload', { file: fileOf('a.mp4', 10) }, 'video', () => {})).rejects.toThrow('Could not read this video');
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });
});

describe('uploadResult', () => {
  it('asks for the result of an upload sent before the page loaded', async () => {
    POLL.firstMs = 0;
    mocks.get.mockResolvedValueOnce({ stage_id: 's7', processing: true }).mockResolvedValueOnce({ stage_id: 's7', width: 64 });
    await expect(uploadResult('/api/video/upload', 's7')).resolves.toEqual({ stage_id: 's7', width: 64 });
    expect(mocks.get).toHaveBeenCalledTimes(2);
  });
});
