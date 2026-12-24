import { Redirect } from 'expo-router';
import type { ComponentType } from 'react';

// Every primitive in every state, for design work and testing. The condition is constant in a build, so a release
// leaves out the screen and what only it uses. EXPO_PUBLIC_GALLERY=1 keeps it, for the browser simulation.
const Gallery: ComponentType | null =
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- an import would put it in every build
  __DEV__ || process.env.EXPO_PUBLIC_GALLERY === '1' ? require('@/features/gallery/GalleryScreen').GalleryScreen : null;

export default Gallery ?? (() => <Redirect href="/" />);
