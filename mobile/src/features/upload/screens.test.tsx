import { fireEvent, render, screen } from '@testing-library/react-native';

import { useSession } from '@/session';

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
jest.mock('./Preview', () => ({ Preview: () => null }));
jest.mock('./queue', () => ({ queue: { post: jest.fn(), setForm: jest.fn(), setView: jest.fn(), hold: jest.fn(), discard: jest.fn() } }));

const show = (posts: UploadPost[], status = 'signedIn') => {
  jest.mocked(useSession).mockReturnValue({ status } as never);
  jest.mocked(useUploads).mockReturnValue({ account: status === 'signedIn' ? 'me' : null, posts, sent: {} });
};
const ready = (over = {}) => uploadFile({ phase: 'ready', result: stage(over) });
const form = { title: 'Night train', caption: '', tags: [], place: '', visibility: 'public' as const };
beforeEach(() => jest.clearAllMocks());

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
  ['Send it again', [uploadFile({ phase: 'failed', problem: 'Try again in an hour.' })]],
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
