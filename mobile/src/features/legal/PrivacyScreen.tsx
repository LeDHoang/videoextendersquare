import { LegalPage } from './LegalPage';
import { privacy } from './text';

export function PrivacyScreen() {
  return <LegalPage title="Privacy Policy" text={privacy} />;
}
