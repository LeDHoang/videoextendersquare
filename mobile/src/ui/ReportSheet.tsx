import { useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { patchCached, useReport, type Report } from '@/api/engagement';
import { SITE_ORIGIN } from '@/config';
import { useSession } from '@/session';
import { Button } from './Button';
import { Field } from './Field';
import { ListRow } from './ListRow';
import { Sheet } from './Sheet';
import { Notice, errorText } from './states';
import { Text } from './Text';

const REASONS: { value: Report['reason']; label: string }[] = [
  { value: 'spam', label: 'Spam or scam' },
  { value: 'harassment', label: 'Harassment or bullying' },
  { value: 'hate', label: 'Hate' },
  { value: 'sexual', label: 'Nudity or sexual content' },
  { value: 'violence', label: 'Violence or threats' },
  { value: 'child_safety', label: 'A child is at risk' },
  { value: 'intimate_image', label: 'An intimate image, shared without consent' },
  { value: 'privacy', label: 'Shares private information' },
  { value: 'impersonation', label: 'Pretends to be someone else' },
  { value: 'illegal', label: 'Something illegal' },
  { value: 'other', label: 'Something else' },
];

type ReportSheetProps = {
  open: boolean;
  onClose: () => void;
  /** What is reported, as in "this reel", "this comment", "@name". */
  subject: string;
  target: Pick<Report, 'target_type' | 'target_id'>;
  /** Its page on the site, such as "/reels/abc": a visitor without an account reports through the support form, with this link. */
  path: string;
  /** Once the sheet has closed after a report. Reels, packs and comments leave the cached lists by themselves. */
  onReported?: () => void;
};

/** Reports a reel, pack, comment, message or person. */
export function ReportSheet({ open, onClose, subject, target, path, onReported }: ReportSheetProps) {
  const router = useRouter();
  const { status } = useSession();
  const report = useReport();
  const [reason, setReason] = useState<Report['reason'] | null>(null);
  const [details, setDetails] = useState('');

  const isVisitor = status === 'signedOut';
  const asked = useRef(false);
  useEffect(() => {
    if (open && isVisitor && !asked.current) {
      onClose();
      router.push({ pathname: '/support', params: { category: 'report_content', link: SITE_ORIGIN + path } });
    }
    asked.current = open;
  }, [open, isVisitor, onClose, router, path]);

  const finish = () => {
    // The person does not want to see it again. After the sheet has closed: it can sit inside the row that goes.
    const { target_type: type, target_id: id } = target;
    if (report.isSuccess && (type === 'post' || type === 'pack' || type === 'comment')) patchCached(type, id, null);
    if (report.isSuccess) onReported?.();
    report.reset();
    setReason(null);
    setDetails('');
  };
  const send = () => {
    if (reason) report.mutate({ ...target, reason, details: details.trim() });
  };

  return (
    <Sheet
      open={open && !isVisitor}
      onClose={onClose}
      onClosed={finish}
      title={`Report ${subject}`}
      footer={
        report.isSuccess ? (
          <Button label="Done" variant="primary" size="lg" onPress={onClose} />
        ) : (
          <Button label="Send report" variant="primary" size="lg" disabled={!reason} loading={report.isPending} onPress={send} />
        )
      }>
      {report.isSuccess ? (
        <View style={{ padding: 16, gap: 8 }}>
          <Text variant="voice">Thanks.</Text>
          <Text color="ink2">A person will review this. We do not tell anyone who reported it.</Text>
        </View>
      ) : (
        <>
          {REASONS.map(({ value, label }) => (
            <ListRow key={value} title={label} checked={reason === value} onPress={() => setReason(value)} />
          ))}
          <View style={{ padding: 16, gap: 14 }}>
            <Field label="Details, if you like" multiline counter maxLength={500} value={details} onChangeText={setDetails} />
            {report.error ? <Notice tone="danger">{errorText(report.error)}</Notice> : null}
          </View>
        </>
      )}
    </Sheet>
  );
}
