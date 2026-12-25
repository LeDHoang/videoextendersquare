import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import type { Suggestions } from '@/api/types';

const PAUSE_MS = 250;

/** What matches the typed text, once the typing pauses. The rows of the last text stay until the new ones are here. */
export function useSuggestions(typed: string) {
  const text = typed.trim();
  const [asked, setAsked] = useState(text);
  useEffect(() => {
    const timer = setTimeout(() => setAsked(text), PAUSE_MS);
    return () => clearTimeout(timer);
  }, [text]);
  const query = useQuery<Suggestions>({
    queryKey: ['/api/search/suggestions', { q: asked, limit: 6 }],
    placeholderData: keepPreviousData,
  });
  return { ...query, /** The rows belong to an older text. */ isOld: asked !== text || query.isPlaceholderData };
}
