import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api/client.js';
import { AuthCheckbox, AuthField, AuthLayout, AuthNotice, PasswordField, PasswordRules, SubmitButton } from '../components/auth/AuthKit.jsx';
import CheckEmailView from '../components/auth/CheckEmailView.jsx';
import { LEGAL } from '../components/legal/LegalKit.jsx';
import Turnstile from '../components/auth/Turnstile.jsx';
import useBotCheck from '../components/auth/useBotCheck.js';
import { useAuth } from '../hooks/AuthContext.jsx';
import {
  DISPLAY_NAME_MAX,
  USERNAME_MAX,
  describePending,
  normalizeUsername,
  readPendingAction,
  safeNext,
  validateEmail,
  validateNewPassword,
  validateUsername,
} from '../utils/authForm.js';
import { replayPendingAction } from '../utils/replayPending.js';
import { adTag } from '../utils/visit.js';
import { richText, useT } from '../i18n/index.jsx';

// The side rail of each tab, in the viewer's language.
function rail(t, mode) {
  const item = (n) => ({ title: t(`auth.${mode}.item${n}.title`), text: t(`auth.${mode}.item${n}.text`) });
  return {
    kicker: t(`auth.${mode}.kicker`),
    headline: [t(`auth.${mode}.headline1`), t(`auth.${mode}.headline2`), t(`auth.${mode}.headline3`)],
    listLabel: t(`auth.${mode}.listLabel`),
    items: [item(1), item(2), item(3)],
  };
}

const EMPTY_FORM = { email: '', username: '', display_name: '', identifier: '', password: '', confirm_age: false, accept_terms: false, website: '' };
// Required on the sign-up form, in the order they appear.
const REGISTER_FIELDS = ['email', 'username', 'password', 'confirm_age', 'accept_terms'];

function validate(mode, form, t) {
  const errors = {};
  if (mode === 'register') {
    const email = validateEmail(form.email);
    const username = validateUsername(form.username);
    const password = validateNewPassword(form.password);
    if (email) errors.email = email;
    if (username) errors.username = username;
    if (password) errors.password = password;
    if (!form.confirm_age) errors.confirm_age = t('auth.ageRequired', { age: LEGAL.minimumAge });
    if (!form.accept_terms) errors.accept_terms = t('auth.termsRequired');
  } else {
    if (!form.identifier.trim()) errors.identifier = t('auth.identifierRequired');
    if (!form.password) errors.password = t('auth.passwordRequired');
  }
  return errors;
}

export default function AuthPage({ mode = 'login' }) {
  const t = useT();
  const isRegister = mode === 'register';
  const { user, loading, login, register } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const next = safeNext(searchParams.get('next') || location.state?.next);
  const [form, setForm] = useState(EMPTY_FORM);
  const [touched, setTouched] = useState({});
  const [serverErrors, setServerErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(null);
  // Sign-in shows the bot check only once the server asks for one (after repeated failures).
  const [botWanted, setBotWanted] = useState(false);
  const bot = useBotCheck(isRegister ? 'signup' : 'login', isRegister || botWanted);
  const [unverifiedHint, setUnverifiedHint] = useState(false);
  const [suspendedHint, setSuspendedHint] = useState(false);
  const fields = useRef({});
  const previousMode = useRef(mode);

  const pendingLabel = useMemo(() => describePending(readPendingAction()), []);
  const errors = useMemo(() => validate(mode, form, t), [mode, form, t]);
  const shownError = (name) => serverErrors[name] || (touched[name] ? errors[name] : '');
  const focusField = (name) => fields.current[name]?.focus();

  useEffect(() => {
    if (!loading && user) navigate(next, { replace: true });
  }, [loading, user, navigate, next]);

  // Switching between sign in and create account keeps this component mounted; start clean.
  useEffect(() => {
    if (previousMode.current === mode) return;
    previousMode.current = mode;
    setForm(EMPTY_FORM);
    setTouched({});
    setServerErrors({});
    setError('');
    setSent(null);
    setUnverifiedHint(false);
    focusField(isRegister ? 'email' : 'identifier');
  }, [mode, isRegister]);

  const update = (key, transform = (value) => value) => (event) => {
    const value = transform(event.target.value);
    setForm((current) => ({ ...current, [key]: value }));
    setServerErrors((current) => (current[key] ? { ...current, [key]: '' } : current));
    if (error) setError('');
  };
  const blur = (key) => () => setTouched((current) => ({ ...current, [key]: true }));
  const bind = (key) => ({
    value: form[key],
    onChange: update(key, key === 'username' ? normalizeUsername : undefined),
    onBlur: blur(key),
    error: shownError(key),
    inputRef: (node) => { fields.current[key] = node; },
  });
  const bindBox = (key) => ({
    checked: form[key],
    onChange: (event) => {
      const { checked } = event.target;
      setForm((current) => ({ ...current, [key]: checked }));
      setTouched((current) => ({ ...current, [key]: true }));
      setServerErrors((current) => (current[key] ? { ...current, [key]: '' } : current));
    },
    error: shownError(key),
    inputRef: (node) => { fields.current[key] = node; },
  });

  const submit = async (event) => {
    event.preventDefault();
    if (busy) return;
    const names = isRegister ? REGISTER_FIELDS : ['identifier', 'password'];
    setTouched((current) => ({ ...current, ...Object.fromEntries(names.map((name) => [name, true])) }));
    const firstInvalid = names.find((name) => errors[name]);
    if (firstInvalid) {
      focusField(firstInvalid);
      return;
    }
    if (bot.needsToken) {
      setError(isRegister ? t('auth.botBeforeCreate') : t('auth.botBeforeSignIn'));
      return;
    }
    const turnstileToken = bot.consume();
    setBusy(true);
    setError('');
    setUnverifiedHint(false);
    setSuspendedHint(false);
    try {
      if (isRegister) {
        const payload = {
          email: form.email.trim(),
          username: form.username,
          display_name: form.display_name.trim(),
          password: form.password,
          confirm_age: form.confirm_age,
          accept_terms: form.accept_terms,
          website: form.website,
        };
        if (turnstileToken) payload.turnstile_token = turnstileToken;
        if (adTag()) payload.source = adTag();
        const result = await register(payload);
        // No session yet: the account is created when the emailed link is opened.
        setSent({ email: payload.email, debugToken: result?.debug_token || '' });
        return;
      } else {
        const credentials = { identifier: form.identifier.trim(), password: form.password };
        if (turnstileToken) credentials.turnstile_token = turnstileToken;
        await login(credentials);
      }
      try {
        await replayPendingAction();
      } catch {
        // The account is authenticated even if the original interaction no longer exists.
      }
      navigate(next, { replace: true });
    } catch (requestError) {
      const field = requestError?.detail?.field;
      const message = requestError?.message || t('auth.unableToContinue');
      if (isRegister && REGISTER_FIELDS.includes(field)) {
        setServerErrors((current) => ({ ...current, [field]: message }));
        focusField(field);
      } else if (!isRegister && requestError?.code === 'BOT_CHECK_FAILED' && !botWanted) {
        setBotWanted(true);
        setError(t('auth.tooManyFailed'));
      } else {
        setError(message);
        if (requestError?.code === 'ACCOUNT_SUSPENDED') setSuspendedHint(true);
        if (requestError?.code === 'INVALID_CREDENTIALS') {
          setUnverifiedHint(true);
          setForm((current) => ({ ...current, password: '' }));
          // The alert already explains it; don't also nag that the emptied field is required.
          setTouched((current) => ({ ...current, password: false }));
          focusField('password');
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const resendVerification = async (email, turnstileToken) => (
    api.post('/api/auth/resend-verification', turnstileToken ? { email, turnstile_token: turnstileToken } : { email })
  );

  const resendFromLogin = async () => {
    const identifier = form.identifier.trim();
    if (!identifier.includes('@')) {
      setError(t('auth.resendNeedsEmail'));
      focusField('identifier');
      return;
    }
    if (bot.needsToken) {
      setError(t('auth.botBeforeResend'));
      return;
    }
    const turnstileToken = bot.consume();
    setBusy(true);
    try {
      const result = await resendVerification(identifier, turnstileToken);
      setSent({ email: identifier, debugToken: result?.debug_token || '' });
    } catch (requestError) {
      if (requestError?.code === 'BOT_CHECK_FAILED' && !botWanted) {
        setBotWanted(true);
        setError(t('auth.botBeforeResend'));
        return;
      }
      setError(requestError?.message || t('auth.resendFailed'));
    } finally {
      setBusy(false);
    }
  };

  const withNext = (path) => path + '?next=' + encodeURIComponent(next);
  const tabs = [
    { to: withNext('/login'), label: t('auth.tabSignIn'), active: !isRegister },
    { to: withNext('/signup'), label: t('auth.tabCreate'), active: isRegister },
  ];

  return (
    <AuthLayout
      rail={rail(t, isRegister ? 'register' : 'login')}
      tabs={tabs}
      title={sent ? t('auth.titleCheckEmail') : isRegister ? t('auth.titleCreate') : t('auth.titleSignIn')}
      intro={sent ? null : isRegister
        ? t('auth.introCreate')
        : t('auth.introSignIn')}
    >
      {sent ? (
        <CheckEmailView
          email={sent.email}
          debugToken={sent.debugToken}
          onResend={(turnstileToken) => resendVerification(sent.email, turnstileToken)}
          onChangeEmail={() => { setSent(null); setError(''); }}
        />
      ) : (
      <>
      {pendingLabel ? (
        <AuthNotice tone="info">{t(isRegister ? 'pending.onceSetUp' : 'pending.onceSignedIn', { action: pendingLabel })}</AuthNotice>
      ) : null}

      <form onSubmit={submit} className="sx-au-form" noValidate>
        {isRegister ? (
          <>
            <AuthField
              label={t('auth.email')}
              type="email"
              autoComplete="email"
              autoCapitalize="none"
              spellCheck={false}
              inputMode="email"
              placeholder="you@example.com"
              {...bind('email')}
            />
            <AuthField
              label={t('auth.username')}
              prefix="@"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={USERNAME_MAX}
              placeholder="your_handle"
              hint={t('auth.usernameHint')}
              suffix={<span className="sx-au-count" aria-hidden="true">{form.username.length}/{USERNAME_MAX}</span>}
              {...bind('username')}
            />
            <AuthField
              label={t('auth.displayName')}
              aside={<span className="sx-au-optional">{t('auth.optional')}</span>}
              autoComplete="name"
              maxLength={DISPLAY_NAME_MAX}
              placeholder={form.username || t('auth.displayNameDefault')}
              value={form.display_name}
              onChange={update('display_name')}
            />
            <PasswordField label={t('auth.password')} autoComplete="new-password" {...bind('password')} />
            <PasswordRules password={form.password} />
            <div className="sx-au-hp" aria-hidden="true">
              <label>
                Website
                <input
                  type="text"
                  name="website"
                  tabIndex={-1}
                  autoComplete="off"
                  value={form.website}
                  onChange={update('website')}
                />
              </label>
            </div>
            <AuthCheckbox {...bindBox('confirm_age')}>{t('auth.ageBox', { age: LEGAL.minimumAge })}</AuthCheckbox>
            <AuthCheckbox {...bindBox('accept_terms')}>
              {richText(t('auth.agree'), {
                terms: <Link className="sx-au-link" to="/terms" target="_blank" rel="noopener">{t('terms.tos')}</Link>,
                privacy: <Link className="sx-au-link" to="/privacy" target="_blank" rel="noopener">{t('terms.privacy')}</Link>,
              })}
            </AuthCheckbox>
          </>
        ) : (
          <>
            <AuthField
              label={t('auth.emailOrUsername')}
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              {...bind('identifier')}
            />
            <PasswordField
              label={t('auth.password')}
              autoComplete="current-password"
              aside={<Link className="sx-au-link" to="/forgot-password">{t('auth.forgot')}</Link>}
              {...bind('password')}
            />
          </>
        )}
        <Turnstile
          {...bot.widget}
          // Only a bot-check prompt goes away with a new token; the widget re-issues one after every attempt.
          onToken={(token) => { bot.widget.onToken(token); if (token && /bot check|verify you are human/i.test(error)) setError(''); }}
        />
        {error ? <AuthNotice tone="err">{error}</AuthNotice> : null}
        {!isRegister && unverifiedHint ? (
          <p className="sx-au-hint">
            {t('auth.unverified')}{' '}
            <button type="button" className="sx-au-link sx-au-linkbtn" onClick={resendFromLogin} disabled={busy}>{t('auth.resend')}</button>
          </p>
        ) : null}
        {!isRegister && suspendedHint ? (
          <p className="sx-au-hint">
            {t('auth.mistake')}{' '}
            <Link className="sx-au-link" to="/support?category=appeal">{t('auth.appeal')}</Link>
          </p>
        ) : null}
        <SubmitButton busy={busy}>{isRegister ? t('auth.submitCreate') : t('auth.submitSignIn')}</SubmitButton>
      </form>

      <div className="sx-au-foot">
        <span>
          {isRegister ? t('auth.haveAccount') : t('auth.newToEcho')}
          <Link className="sx-au-link" to={withNext(isRegister ? '/login' : '/signup')}>
            {isRegister ? t('auth.signIn') : t('auth.createOne')}
          </Link>
        </span>
        <Link className="sx-au-link sx-au-link--quiet" to={next}>{t('auth.continueBrowsing')}</Link>
      </div>
      </>
      )}
    </AuthLayout>
  );
}
