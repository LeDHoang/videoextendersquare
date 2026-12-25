import { useLayoutEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api/client.js';
import { AuthLayout, AuthNotice, StatusGlyph } from '../components/auth/AuthKit.jsx';
import { useAuth } from '../hooks/AuthContext.jsx';

const RAIL = {
  kicker: 'CHANGE EMAIL',
  headline: ['SAME PROFILE,', 'NEW', 'ADDRESS.'],
  listLabel: 'Email change steps',
  items: [
    { title: 'ASK IN SETTINGS', text: 'Enter the new address and your password.' },
    { title: 'CONFIRM IT HERE', text: 'The link works once and expires after 1 hour.' },
    { title: 'SIGN IN WITH IT', text: 'Your password and your devices stay as they are.' },
  ],
};

// The link in the email lands here. It needs a press: some mail scanners open every link and run the page.
export default function ConfirmEmailPage() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token') || '';
  const { user, refresh } = useAuth();
  const [state, setState] = useState(token ? 'ready' : 'invalid');
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const pressed = useRef(false);
  const outcome = useRef(null);

  // The button that had focus is gone; the outcome takes it.
  useLayoutEffect(() => {
    if (pressed.current) outcome.current?.focus();
  }, [state]);

  const confirm = async () => {
    pressed.current = true;
    setState('busy');
    setError('');
    try {
      const result = await api.post('/api/auth/confirm-email-change', { token });
      setEmail(result.email);
      setState('done');
      if (user) refresh();
    } catch (requestError) {
      if (requestError?.code === 'INVALID_EMAIL_CHANGE_TOKEN') {
        setState('invalid');
        return;
      }
      setError(requestError?.message || 'Could not confirm the address. Try again.');
      setState('ready');
    }
  };

  const title = state === 'done' ? 'EMAIL CHANGED' : state === 'invalid' ? 'LINK EXPIRED' : 'CONFIRM NEW EMAIL';
  return (
    <AuthLayout rail={{ ...RAIL, activeIndex: state === 'done' ? 2 : 1 }} title={title}>
      {state === 'done' ? (
        <div className="sx-au-state" role="status" tabIndex={-1} ref={outcome}>
          <StatusGlyph kind="check" />
          <p className="sx-au-state-lead">Your account now uses {email}. Sign in and reset your password with this address from now on.</p>
          <div className="sx-au-actions">
            {user
              ? <Link className="sx-au-submit sx-au-submit--link" to="/settings/profile">BACK TO SETTINGS</Link>
              : <Link className="sx-au-submit sx-au-submit--link" to="/login">SIGN IN</Link>}
          </div>
        </div>
      ) : state === 'invalid' ? (
        <div className="sx-au-state" tabIndex={-1} ref={outcome}>
          <StatusGlyph kind="alert" />
          <p className="sx-au-state-lead">This link is invalid, already used or expired. Settings shows the address your account uses now. You can ask for a new link there.</p>
          <div className="sx-au-actions">
            <Link className="sx-au-submit sx-au-submit--link" to="/settings/profile">GO TO SETTINGS</Link>
          </div>
        </div>
      ) : (
        <div className="sx-au-state">
          <StatusGlyph kind="mail" />
          <p className="sx-au-state-lead">Use this email address for your ECHO account from now on?</p>
          {error ? <AuthNotice tone="err">{error}</AuthNotice> : null}
          <div className="sx-au-actions">
            <button type="button" className="sx-au-submit" disabled={state === 'busy'} onClick={confirm}>
              {state === 'busy' ? 'CONFIRMING…' : 'CONFIRM NEW EMAIL'}
            </button>
          </div>
        </div>
      )}
    </AuthLayout>
  );
}
