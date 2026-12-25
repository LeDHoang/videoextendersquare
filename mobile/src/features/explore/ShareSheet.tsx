import * as Clipboard from 'expo-clipboard';
import { useEffect, useEffectEvent } from 'react';
import { Platform, Share } from 'react-native';

import { packUrl, profileUrl, reelUrl } from '@/lib/links';
import { useToast } from '@/ui';

const LINKS = { reel: reelUrl, pack: packUrl, profile: profileUrl };

type ShareSheetProps = {
  open: boolean;
  onClose: () => void;
  onClosed?: () => void;
  /** The id of a profile is its username. */
  target: { kind: keyof typeof LINKS; id: string; title: string };
};

/** Stands in for the sheet of `@/features/share`, which has the same props: the phone's own share sheet. */
export function ShareSheet({ open, onClose, onClosed, target }: ShareSheetProps) {
  const toast = useToast();
  const share = useEffectEvent(async () => {
    const link = LINKS[target.kind](target.id);
    try {
      await Share.share(Platform.OS === 'ios' ? { url: link } : { message: link, title: target.title });
    } catch {
      await Clipboard.setStringAsync(link);
      toast('Link copied.');
    }
    onClose();
    onClosed?.();
  });
  useEffect(() => {
    if (open) void share();
  }, [open]);
  return null;
}
