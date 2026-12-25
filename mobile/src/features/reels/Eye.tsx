import type { ReactNode } from 'react';
import { View } from 'react-native';
import type { StereoLayout } from '@/api/types';
import { contain } from './media';

export type Room = { width: number; height: number };

/** The picture in its own shape, whole, in the middle of the room. Of a file with two eyes it shows the first. */
export function Eye({ aspect, crop, room, children }: { aspect: number; crop: StereoLayout; room: Room; children: ReactNode }) {
  return (
    <View style={{ ...contain(aspect, room), overflow: 'hidden' }}>
      <View style={{ width: crop === 'sbs' ? '200%' : '100%', height: crop === 'tb' ? '200%' : '100%' }}>{children}</View>
    </View>
  );
}
