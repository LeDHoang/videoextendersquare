import { follow, toLoad } from './paging';

const ids = ['a', 'b', 'c', 'd', 'e'];

describe('the place in the list', () => {
  test('stays on its reel when one above it goes away', () => {
    expect(follow({ index: 2, id: 'c' }, ['b', 'c', 'd'])).toEqual({ index: 1, id: 'c' });
  });
  test('goes to the next reel when its own goes away, and to the last page after the last one', () => {
    expect(follow({ index: 2, id: 'c' }, ['a', 'b', 'd'])).toEqual({ index: 2, id: 'd' });
    expect(follow({ index: 2, id: 'c' }, ['a', 'b'])).toEqual({ index: 2, id: null });
  });
  test('on the last page, the reels that arrive take its place', () => {
    expect(follow({ index: 2, id: null }, ['a', 'b', 'c'])).toEqual({ index: 2, id: 'c' });
  });
});

describe('who holds a player', () => {
  test('first the reel on screen alone, then its neighbours too', () => {
    expect(toLoad([], ids, 2, false, true)).toEqual(['c']);
    expect(toLoad(['c'], ids, 2, true, true)).toEqual(['b', 'c', 'd']);
  });
  test('on the way to the next one the loaded players stay, the far one goes', () => {
    expect(toLoad(['b', 'c', 'd'], ids, 3, false, true)).toEqual(['c', 'd']);
  });
  test('a covered screen keeps one', () => {
    expect(toLoad(['b', 'c', 'd'], ids, 2, true, false)).toEqual(['c']);
  });
  test('never more than three, however fast the thumb', () => {
    let held: string[] = [];
    const many = Array.from({ length: 40 }, (_, n) => `r${n}`);
    for (const index of [0, 1, 2, 5, 9, 9, 8, 30, 31, 39, 40]) {
      for (const settled of [false, true]) {
        held = toLoad(held, many, index, settled, true);
        expect(held.length).toBeLessThanOrEqual(3);
        if (index < 40) expect(held).toContain(many[index]);
      }
    }
  });
});
