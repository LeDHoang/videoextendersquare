import { useRouter } from 'expo-router';
import type { ReactElement } from 'react';
import { FlatList, View } from 'react-native';

import type { Pack } from '@/api/types';
import { packItem } from '@/features/explore/feedItems';
import { PackTile } from '@/features/explore/Tile';
import { useTileMenu } from '@/features/explore/useTileMenu';
import { Kicker } from '@/ui';

const WIDTH = 152;

type PackStripProps = {
  title: string;
  packs: Pack[];
  hideCreator?: boolean;
  /** Before the first pack: a key to make one. */
  lead?: ReactElement;
  onEndReached?: () => void;
};

/** Reel Packs side by side, on one line that slides. */
export function PackStrip({ title, packs, hideCreator, lead, onEndReached }: PackStripProps) {
  const router = useRouter();
  const { openMenu, menu } = useTileMenu(hideCreator);
  return (
    <View style={{ gap: 10 }}>
      <Kicker style={{ paddingHorizontal: 16 }}>{title}</Kicker>
      <FlatList
        horizontal
        data={packs}
        keyExtractor={(pack) => pack.id}
        renderItem={({ item }) => (
          <PackTile
            pack={item}
            width={WIDTH}
            height={WIDTH}
            hideCreator={hideCreator}
            onOpen={() => router.push({ pathname: '/packs/[packId]', params: { packId: item.id } })}
            onMenu={() => openMenu(packItem(item))}
          />
        )}
        ListHeaderComponent={lead}
        onEndReached={onEndReached}
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: 16, gap: 10 }}
      />
      {menu}
    </View>
  );
}
