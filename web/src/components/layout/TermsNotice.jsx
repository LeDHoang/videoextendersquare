import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/client.js';
import { useAuth } from '../../hooks/AuthContext.jsx';
import { LEGAL } from '../legal/LegalKit.jsx';

/**
 * Terms the person has not accepted yet, or an age they have not confirmed (`terms_notice` from
 * /api/auth/me). It only asks: the page under it, the data download and account deletion keep working.
 */
export default function TermsNotice() {
  const { user, setUser } = useAuth();
  const ageRef = useRef(null);
  const [aged, setAged] = useState(false);
  const [ageMissing, setAgeMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const due = user?.terms_notice;
  if (!due) return null;

  const submit = async (event) => {
    event.preventDefault();
    if (busy) return;
    if (due.confirm_age && !aged) {
      setAgeMissing(true);
      ageRef.current.focus();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api.post('/api/users/me/terms', {
        version: due.version, accept_terms: due.accept_terms, confirm_age: aged,
      });
      // The notice goes away with the button that had focus.
      document.getElementById('main-content')?.focus();
      setUser(result.user);
    } catch (requestError) {
      setError(requestError?.message || 'Could not save this. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const terms = <Link to="/terms">Terms of Service</Link>;
  return (
    <section className="sx-notice-banner sx-terms-notice" aria-label="Terms of Service">
      <form onSubmit={submit} noValidate>
        <p>
          {due.accept_terms
            ? <>You have not accepted the current {terms} and <Link to="/privacy">Privacy Policy</Link> yet. Please read them, then accept.</>
            : <>Please confirm your age. The {terms} say who can use ECHO.</>}
        </p>
        {due.confirm_age ? (
          <div className="sx-au-consent">
            <input
              id="terms-notice-age"
              ref={ageRef}
              type="checkbox"
              checked={aged}
              onChange={(event) => { setAged(event.target.checked); setAgeMissing(false); }}
              aria-invalid={ageMissing ? 'true' : undefined}
              aria-describedby={ageMissing ? 'terms-notice-age-error' : undefined}
            />
            <label htmlFor="terms-notice-age">I am {LEGAL.minimumAge} or older</label>
            {ageMissing ? <p id="terms-notice-age-error" className="sx-au-msg sx-au-msg--err">Tick the box to confirm that you are {LEGAL.minimumAge} or older.</p> : null}
          </div>
        ) : null}
        <button type="submit" className="sx-ps-btn sx-ps-btn--primary" disabled={busy}>
          {busy ? 'Saving…' : due.accept_terms ? 'Accept' : 'Confirm'}
        </button>
        {error ? <p className="sx-ps-feedback sx-ps-feedback--err" role="alert">{error}</p> : null}
      </form>
    </section>
  );
}
