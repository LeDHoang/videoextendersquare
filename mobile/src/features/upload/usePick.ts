import { useState } from 'react';

import { useConfig } from '@/api/config';

import { markPick, pick, type Source } from './pick';
import type { LocalFile, UploadPost } from './types';
import { queue } from './queue';

/** Opens a picker and hands over the files that can be posted. `refused` says why the others cannot. */
export function usePick(onFiles: (files: LocalFile[]) => void, post?: UploadPost) {
  const { data: config } = useConfig();
  const [picking, setPicking] = useState<Source | null>(null);
  const [refused, setRefused] = useState<string[]>([]);

  async function start(source: Source) {
    const { account } = queue.state();
    if (picking || !account) return;
    setPicking(source);
    setRefused([]);
    await markPick({ account, post: post?.key ?? null });
    const picked = await pick(source, post?.files.map((file) => file.kind) ?? [], config?.upload_limits);
    await markPick(null);
    setPicking(null);
    if (!picked || queue.state().account !== account) return;
    setRefused(picked.refused);
    if (picked.files.length) onFiles(picked.files);
  }

  return { start, picking, refused, limits: config?.upload_limits };
}
