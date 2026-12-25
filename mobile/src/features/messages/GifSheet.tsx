import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Image } from 'expo-image';
import { useState } from 'react';
import { Pressable, View } from 'react-native';

import { useTheme } from '@/theme';
import { ErrorState, Loading, SearchField, Sheet, Text } from '@/ui';

import { useSettled } from './people';
import type { MessageBody } from './types';

type Gif = { id: string; title: string; url: string; preview_url: string };

type GifSheetProps = { open: boolean; onClose: () => void; onChoose: (body: MessageBody) => void };

export function GifSheet({ open, onClose, onChoose }: GifSheetProps) {
  const { color, radius } = useTheme();
  const [search, setSearch] = useState('');
  const q = useSettled(search.trim());
  const found = useQuery<{ results: Gif[]; attribution: string }>({
    queryKey: ['/api/messages/gifs/search', { q, limit: 20 }],
    enabled: q !== '',
    placeholderData: keepPreviousData,
  });

  return (
    <Sheet open={open} onClose={onClose} onClosed={() => setSearch('')} tall title="GIFs">
      <View style={{ padding: 16, gap: 14 }}>
        <SearchField label="Search GIFs" placeholder="Search GIFs" autoFocus value={search} onChangeText={setSearch} />
        {!q ? null : found.data ? (
          <>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {found.data.results.map((gif) => (
                <Pressable
                  key={gif.id}
                  accessibilityRole="button"
                  accessibilityLabel={`Send ${gif.title}`}
                  onPress={() => {
                    onChoose({ kind: 'gif', gif_url: gif.url, gif_preview_url: gif.preview_url, gif_title: gif.title });
                    onClose();
                  }}
                  style={({ pressed }) => ({ width: '48%', flexGrow: 1, height: 120, borderRadius: radius.sm, overflow: 'hidden', backgroundColor: color.surface2, opacity: pressed ? 0.7 : 1 })}>
                  <Image source={gif.preview_url} contentFit="cover" style={{ flex: 1 }} />
                </Pressable>
              ))}
            </View>
            <Text variant="small" color="ink3">{found.data.results.length ? found.data.attribution : 'No GIFs for that.'}</Text>
          </>
        ) : found.error ? (
          <ErrorState title="No GIFs came back." error={found.error} onRetry={() => void found.refetch()} />
        ) : (
          <Loading label="Looking for GIFs" />
        )}
      </View>
    </Sheet>
  );
}
