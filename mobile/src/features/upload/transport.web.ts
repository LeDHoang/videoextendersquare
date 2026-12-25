import { API_ORIGIN } from '@/config';
import { apiHeaders } from '@/session/jar';

import { cut } from './errors';
import { picked } from './files.web';
import type { Answer, SendOptions } from './transport';
import type { LocalFile } from './types';

// The web simulation: the browser sends a slice of the picked file.

export type { Answer, SendOptions } from './transport';

function send(url: string, body: Blob, headers: Record<string, string>, { onProgress, signal }: SendOptions, withCredentials: boolean): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.withCredentials = withCredentials;
    for (const [name, value] of Object.entries({ 'Content-Type': 'application/octet-stream', ...headers })) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = ({ loaded, total }) => onProgress(total > 0 ? loaded / total : 0);
    xhr.onload = () => resolve({ status: xhr.status, body: xhr.responseText });
    xhr.onerror = () => reject(cut());
    xhr.onabort = () => reject(cut());
    signal.addEventListener('abort', () => xhr.abort());
    xhr.send(body);
  });
}

export async function sendPiece(path: string, { uri }: LocalFile, start: number, length: number, options: SendOptions): Promise<Answer> {
  return send(API_ORIGIN + path, picked(uri).slice(start, start + length), apiHeaders('PUT', {}), options, true);
}

export async function sendWhole(link: string, { uri }: LocalFile, options: SendOptions): Promise<Answer> {
  return send(link, picked(uri), {}, options, false);
}
