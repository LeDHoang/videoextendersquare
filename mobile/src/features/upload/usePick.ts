import { useState } from 'react';

import { useConfig } from '@/api/config';

import { markPick, pick, type Source } from './pick';
import type { LocalFile, UploadPost } from './types';
import { queue } from './queue';

/** None of its files can be posted: the next pick takes their place. */
export const isStuck = ({ files }: UploadPost) => files.every((file) => file.phase === 'gone' || file.final);

/** Opens a picker and hands over the files that can be posted. `refused` says why the others cannot; it starts with `before`. */
export function usePick(onFiles: (files: LocalFile[], refused: string[]) => void, post?: UploadPost, before: string[] = []) {
  const { data: config } = useConfig();
  const [picking, setPicking] = useState<Source | null>(null);
  const [refused, setRefused] = useState(before);

  async function start(source: Source) {
    const { account } = queue.state();
    if (picking || !account) return;
    setPicking(source);
    setRefused([]);
    await markPick({ account, post: post?.key ?? null });
    const picked = await pick(source, post && !isStuck(post) ? post.files.map((file) => file.kind) : [], config?.upload_limits);
    await markPick(null);
    setPicking(null);
    if (!picked || queue.state().account !== account) return;
    setRefused(picked.refused);
    if (picked.files.length) onFiles(picked.files, picked.refused);
  }

  return { start, picking, refused, limits: config?.upload_limits };
}
