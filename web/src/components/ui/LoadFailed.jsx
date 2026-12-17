import { Button } from './controls.jsx';
import { EmptyState } from './primitives.jsx';

// What to say when a request failed: a 429 means wait, anything else means try again.
export function loadFailedText(error) {
  return error?.status === 429
    ? 'ECHO is busy right now. Wait a moment, then try again.'
    : 'ECHO did not answer. Check your connection, then try again.';
}

// A list that could not load. Says so and offers RETRY, so a failure never reads as "nothing here".
export default function LoadFailed({ title, error, onRetry }) {
  return (
    <EmptyState title={title} text={loadFailedText(error)}>
      <Button onClick={onRetry}>RETRY</Button>
    </EmptyState>
  );
}
