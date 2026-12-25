import { Link } from 'react-router-dom';
import { LEGAL, Section, V } from '../components/legal/LegalKit.jsx';

/*
 * Public page that says how to delete an account. Google Play asks for its address, and it must work
 * signed out. Keep it in step with section 7 of PrivacyPage.jsx and with erase_account in
 * server/routers/account_safety.py.
 */
export default function DeleteAccountPage() {
  return (
    <article className="sx-legal">
      <header className="sx-ps-head">
        <div>
          <h1 className="sx-ps-title">DELETE YOUR ACCOUNT</h1>
          <div className="sx-ps-kicker">How to delete your ECHO account and its data.</div>
        </div>
      </header>

      <Section id="delete-how" title="1. How to delete it">
        <ul>
          <li><strong>In the phone app:</strong> open your profile, then Settings, then Delete account.</li>
          <li><strong>On this site:</strong> open <Link to="/settings/profile">Profile settings</Link> and go to Delete account.</li>
        </ul>
        <p>
          You confirm with your password. If you forgot it, <Link to="/forgot-password">reset it</Link> first. The
          account closes at once, and nobody can bring it back.
        </p>
      </Section>

      <Section id="delete-help" title="2. If you cannot sign in">
        <p>
          <Link to="/support?category=privacy">Send us a request</Link> from the email address of the account and give
          your username. It works without signing in.
        </p>
      </Section>

      <Section id="delete-gone" title="3. What is deleted">
        <ul>
          <li>Your email address, username, password, display name, bio, website and profile picture.</li>
          <li>Your posts, Reel Packs and comments leave ECHO right away. The stored media files are deleted within <V k="mediaPurge" />.</li>
          <li>Your follows, likes, saves, blocks and notices, and the data we used to recommend reels to you.</li>
        </ul>
      </Section>

      <Section id="delete-kept" title="4. What we keep">
        <ul>
          <li>Purchase and credit records, because the law requires us to keep financial records.</li>
          <li>Messages you sent. They are hidden from the people you talked with, and kept for moderation and safety.</li>
          <li>Viewing activity and reports you made, without your account linked to them.</li>
          <li>Backups, until they are deleted on their normal schedule.</li>
        </ul>
        <p>The <Link to="/privacy#privacy-delete">Privacy Policy</Link> has the details.</p>
      </Section>

      <Section id="delete-part" title="5. Delete some data and keep the account">
        <p>
          You can delete single posts, Reel Packs, comments and messages where they are shown. For anything else,{' '}
          <Link to="/support?category=privacy">ask us</Link>. ECHO is for people aged {LEGAL.minimumAge} and over: if a
          younger child has an account, tell us the same way.
        </p>
      </Section>
    </article>
  );
}
