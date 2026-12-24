import { heading } from './heading';
import type { Direction } from './motion';

/** For the web simulation: expo-sensors gives no attitude there. Chromium's sensor override drives this event. */
export function watchMotion(onMove: (direction: Direction) => void): () => void {
  const listen = ({ alpha, beta, gamma }: DeviceOrientationEvent) => {
    if (alpha === null || beta === null || gamma === null) return;
    const rad = Math.PI / 180;
    onMove(heading({ alpha: alpha * rad, beta: beta * rad, gamma: gamma * rad }));
  };
  window.addEventListener('deviceorientation', listen);
  return () => window.removeEventListener('deviceorientation', listen);
}
