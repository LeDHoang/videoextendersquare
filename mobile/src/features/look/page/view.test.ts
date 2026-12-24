import LookAngles from './view';

const { createLook } = LookAngles;
const PORTRAIT = 390 / 844;

function look(options = {}) {
  const made = createLook({ projection: 'equirect360', still: false, ...options });
  made.fit(PORTRAIT);
  return made;
}
const run = (made: ReturnType<typeof look>, ms: number) => {
  for (let i = 0; i < ms; i += 16) made.step(16);
};

test('it drifts until the first touch', () => {
  const view = look();
  run(view, 1000);
  expect(view.at().lon).toBeCloseTo(2.2, 1);
  view.hold();
  const { lon } = view.at();
  view.release(0);
  run(view, 1000);
  expect(view.at().lon).toBe(lon);
});

test('it stands still when the system asks for less motion', () => {
  const view = look({ still: true });
  run(view, 1000);
  view.hold();
  for (let i = 0; i < 6; i += 1) view.drag(-30, 0, 844, i * 16);
  view.release(80);
  const { lon } = view.at();
  run(view, 1000);
  expect(view.at().lon).toBe(lon);
  view.recentre();
  expect(view.at()).toMatchObject({ lon: 0, lat: 0 });
});

test('a drag moves the picture with the finger', () => {
  const view = look();
  view.hold();
  view.drag(-84.4, 84.4, 844, 0); // a tenth of the screen's height, left and down
  expect(view.at().lon).toBeCloseTo(7.5);
  expect(view.at().lat).toBeCloseTo(7.5);
});

test('a half sphere never shows past its edge, and a finger that pushed on gets no dead way back', () => {
  const view = look({ projection: 'equirect180' });
  view.hold();
  view.drag(-5000, 0, 844, 0);
  const edge = view.at().lon;
  // The picture ends 90 degrees to the side; half the screen is 19.5 degrees wide.
  expect(edge).toBeCloseTo(90 - 19.52, 1);
  view.drag(84.4, 0, 844, 16);
  expect(view.at().lon).toBeCloseTo(edge - 7.5);
});

test('the drift turns back at the edge of a half sphere', () => {
  const view = look({ projection: 'equirect180' });
  let most = 0;
  for (let i = 0; i < 60 * 60; i += 1) {
    view.step(16);
    most = Math.max(most, view.at().lon);
  }
  expect(most).toBeLessThan(71);
  expect(view.at().lon).toBeLessThan(most - 10);
});

test('a flick glides on and stops', () => {
  const view = look();
  view.hold();
  for (let i = 0; i < 6; i += 1) view.drag(-30, 0, 844, i * 16);
  const { lon } = view.at();
  view.release(80);
  run(view, 3000);
  const end = view.at().lon;
  expect(end).toBeGreaterThan(lon + 20);
  expect(view.step(16)).toBe(false);
  view.hold();
  view.drag(-30, 0, 844, 4000);
  view.release(4200); // the finger rested before it left
  expect(view.step(16)).toBe(false);
});

test('a pinch keeps its limits', () => {
  const view = look();
  view.pinch(2);
  expect(view.at().fov).toBe(37.5);
  view.pinch(4);
  expect(view.at().fov).toBe(30);
  view.pinch(0.01);
  expect(view.at().fov).toBe(100);
});

test('the phone turns the view from where it stood, across north, and lets go without a jump', () => {
  const view = look();
  view.hold();
  view.drag(-84.4, 0, 844, 0);
  view.release(1000);
  view.phone({ yaw: 179, pitch: -20 });
  run(view, 500);
  expect(view.at().lon).toBeCloseTo(7.5);
  view.phone({ yaw: -171, pitch: 10 });
  run(view, 500);
  expect(view.at().lon).toBeCloseTo(17.5, 1);
  expect(view.at().lat).toBeCloseTo(30, 1);
  view.phone(null);
  expect(view.at().lon).toBeCloseTo(17.5, 1);
});

test('recentre goes to the middle by the short way, and the phone goes on from there', () => {
  const view = look();
  view.phone({ yaw: 0, pitch: 0 });
  view.hold();
  view.drag(-844 * 4.4, 0, 844, 0); // 330 degrees round
  view.release(1000);
  view.phone({ yaw: 40, pitch: 0 });
  run(view, 500);
  view.recentre();
  run(view, 16);
  expect(Math.abs(view.at().lon)).toBeLessThan(11);
  run(view, 2000);
  expect(view.at().lon).toBeCloseTo(0);
  view.phone({ yaw: 45, pitch: 0 });
  run(view, 500);
  expect(view.at().lon).toBeCloseTo(5, 1);
});
