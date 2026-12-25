import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useReducer, useState } from 'react';

import { api, ApiError } from '@/api/client';
import { packChange, reduceDraft, type PackDraft } from '@/features/packs/packDraft';
import { packPath, showPack, type PackAnswer } from '@/features/packs/usePack';

/** The draft of the editor and its two ways out: save it, or save it and publish. */
export function usePackEditor(initial: PackDraft) {
  const client = useQueryClient();
  const [draft, dispatch] = useReducer(reduceDraft, initial);
  /** Good to know rather than an error: the save stopped, and nothing is lost. */
  const [notice, setNotice] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: async ({ publish }: { publish: boolean }) => {
      setNotice(null);
      let pack = draft.base;
      const change = packChange(draft);
      try {
        if (!pack || Object.keys(change).length) {
          const answer = pack
            ? await api.patch<PackAnswer>(packPath(pack.id), { ...change, expected_revision: pack.revision })
            : await api.post<PackAnswer>('/api/packs', change);
          pack = answer.pack;
          // From here on it exists: a second try after a failed publish must not make another pack.
          dispatch({ type: 'saved', pack });
          showPack(client, pack);
          if (publish) setNotice('The draft was saved but could not be published.');
        }
        if (publish) {
          pack = (await api.post<PackAnswer>(`${packPath(pack.id)}/publish`, { expected_revision: pack.revision })).pack;
          dispatch({ type: 'saved', pack });
          showPack(client, pack);
          setNotice(null);
        }
      } catch (reason) {
        if (pack && reason instanceof ApiError && reason.code === 'PACK_REVISION_CONFLICT') {
          const latest = (await api.get<PackAnswer>(packPath(pack.id))).pack;
          dispatch({ type: 'merge', pack: latest });
          showPack(client, latest);
          setNotice('This pack was changed on another device. What you changed here is kept: look it over, then save again.');
          return null;
        }
        throw reason;
      }
      return pack;
    },
  });
  return { draft, dispatch, save, notice };
}
