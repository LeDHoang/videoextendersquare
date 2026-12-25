import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api/client.js';
import Turnstile from '../components/auth/Turnstile.jsx';
import SupportInbox from '../components/support/SupportInbox.jsx';
import useBotCheck from '../components/auth/useBotCheck.js';
import FormField from '../components/ui/FormField.jsx';
import { useAuth } from '../hooks/AuthContext.jsx';
import { validateEmail } from '../utils/authForm.js';

/*
 * Public support inbox (POST /api/support). Works signed out on purpose: suspended accounts
 * cannot sign in and still need to appeal. Prefills come from ?category= and ?link=.
 */
export const SUPPORT_CATEGORIES = [
  { value: 'appeal', label: 'Appeal a moderation decision' },
  { value: 'report_content', label: 'Report a post, Reel Pack or profile' },
  { value: 'intimate_image', label: 'Remove an intimate image shared without consent' },
  { value: 'copyright', label: 'Copyright complaint' },
  { value: 'privacy', label: 'Privacy or data request' },
  { value: 'account', label: 'Account help' },
  { value: 'bug', label: 'Bug report' },
  { value: 'other', label: 'Something else' },
];
const SUBJECT_MAX = 120;
const BODY_MAX = 4000;
const LINK_MAX = 500;

export default function SupportPage() {
  const { user } = useAuth();
  const [searchParams] = useSearchParams();
  const initialCategory = SUPPORT_CATEGORIES.some((item) => item.value === searchParams.get('category'))
    ? searchParams.get('category')
    : 'other';
  const [form, setForm] = useState({
    category: initialCategory,
    email: '',
    subject: '',
    body: '',
    link: (searchParams.get('link') || '').slice(0, LINK_MAX),
    website: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldError, setFieldError] = useState({});
  const [sentId, setSentId] = useState('');
  // Signed-out requests email the support inbox, so they need the bot check; signed-in ones don't.
  const bot = useBotCheck('support', !user);

  const isReport = form.category === 'report_content';
  const isIntimate = form.category === 'intimate_image';
  const set = (name) => (event) => {
    setForm((current) => ({ ...current, [name]: event.target.value }));
    setFieldError((current) => ({ ...current, [name]: '' }));
    if (error) setError('');
  };

  const submit = async (event) => {
    event.preventDefault();
    if (busy) return;
    const problems = {};
    if (!user) {
      const emailProblem = validateEmail(form.email);
      if (emailProblem) problems.email = emailProblem;
    }
    if (isReport && !form.link.trim()) problems.link = 'Paste the link to the content.';
    if (!isReport && !form.body.trim() && !(isIntimate && form.link.trim())) problems.body = isIntimate ? 'Paste a link, or say where the image is.' : 'Describe what you need help with.';
    if (Object.keys(problems).length) {
      setFieldError(problems);
      return;
    }
    if (bot.needsToken) {
      setError('Complete the bot check before sending your request.');
      return;
    }
    const turnstileToken = bot.consume();
    setBusy(true);
    setError('');
    try {
      const payload = {
        category: form.category,
        subject: form.subject.trim(),
        body: form.body.trim(),
        link: form.link.trim(),
        website: form.website,
      };
      if (form.email.trim()) payload.email = form.email.trim();
      if (turnstileToken) payload.turnstile_token = turnstileToken;
      const result = await api.post('/api/support', payload);
      setSentId(result?.id || '');
    } catch (requestError) {
      const field = requestError.detail?.field;
      if (field && ['email', 'body', 'link'].includes(field)) setFieldError({ [field]: requestError.message });
      else setError(requestError.message || 'Could not send your request.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="sx-legal sx-support">
      <header className="sx-ps-head">
        <div>
          <h1 className="sx-ps-title">SUPPORT</h1>
          <div className="sx-ps-kicker">APPEALS · REPORTS · ACCOUNT HELP</div>
        </div>
      </header>

      {sentId ? (
        <section className="sx-legal-section" aria-live="polite">
          <h2>Request received</h2>
          <p>Our team reads every request. Keep this reference in case you need to follow up:</p>
          <p className="sx-support-ref"><code data-testid="support-request-id">{sentId}</code></p>
          <p>We reply to the email address you gave{user ? ' or to your account' : ''}. We also email you a receipt with this reference.</p>
          <p><Link to="/reels">Back to ECHO</Link></p>
        </section>
      ) : (
        <form className="sx-ps-form sx-legal-section" onSubmit={submit} noValidate>
          <p>
            Suspended accounts can file an appeal here without signing in. Read the{' '}
            <Link to="/rules">community rules</Link> first if you are unsure why content was removed.
          </p>
          <p>
            For questions about cookies, including the 1-year anonymous viewer cookie, or about your data,
            choose &ldquo;Privacy or data request&rdquo;. The Privacy Policy lists{' '}
            <Link to="/privacy#privacy-cookies">every cookie we set</Link>.
          </p>
          <FormField label="TOPIC" id="support-category">
            <select className="sx-ps-input" value={form.category} onChange={set('category')}>
              {SUPPORT_CATEGORIES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </FormField>
          {isIntimate ? (
            <p>
              For nude or sexual pictures and videos of you, or of someone you may act for, that were shared without
              consent, including ones made or changed by a computer. You need no account. We remove them within
              48 hours of a valid request. Say who you are, where the image is, and that it was shared without consent.
            </p>
          ) : null}
          <FormField label="EMAIL" id="support-email" meta={user ? 'OPTIONAL · SIGNED IN AS @' + user.username : 'REQUIRED · WE REPLY HERE'} error={fieldError.email}>
            <input
              className="sx-ps-input"
              type="email"
              autoComplete="email"
              inputMode="email"
              placeholder="you@example.com"
              value={form.email}
              onChange={set('email')}
            />
          </FormField>
          <FormField label={isReport ? 'LINK TO THE CONTENT' : 'LINK (OPTIONAL)'} id="support-link" meta={isReport ? '/reels/… · /packs/… · /profile/…' : null} error={fieldError.link}>
            <input
              className="sx-ps-input"
              type="text"
              maxLength={LINK_MAX}
              value={form.link}
              onChange={set('link')}
            />
          </FormField>
          <FormField label="SUBJECT" id="support-subject" meta={form.subject.length + ' / ' + SUBJECT_MAX}>
            <input className="sx-ps-input" type="text" maxLength={SUBJECT_MAX} value={form.subject} onChange={set('subject')} />
          </FormField>
          <FormField label="DETAILS" id="support-body" meta={form.body.length + ' / ' + BODY_MAX} error={fieldError.body}>
            <textarea
              className="sx-ps-input sx-ps-textarea"
              rows={7}
              maxLength={BODY_MAX}
              value={form.body}
              onChange={set('body')}
              placeholder={form.category === 'appeal' ? 'Your username, what was removed or limited, and why you think it was a mistake.' : ''}
            />
          </FormField>
          {/* Honeypot: off-screen and hidden from assistive tech; only bots fill it. */}
          <div className="sx-support-trap" aria-hidden="true">
            <label htmlFor="support-website">Website</label>
            <input id="support-website" name="website" type="text" tabIndex={-1} autoComplete="off" value={form.website} onChange={set('website')} />
          </div>
          <Turnstile {...bot.widget} onToken={(token) => { bot.widget.onToken(token); if (token && error) setError(''); }} />
          {error ? <div className="sx-ps-feedback sx-ps-feedback--err" role="alert">{error}</div> : null}
          <div className="sx-ps-actions">
            <button type="submit" className="sx-ps-btn sx-ps-btn--primary" disabled={busy}>{busy ? 'SENDING…' : 'SEND REQUEST'}</button>
          </div>
        </form>
      )}
      {user ? <SupportInbox /> : null}
    </article>
  );
}
