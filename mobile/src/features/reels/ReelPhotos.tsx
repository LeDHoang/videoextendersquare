import { Image } from 'expo-image';
import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState } from 'react';
import { FlatList, View } from 'react-native';
import { mediaHeaders } from '@/session/jar';
import { useReduceMotion } from '@/ui';
import { Eye, type Room } from './Eye';
import type { Photo } from './media';
import type { MediaProps } from './ReelVideo';

const TICK_MS = 100;

/** The photos of a post, side by side. Each has an equal share of the time the post stays; a swipe goes to another. */
export function ReelPhotos({ ref, photos, dwellMs, room, clock, active, play, start, ...on }: Omit<MediaProps, 'muted' | 'onInterrupted' | 'onWaiting'> & { photos: Photo[]; dwellMs: number; room: Room }) {
  const list = useRef<FlatList<Photo>>(null);
  const still = useReduceMotion();
  const [ready, setReady] = useState(false);
  const share = dwellMs / 1000 / photos.length;
  const slideNow = () => Math.min(photos.length - 1, Math.floor(clock.time / share));

  const touched = useRef(false);
  /** The time is over and the player goes on to the next reel. */
  const ended = useRef(false);

  const show = (seconds: number, animated: boolean) => {
    const before = slideNow();
    ended.current = false;
    clock.set(seconds, dwellMs / 1000);
    if (slideNow() === before) return;
    touched.current = false;
    list.current?.scrollToIndex({ index: slideNow(), animated: animated && !still });
  };
  useImperativeHandle(ref, () => ({ seek: (seconds) => show(seconds, true) }));

  const begin = useEffectEvent(() => show(active ? start : 0, false));
  useEffect(() => begin(), [active, start]);

  const tick = useEffectEvent(() => {
    if (ended.current) return;
    const next = clock.time + TICK_MS / 1000;
    if (next < dwellMs / 1000) return show(next, true);
    clock.set(dwellMs / 1000, dwellMs / 1000);
    if (on.onEnd()) ended.current = true;
    else show(0, true);
  });
  const running = play && ready;
  useEffect(() => {
    clock.run(running);
    if (!running) return;
    const timer = setInterval(tick, TICK_MS);
    return () => clearInterval(timer);
  }, [clock, running]);

  const page = (photo: Photo, index: number) => (
    <View style={{ ...room, alignItems: 'center', justifyContent: 'center' }}>
      <Eye aspect={photo.aspect} crop={photo.crop} room={room}>
        <Image
          source={{ uri: photo.url, headers: mediaHeaders(photo.url) }}
          contentFit="fill"
          priority={active && index === 0 ? 'high' : 'normal'}
          onLoad={() => {
            if (index > 0) return;
            setReady(true);
            on.onShown();
          }}
          onError={index ? undefined : on.onFailed}
          style={{ position: 'absolute', inset: 0 }}
        />
      </Eye>
    </View>
  );
  if (photos.length === 1) return page(photos[0], 0);
  return (
    <FlatList
      ref={list}
      data={photos}
      keyExtractor={(photo) => photo.url}
      renderItem={({ item, index }) => page(item, index)}
      horizontal
      pagingEnabled
      showsHorizontalScrollIndicator={false}
      getItemLayout={(_, index) => ({ length: room.width, offset: room.width * index, index })}
      initialNumToRender={2}
      windowSize={3}
      onTouchStart={() => {
        touched.current = true;
      }}
      onScroll={({ nativeEvent }) => {
        // Only a finger's scroll sets the time, not the one that follows the time.
        if (!touched.current) return;
        const x = nativeEvent.contentOffset.x / room.width;
        const slide = Math.round(x);
        if (Math.abs(x - slide) >= 0.02 || slide === slideNow()) return;
        ended.current = false;
        clock.set(slide * share, dwellMs / 1000);
      }}
      scrollEventThrottle={16}
      style={{ width: room.width, height: room.height }}
    />
  );
}
