// The network stack of a phone, on Node, for tests against a real server: no cookie jar of its own,
// several Set-Cookie headers joined into one, and redirects refused.

type Init = { method?: string; headers?: Record<string, string>; body?: unknown };
type Part = { headers: Record<string, string>; string?: string; uri: string };
type Chunks = Uint8Array[];

const http = jest.requireActual('node:http');
const fs = jest.requireActual('node:fs');
const { Buffer } = jest.requireActual('node:buffer');

async function exchange(url: string, { method, headers, body }: Init): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers }, (res: AsyncIterable<Uint8Array> & { statusCode: number; headers: object }) => {
      void (async () => {
        const chunks: Chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        const { statusCode: status } = res;
        if (status >= 300 && status < 400) return reject(new TypeError('Redirect refused'));
        const joined = Object.entries(res.headers).map(([name, value]): [string, string] => [name, [value].flat().join(', ')]);
        resolve(new Response(Buffer.concat(chunks).toString() || null, { status, headers: joined }));
      })().catch(reject);
    });
    request.on('error', reject);
    request.end(body);
  });
}

/** React Native's XMLHttpRequest as far as `api.form` uses it. A file part is `{ uri, name, type }`. */
class PhoneRequest {
  upload: { onprogress?: (event: object) => void } = {};
  withCredentials = true;
  status = 0;
  statusText = '';
  responseText = '';
  onload = () => {};
  onerror = () => {};
  private url = '';
  private headers: Record<string, string> = {};
  private answer?: Response;

  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  getResponseHeader(name: string) {
    return this.answer?.headers.get(name) ?? null;
  }
  async send(form: { getParts: () => Part[] }) {
    const boundary = 'phone-boundary';
    const chunks: Chunks = form.getParts().flatMap((part) => [
      Buffer.from(`--${boundary}\r\n${Object.entries(part.headers).map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`),
      part.string === undefined ? fs.readFileSync(new URL(part.uri).pathname) : Buffer.from(part.string),
      Buffer.from('\r\n'),
    ]);
    const body = Buffer.concat([...chunks, Buffer.from(`--${boundary}--\r\n`)]);
    this.upload.onprogress?.({ lengthComputable: true, loaded: body.length, total: body.length });
    try {
      const headers = { ...this.headers, 'Content-Type': `multipart/form-data; boundary=${boundary}` };
      this.answer = await exchange(this.url, { method: 'POST', headers, body });
      this.status = this.answer.status;
      this.responseText = await this.answer.text();
      this.onload();
    } catch {
      this.onerror();
    }
  }
}

export function installPhoneNetwork(): void {
  globalThis.fetch = ((url: string, init: Init = {}) => exchange(url, init)) as unknown as typeof fetch;
  globalThis.XMLHttpRequest = PhoneRequest as unknown as typeof XMLHttpRequest;
  globalThis.FormData = jest.requireActual('react-native/Libraries/Network/FormData').default;
}
