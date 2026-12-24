import { EmptyState } from './states';
import { Header } from './Header';
import { Screen } from './Screen';

/** Stands in for a screen its feature has not built yet. */
export function Placeholder({ title }: { title: string }) {
  return (
    <Screen header={<Header title={title} />}>
      <EmptyState title="Not in print yet." />
    </Screen>
  );
}
