import { DeviceMotion } from 'expo-sensors';
import { heading } from './heading';

export type Direction = ReturnType<typeof heading>;

/** Reports where the back of the phone points, about 60 times a second, until the returned function is called. */
export function watchMotion(onMove: (direction: Direction) => void): () => void {
  // Neither system asks the user before it gives an app the phone's attitude.
  DeviceMotion.setUpdateInterval(16);
  const subscription = DeviceMotion.addListener(({ rotation }) => {
    // Android leaves it out until the sensor has answered.
    if (rotation) onMove(heading(rotation));
  });
  return () => subscription.remove();
}
