import { addTags, captionTags, emptyForm, groupProblem } from './form';

describe('captionTags', () => {
  const form = (caption: string, tags: string[] = []) => ({ ...emptyForm(), caption, tags });

  it('finds the hashtags once each, in lower case', () => {
    expect(captionTags(form('Dusk #Neon #rain, #neon'))).toEqual(['neon', 'rain']);
  });

  it('fills only the places the typed tags leave free, and does not repeat one', () => {
    expect(captionTags(form('#a #b #c #d', ['x', 'a', 'y']))).toEqual(['b', 'c']);
    expect(captionTags(form('#a', ['1', '2', '3', '4', '5']))).toEqual([]);
  });
});

describe('addTags', () => {
  it('cleans what was typed as the server does', () => {
    expect(addTags(['one'], ' #Night Walk, one ,')).toEqual({ tags: ['one', 'night_walk'], error: null });
  });

  it('refuses a sixth tag and other letters, and keeps the good ones', () => {
    expect(addTags(['1', '2', '3', '4'], 'five,six')).toEqual({ tags: ['1', '2', '3', '4', 'five'], error: 'At most 5 tags.' });
    expect(addTags([], 'ok,caf\u00e9')).toEqual({ tags: ['ok'], error: 'Tags use 1 to 30 letters, numbers or _.' });
    expect(addTags([], 'x'.repeat(31)).error).toBeTruthy();
  });
});

describe('groupProblem', () => {
  it('lets ten photos or one video into a post, never both', () => {
    expect(groupProblem([], 'video')).toBeNull();
    expect(groupProblem(['image'], 'image')).toBeNull();
    expect(groupProblem(['image'], 'video')).toMatch(/cannot share/);
    expect(groupProblem(['video'], 'video')).toMatch(/on its own/);
    expect(groupProblem(Array(10).fill('image'), 'image')).toMatch(/at most 10/);
  });
});
