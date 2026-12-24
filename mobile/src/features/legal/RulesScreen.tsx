import { LegalPage } from './LegalPage';
import { rules } from './text';

export function RulesScreen() {
  return <LegalPage title="Community rules" text={rules} />;
}
