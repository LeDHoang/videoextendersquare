import { tNow, useT } from '../../i18n/index.jsx';
import { Button } from './controls.jsx';
import { EmptyState } from './primitives.jsx';

// What to say when a request failed: a 429 means wait, anything else means try again.
export function loadFailedText(error) {
  return error?.status === 429
    ? tNow('common.busy')
    : tNow('common.noAnswer');
}

// A list that could not load. Says so and offers RETRY, so a failure never reads as "nothing here".
export default function LoadFailed({ title, error, onRetry }) {
  const t = useT();
  return (
    <EmptyState title={title} text={loadFailedText(error)}>
      <Button onClick={onRetry}>{t('common.retryCaps')}</Button>
    </EmptyState>
  );
}
