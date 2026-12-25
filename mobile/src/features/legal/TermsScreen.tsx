import { LegalPage } from './LegalPage';
import { terms } from './text';

export function TermsScreen() {
  return <LegalPage title="Terms of Service" text={terms} />;
}
