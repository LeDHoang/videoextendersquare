import { useQuery } from '@tanstack/react-query';
import { queryClient } from '@/api/query';
import type { FeedPage, Reel, ReelsPage } from '@/api/types';

/** One reel by its post id: from the feed that led here, else from the server. */
export function useReel(postId: string) {
  return useQuery({
    queryKey: ['/api/reels', { post: postId, limit: 1 }],
    select: (page: Pick<ReelsPage, 'videos'>) => page.videos[0] as Reel | undefined,
    initialData: () => {
      const reel = inFeed(postId);
      return reel && { videos: [reel] };
    },
  });
}

function inFeed(postId: string): Reel | undefined {
  const feeds = queryClient.getQueriesData<{ pages: FeedPage[] }>({ queryKey: ['/api/reels/feed'] });
  for (const [, feed] of feeds) {
    for (const page of feed?.pages ?? []) {
      const reel = page.items.find((item) => item.post_id === postId);
      if (reel) return reel;
    }
  }
}
