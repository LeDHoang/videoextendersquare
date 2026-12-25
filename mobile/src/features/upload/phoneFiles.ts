// expo-file-system on Node, for tests: real files in a temporary folder, real requests. Only what this feature uses.
//   jest.mock('expo-file-system', () => jest.requireActual('./phoneFiles'));

const fs = jest.requireActual('node:fs');
const http = jest.requireActual('node:http');
const os = jest.requireActual('node:os');
const path = jest.requireActual('node:path');
const { fileURLToPath, pathToFileURL } = jest.requireActual('node:url');

type Part = string | { uri: string };
type TaskOptions = {
  httpMethod: string;
  headers: Record<string, string>;
  onProgress: (sent: { bytesSent: number; totalBytes: number }) => void;
  signal: AbortSignal;
};

export enum FileMode {
  ReadOnly = 'r',
  WriteOnly = 'w',
}
export enum UploadType {
  BINARY_CONTENT = 0,
}

/** What the tests look at: the largest read so far. */
export const seen = { largestRead: 0 };

const uriOf = (parts: Part[]): string => {
  const [first, ...rest] = parts.map((part) => (typeof part === 'string' ? part : part.uri));
  return pathToFileURL(path.join(fileURLToPath(first), ...rest)).href;
};

class Entry {
  uri: string;
  constructor(...parts: Part[]) {
    this.uri = uriOf(parts);
  }
  get path(): string {
    return fileURLToPath(this.uri);
  }
  get name(): string {
    return path.basename(this.path);
  }
  get exists(): boolean {
    return fs.existsSync(this.path);
  }
  delete() {
    fs.rmSync(this.path, { recursive: true });
  }
}

export class Directory extends Entry {
  create() {
    fs.mkdirSync(this.path, { recursive: true });
  }
  list(): Entry[] {
    return fs.readdirSync(this.path).map((name: string) => new Entry(this, name));
  }
}

export class File extends Entry {
  get size(): number {
    return this.exists ? fs.statSync(this.path).size : 0;
  }
  create() {
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    fs.writeFileSync(this.path, '');
  }
  async copy(to: File) {
    fs.copyFileSync(this.path, to.path);
  }
  open(mode: FileMode) {
    const handle = fs.openSync(this.path, mode === FileMode.ReadOnly ? 'r' : 'r+');
    return {
      offset: 0,
      async readBytes(length: number) {
        seen.largestRead = Math.max(seen.largestRead, length);
        const bytes = new Uint8Array(length);
        const count = fs.readSync(handle, bytes, 0, length, this.offset);
        this.offset += count;
        return bytes.subarray(0, count);
      },
      async writeBytes(bytes: Uint8Array) {
        this.offset += fs.writeSync(handle, bytes, 0, bytes.length, this.offset);
      },
      close: () => fs.closeSync(handle),
    };
  }
  createUploadTask(url: string, { httpMethod: method, headers, onProgress, signal }: TaskOptions) {
    const { path: file, size } = this;
    return {
      uploadAsync: () =>
        new Promise((resolve, reject) => {
          const request = http.request(url, { method, signal, headers: { ...headers, 'Content-Length': size } }, (res: AsyncIterable<Uint8Array> & { statusCode: number; headers: Record<string, string> }) => {
            void (async () => {
              let body = '';
              for await (const chunk of res) body += chunk;
              resolve({ status: res.statusCode, headers: Object.fromEntries(Object.entries(res.headers).map(([name, value]) => [name, [value].flat().join(', ')])), body });
            })().catch(reject);
          });
          request.on('error', reject);
          let bytesSent = 0;
          const stream = fs.createReadStream(file);
          stream.on('data', (chunk: Uint8Array) => onProgress({ bytesSent: (bytesSent += chunk.length), totalBytes: size }));
          stream.pipe(request);
        }),
    };
  }
}

export const Paths = { cache: new Directory(pathToFileURL(fs.mkdtempSync(path.join(os.tmpdir(), 'echo-phone-'))).href) };
