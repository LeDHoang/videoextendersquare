import { Link } from 'react-router-dom';
import { LEGAL, Section, V } from '../components/legal/LegalKit.jsx';

/*
 * Public child safety standards. Google Play asks social apps for this address. Say only what ECHO
 * does today (docs/moderation-runbook.md); the owner's contact comes from components/legal/LegalKit.jsx.
 */
export default function ChildSafetyPage() {
  return (
    <article className="sx-legal">
      <header className="sx-ps-head">
        <div>
          <h1 className="sx-ps-title">CHILD SAFETY</h1>
          <div className="sx-ps-kicker">ECHO’s standards against child sexual abuse and exploitation.</div>
        </div>
      </header>

      <Section id="child-rules" title="1. What is not allowed">
        <p>
          ECHO does not allow child sexual abuse and exploitation in any form. This covers the website and the phone
          app, public posts and private messages, and real, drawn, edited and computer-made content:
        </p>
        <ul>
          <li>child sexual abuse material, or any sexualised content involving minors;</li>
          <li>grooming: building a relationship with a child in order to exploit them;</li>
          <li>sextortion, trafficking, or asking a child for sexual content or a sexual meeting;</li>
          <li>content that praises, explains or offers any of this.</li>
        </ul>
        <p>People under {LEGAL.minimumAge} may not have an account.</p>
      </Section>

      <Section id="child-report" title="2. How to report it">
        <ul>
          <li><strong>In ECHO:</strong> choose Report on a post, Reel Pack, comment, message or profile, then the reason about child safety.</li>
          <li><strong>Without an account:</strong> <Link to="/support?category=report_content">send us the link</Link>.</li>
          <li><strong>If a child is in danger now,</strong> call your local police or emergency number first.</li>
        </ul>
      </Section>

      <Section id="child-action" title="3. What we do">
        <p>
          Child safety reports alert our staff at once and come first in the queue. When a report is right, we remove
          the content, close the account, and report it to the authorities.
        </p>
      </Section>

      <Section id="child-contact" title="4. Contact">
        <p>
          For questions about child safety on ECHO, also from authorities and other organisations, email{' '}
          <V k="contactEmail" />. The <Link to="/rules">community rules</Link> apply to everyone.
        </p>
      </Section>
    </article>
  );
}
