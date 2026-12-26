import { fireEvent, render, screen } from '@testing-library/react-native';

import { useSession } from '@/session';

import { agree, hasAgreed, useBalance, useOffer, useQuote } from './credits';
import { queue } from './queue';
import { stage, uploadFile, uploadPost } from './testing';
import type { UploadPost } from './types';
import { UploadPostScreen } from './UploadPostScreen';
import { UploadScreen } from './UploadScreen';
import { useUploads } from './UploadQueue';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  router: { push: (to: unknown) => mockPush(to), replace: jest.fn(), back: jest.fn(), canGoBack: () => true },
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), canGoBack: () => true }),
  useLocalSearchParams: () => ({ key: 'p1' }),
  useIsFocused: () => false,
}));
jest.mock('@/session', () => ({ useSession: jest.fn() }));
jest.mock('@/api/config', () => ({ useConfig: () => ({ data: undefined }) }));
jest.mock('./UploadQueue', () => ({ useUploads: jest.fn(), useLine: () => 'ok' }));
jest.mock('./pick', () => ({ pick: jest.fn(), markPick: jest.fn() }));
jest.mock('./Preview', () => ({ Preview: () => null, shownOf: () => null }));
jest.mock('./PartBar', () => ({ PartBar: () => null }));
jest.mock('./credits', () => ({ useOffer: jest.fn(), useBalance: jest.fn(), useQuote: jest.fn(), hasAgreed: jest.fn(), agree: jest.fn(async () => {}) }));
jest.mock('./queue', () => ({ queue: { post: jest.fn(), setForm: jest.fn(), setView: jest.fn(), hold: jest.fn(), discard: jest.fn(), make: jest.fn(), original: jest.fn() } }));

const show = (posts: UploadPost[], status = 'signedIn') => {
  jest.mocked(useSession).mockReturnValue({ status } as never);
  jest.mocked(useUploads).mockReturnValue({ account: status === 'signedIn' ? 'me' : null, posts, sent: {} });
};
const ready = (over = {}) => uploadFile({ phase: 'ready', result: stage(over) });
const form = { title: 'Night train', caption: '', tags: [], place: '', visibility: 'public' as const };
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(useOffer).mockReturnValue(null);
});

it('asks a signed-out person to sign in, and offers no picker', async () => {
  show([], 'signedOut');
  await render(<UploadScreen />);
  expect(screen.queryByText('Choose from library')).toBeNull();
  await fireEvent.press(screen.getByText('Sign in'));
  expect(mockPush).toHaveBeenCalledWith('/login');
});

it('names what a row waits for', async () => {
  show([uploadPost({ form, files: [uploadFile({ phase: 'failed', problem: 'ECHO could not read this file.' })] })]);
  await render(<UploadScreen />);
  expect(screen.getByLabelText('Night train. ECHO could not read this file.')).toBeOnTheScreen();
});

describe('Post', () => {
  const press = async (post: UploadPost) => {
    show([post]);
    await render(<UploadPostScreen />);
    await fireEvent.press(screen.getByText('Post'));
  };

  it('goes into the line while the file is still on its way', async () => {
    await press(uploadPost({ form, files: [uploadFile({ phase: 'sending' })] }));
    expect(queue.post).toHaveBeenCalledWith('p1');
  });

  it.each([
    ['a title is missing', uploadPost(), 'A post needs a title.'],
    ['a file did not get through', uploadPost({ form, files: [uploadFile({ phase: 'failed', problem: 'No.' })] }), 'One file did not get through. See above.'],
    ['ECHO is not sure how it plays', uploadPost({ form, files: [ready({ width: 2000, height: 1000, stereo: { candidate: 'sbs', detected: false, method: null } })] }), 'Choose how it plays first.'],
  ])('stops when %s', async (_what, post, words) => {
    await press(post);
    expect(queue.post).not.toHaveBeenCalled();
    expect(screen.getByText(words)).toBeOnTheScreen();
  });

  it('takes a tag that was typed but not entered', async () => {
    show([uploadPost({ form, files: [ready()] })]);
    await render(<UploadPostScreen />);
    await fireEvent.changeText(screen.getByLabelText('Tags'), 'Neon');
    await fireEvent.press(screen.getByText('Post'));
    expect(queue.setForm).toHaveBeenCalledWith('p1', { tags: ['neon'] });
    expect(queue.post).toHaveBeenCalled();
  });
});

it.each([
  ['Try again', [uploadFile({ phase: 'failed', problem: 'Try again in an hour.' })]],
  ['Choose another', [uploadFile({ phase: 'failed', problem: 'Too large.', final: true })]],
  ['Choose another', [uploadFile({ phase: 'gone' })]],
  ['Remove it', [uploadFile({ key: 'a', phase: 'gone' }), ready()]],
])('offers "%s" when that helps', async (label, files) => {
  show([uploadPost({ form, files })]);
  await render(<UploadPostScreen />);
  expect(screen.getByRole('button', { name: label })).toBeOnTheScreen();
});

it('shows a refusal at its field', async () => {
  show([uploadPost({ form, files: [ready()], problem: { field: 'caption', message: 'These words are not allowed.' } })]);
  await render(<UploadPostScreen />);
  expect(screen.getByLabelText('Caption')).toHaveProp('accessibilityHint', 'These words are not allowed.');
});

it('says so when the upload is gone', async () => {
  show([]);
  await render(<UploadPostScreen />);
  expect(screen.getByText('This upload is no longer here.')).toBeOnTheScreen();
});

describe('Extend and Extend+', () => {
  const clip = (over = {}) => uploadPost({ form, files: [uploadFile({ phase: 'ready', result: stage({ width: 1920, height: 1080, duration: 30, ...over }) })] });
  const open = async (post = clip(), { credits = 43, balance = 500 as number | null, extendPlus = true, agreed = true } = {}) => {
    jest.mocked(useOffer).mockReturnValue({ extendPlus, models: {} });
    jest.mocked(useBalance).mockReturnValue(balance);
    jest.mocked(useQuote).mockReturnValue({ data: { quote_id: 'q1', credits }, error: null, isFetching: false } as never);
    jest.mocked(hasAgreed).mockResolvedValue(agreed);
    show([post]);
    await render(<UploadPostScreen />);
  };
  const way = (name: RegExp) => screen.queryByRole('radio', { name });

  it('shows the price and spends it only on the button that names it', async () => {
    await open();
    await fireEvent.press(way(/^Extend\. /)!);
    expect(screen.getByText('Costs 43 credits')).toBeOnTheScreen();
    expect(screen.getByText('You have 500')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Post'));
    expect(screen.getByText('Make the AI version first, or choose Original.')).toBeOnTheScreen();
    expect(queue.make).not.toHaveBeenCalled();
    expect(queue.post).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole('button', { name: 'Extend to 1:1 for 43 credits' }));
    expect(queue.make).toHaveBeenCalledWith('p1', { way: 'extend', shape: '1:1', sharper: false, start: 0, seconds: 15 }, 'q1');
  });

  it('asks before the first file goes to the outside AI service', async () => {
    await open(clip(), { agreed: false });
    await fireEvent.press(way(/^Extend\. /)!);
    await fireEvent.press(screen.getByRole('button', { name: 'Extend to 1:1 for 43 credits' }));
    expect(queue.make).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole('button', { name: 'Send and extend' }));
    expect(agree).toHaveBeenCalledWith('me');
    expect(queue.make).toHaveBeenCalledTimes(1);
  });

  it('spends nothing when the balance is too low, and sells nothing', async () => {
    await open(clip(), { balance: 12 });
    await fireEvent.press(way(/^Extend\+/)!);
    expect(screen.getByText('You do not have enough credits for this. A shorter part costs less.')).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Make it 4K 180° for 43 credits' })).toBeDisabled();
    expect(screen.queryByText(/buy|add credits|\$|website/i)).toBeNull();
  });

  it('waits for the price', async () => {
    await open();
    jest.mocked(useQuote).mockReturnValue({ data: undefined, error: null, isFetching: true } as never);
    await fireEvent.press(way(/^Extend\. /)!);
    expect(screen.getByText('Getting the price')).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Extend to 1:1' })).toBeDisabled();
  });

  it.each([
    ['Extend+ for a photo', uploadPost({ form, files: [uploadFile({ kind: 'image', phase: 'ready', result: stage() })] }), {}, true, false],
    ['Extend+ while the server has it off', clip(), { extendPlus: false }, true, false],
    ['either for a 180° video', clip({ projection: { projection: 'equirect180', method: 'tag' } }), {}, false, false],
    ['either for a 3D video', clip({ stereo: { candidate: 'sbs', detected: true, method: 'pixels' } }), {}, false, false],
    ['either for several photos', uploadPost({ form, files: [ready(), uploadFile({ key: 'f2', kind: 'image', phase: 'ready', result: stage() })] }), {}, false, false],
  ])('does not offer %s', async (_what, post, server, extend, extendPlus) => {
    await open(post, server);
    expect([way(/^Extend\. /) !== null, way(/^Extend\+/) !== null]).toEqual([extend, extendPlus]);
  });

  it('holds the post while the AI version is made', async () => {
    const choice = { way: 'extend' as const, shape: '1:1' as const, sharper: false, start: 0, seconds: 15 };
    await open({ ...clip(), render: { choice, phase: 'working', quoteId: 'q1', asked: true, jobId: 'j1', text: 'AI is extending it', share: 0.4, url: null, problem: null } });
    expect(screen.getByText('AI is extending it')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Post'));
    expect(queue.post).not.toHaveBeenCalled();
    expect(screen.getByText('You can post it when the AI version is made.')).toBeOnTheScreen();
  });
});
