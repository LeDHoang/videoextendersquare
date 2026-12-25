import { useEffect, useEffectEvent } from 'react';
import { Share } from 'react-native';

import { packUrl, reelUrl } from '@/lib/links';

type ShareSheetProps = {
  open: boolean;
  onClose: () => void;
  onClosed?: () => void;
  target: { kind: 'reel' | 'pack'; id: string; title: string };
};

/** Stands in for the share sheet that comes with messaging: opens the phone's own. */
export function ShareSheet({ open, onClose, onClosed, target }: ShareSheetProps) {
  const share = useEffectEvent(() => {
    const url = (target.kind === 'reel' ? reelUrl : packUrl)(target.id);
    Share.share({ message: `${target.title} ${url}` })
      .catch(() => {})
      .finally(() => {
        onClose();
        onClosed?.();
      });
  });
  useEffect(() => {
    if (open) share();
  }, [open]);
  return null;
}
