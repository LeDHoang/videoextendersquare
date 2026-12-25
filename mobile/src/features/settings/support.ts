import type { SupportRequest } from '@/api/types';

type Category = {
  value: string;
  label: string;
  /** What to write, under the text field. */
  hint?: string;
  /** Whether the form asks for a link, and whether it goes out without one. */
  link?: 'needed' | 'helps';
};

/** SUPPORT_CATEGORIES in server/routers/support.py. The server has no route that lists them: a new one needs one line here. */
export const CATEGORIES: Category[] = [
  { value: 'account', label: 'Account help' },
  { value: 'report_content', label: 'Report a reel, pack or profile', hint: 'What is wrong with it.', link: 'needed' },
  {
    value: 'intimate_image',
    label: 'Remove an intimate image',
    hint: 'Say who you are, where the image is, and that it was shared without consent. We remove it within 48 hours of a valid request.',
    link: 'helps',
  },
  { value: 'appeal', label: 'Appeal a decision', hint: 'Your username, what was removed or limited, and why you think it was a mistake.', link: 'helps' },
  { value: 'copyright', label: 'Copyright complaint', hint: 'What is yours, where the original is, and how you are linked to it.', link: 'helps' },
  { value: 'privacy', label: 'Privacy or your data' },
  { value: 'bug', label: 'Something does not work', hint: 'What you did, what happened, and which phone you have.' },
  { value: 'other', label: 'Something else' },
];

export const titleOf = ({ subject, category }: SupportRequest) => subject || CATEGORIES.find(({ value }) => value === category)?.label || 'Your request';

const STATUS: Record<string, string> = { open: 'Received', in_progress: 'In progress', closed: 'Closed' };
export const statusOf = ({ status }: SupportRequest) => STATUS[status] ?? status;
