import { heading } from './heading';

const RAD = Math.PI / 180;
const of = (alpha: number, beta: number, gamma: number) => {
  const { yaw, pitch } = heading({ alpha: alpha * RAD, beta: beta * RAD, gamma: gamma * RAD });
  return [Math.round(yaw) + 0, Math.round(pitch) + 0];
};

test('an upright phone looks at the horizon', () => {
  expect(of(0, 90, 0)).toEqual([0, 0]);
});

test('turning right raises the yaw', () => {
  // Seen from above the phone turns clockwise, against alpha.
  expect(of(-30, 90, 0)).toEqual([30, 0]);
  expect(of(90, 90, 0)).toEqual([-90, 0]);
});

test('tipping the top edge back looks up, and down the other way', () => {
  expect(of(0, 70, 0)).toEqual([0, -20]);
  // Past upright the sensor flips: the same attitude as beta 120, alpha 0, gamma 0.
  expect(of(180, 60, 180)).toEqual([0, 30]);
});

test('flat on a table the top edge gives the direction', () => {
  expect(of(0, 0, 0)).toEqual([0, -90]);
  expect(of(-45, 0, 0)).toEqual([45, -90]);
});

test('a roll changes nothing', () => {
  // Held upright and turned a quarter to the left like a picture frame.
  expect(of(90, 0, -90)).toEqual([0, 0]);
});
