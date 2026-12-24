import { LOOK_PAGE } from './generated';
import type { LookMedia } from '../types';

export type LookConfig = LookMedia & { start: number; muted: boolean; paused: boolean; still: boolean };

/** The page for one post. The post's values sit in a JSON block, where `<` could end it early. */
export function lookPage(config: LookConfig): string {
  return LOOK_PAGE.replace('__CONFIG__', () => JSON.stringify(config).replace(/</g, '\\u003c'));
}
