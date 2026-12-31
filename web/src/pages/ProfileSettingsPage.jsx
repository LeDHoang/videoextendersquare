import { useCallback, useEffect, useLayoutEffect, useId, useRef, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { api } from '../api/client.js';
import { PasswordMeter } from '../components/auth/AuthKit.jsx';
import { EditIcon } from '../components/icons/index.jsx';
import Dialog from '../components/ui/Dialog.jsx';
import FormField from '../components/ui/FormField.jsx';
import IconButton from '../components/ui/IconButton.jsx';
import RichText from '../components/ui/RichText.jsx';
import { SectionSkeleton } from '../components/ui/Skeleton.jsx';
import { useToast } from '../components/ui/Toast.jsx';
import { useAuth } from '../hooks/AuthContext.jsx';
import { useWallet } from '../hooks/WalletContext.jsx';
import { PASSWORD_MAX, PASSWORD_MIN } from '../utils/authForm.js';
import { formatStorage } from '../utils/bytes.js';
import { hardRedirect } from '../utils/hardRedirect.js';
import { tokenizeRichText } from '../utils/richText.js';
import { richText, useT } from '../i18n/index.jsx';
import { formatDateTime } from '../i18n/format.js';

const BIO_MAX = 150;

// Translation keys (web/src/i18n) for the server's error codes.
const AVATAR_ERRORS = {
  AVATAR_TOO_LARGE: 'settings.avatarTooLarge',
  AVATAR_DIMENSIONS_TOO_LARGE: 'settings.avatarTooManyPixels',
  INVALID_AVATAR: 'settings.avatarInvalid',
};

const BLOCK_ERRORS = {
  SELF_BLOCK: 'settings.selfBlock',
  USER_NOT_FOUND: 'settings.noSuchHandle',
};

function Panel({ title, tone, status, children, id }) {
  const titleId = useId();
  return (
    <section className={'sx-ps-panel' + (tone ? ' sx-ps-panel--' + tone : '')} aria-labelledby={titleId} id={id}>
      <header className="sx-ps-panel-head">
        <h2 id={titleId}>{title}</h2>
        {status ? <span className={'sx-ps-panel-note sx-ps-panel-note--' + (status.tone || 'muted')}>{status.text}</span> : null}
      </header>
      {children}
    </section>
  );
}

// Password input with a SHOW/HIDE toggle; `name` makes the toggle's label specific ("Show new password").
function PasswordInput({ name, ...inputProps }) {
  const t = useT();
  const [shown, setShown] = useState(false);
  return (
    <div className="sx-ps-inline">
      <input className="sx-ps-input" type={shown ? 'text' : 'password'} {...inputProps} />
      <button
        type="button"
        className="sx-ps-btn sx-ps-btn--small sx-ps-btn--quiet"
        aria-pressed={shown}
        aria-label={t(shown ? 'settings.hideField' : 'settings.showField', { name })}
        onClick={() => setShown((value) => !value)}
      >
        {shown ? t('settings.hide') : t('settings.show')}
      </button>
    </div>
  );
}

// Errors stay next to what failed; success is a toast.
function Feedback({ state }) {
  if (!state) return null;
  return <div className="sx-ps-feedback sx-ps-feedback--err" role="alert">{state.text}</div>;
}

function Check({ pass, children, advisory = false }) {
  const t = useT();
  return (
    <li className={'sx-ps-check' + (pass ? ' sx-ps-check--pass' : '')}>
      <span aria-hidden="true">{pass ? '✓' : '○'}</span>
      <span>{children}{advisory ? <em> {t('settings.recommended')}</em> : null}</span>
    </li>
  );
}

const EMPTY_EMAIL = { new_email: '', current_password: '' };

// The address changes only when the link sent to the new one is opened (server/routers/account_security.py).
function EmailPanel({ email }) {
  const t = useT();
  const [waiting, setWaiting] = useState('');
  const [form, setForm] = useState(EMPTY_EMAIL);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const noteRef = useRef(null);
  const inputRef = useRef(null);
  // Set after a press, so focus moves with the form it was in; never on the first load.
  const moved = useRef(false);

  useEffect(() => {
    api.get('/api/users/me/email-change').then((result) => setWaiting(result.pending_email || '')).catch(() => {});
  }, []);

  useLayoutEffect(() => {
    if (moved.current) (waiting ? noteRef : inputRef).current?.focus();
  }, [waiting]);

  const send = async (work) => {
    setBusy(true);
    setError(null);
    try {
      const result = await work();
      moved.current = true;
      setForm(EMPTY_EMAIL);
      setWaiting(result.pending_email || '');
    } catch (requestError) {
      setError({ field: requestError.detail?.field, text: requestError.message || t('settings.emailFailed') });
    } finally {
      setBusy(false);
    }
  };
  const fieldError = (name) => (error?.field === name ? error.text : undefined);
  const edit = (key) => (event) => { setForm({ ...form, [key]: event.target.value }); setError(null); };
  const ready = form.new_email.trim() && form.current_password;

  return (
    <Panel title={t('settings.email')}>
      <p className="sx-ps-hint sx-ps-email">{richText(t('settings.yourEmail'), { email: <strong>{email}</strong> })}</p>
      {waiting ? (
        <div className="sx-ps-form">
          <p className="sx-ps-hint" role="status" tabIndex={-1} ref={noteRef}>
            {richText(t('settings.emailSent'), { email: <strong>{waiting}</strong> })}
          </p>
          <button type="button" className="sx-ps-btn sx-ps-btn--block" disabled={busy} onClick={() => send(() => api.delete('/api/users/me/email-change'))}>{t('settings.cancelChange')}</button>
        </div>
      ) : (
        <form
          className="sx-ps-form"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (ready) send(() => api.post('/api/users/me/email-change', { new_email: form.new_email.trim(), current_password: form.current_password }));
          }}
        >
          <FormField label={t('settings.newEmail')} id="ps-new-email" error={fieldError('new_email')}>
            <input ref={inputRef} className="sx-ps-input" type="email" autoComplete="email" autoCapitalize="none" spellCheck={false} placeholder="you@example.com" value={form.new_email} onChange={edit('new_email')} />
          </FormField>
          <FormField label={t('settings.yourPassword')} id="ps-email-password" error={fieldError('current_password')}>
            {(field) => <PasswordInput {...field} name={t('settings.yourPasswordName')} autoComplete="current-password" placeholder="••••••••••••" value={form.current_password} onChange={edit('current_password')} />}
          </FormField>
          <button type="submit" className="sx-ps-btn sx-ps-btn--block" disabled={busy || !ready}>{busy ? t('settings.sending') : t('settings.changeEmail')}</button>
        </form>
      )}
      {error && !['new_email', 'current_password'].includes(error.field) ? <Feedback state={error} /> : null}
    </Panel>
  );
}

const shortTime = (value) => formatDateTime(value, { dateStyle: 'medium', timeStyle: 'short' });

function DevicesPanel() {
  const t = useT();
  const toast = useToast();
  const [devices, setDevices] = useState(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const listRef = useRef(null);

  const load = useCallback(() => {
    setFailed(false);
    api.get('/api/users/me/sessions').then((result) => setDevices(result.sessions || [])).catch(() => setFailed(true));
  }, []);
  useEffect(load, [load]);

  const signOut = async (path, keep, message) => {
    setBusy(true);
    setError(null);
    try {
      await api.delete(path).catch((requestError) => {
        if (requestError.code !== 'SESSION_NOT_FOUND') throw requestError;
      });
      setDevices((current) => current.filter(keep));
      // The button that was pressed goes away with its row.
      listRef.current?.focus();
      toast(message);
    } catch (requestError) {
      setError({ text: requestError.message || t('settings.signOutFailed') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title={t('settings.devices')}>
      {failed ? (
        <p className="sx-ps-hint" role="alert">
          {t('settings.devicesFailed')}{' '}
          <button type="button" className="sx-ps-btn sx-ps-btn--small sx-ps-btn--quiet" onClick={load}>{t('settings.retry')}</button>
        </p>
      ) : !devices ? <p className="sx-ps-hint">{t('settings.loading')}</p> : (
        <div className="sx-ps-form">
          <ul className="sx-ps-rows sx-ps-devices" aria-label={t('settings.devices')} tabIndex={-1} ref={listRef}>
            {devices.map((device) => (
              <li key={device.id} className="sx-ps-row">
                <span>
                  <strong>{device.device}</strong>
                  <small id={'ps-device-' + device.id}>{device.current ? t('settings.thisDevice') : t('settings.lastUsed', { time: shortTime(device.last_used_at) })}</small>
                </span>
                {device.current ? null : (
                  <button
                    type="button"
                    className="sx-ps-btn"
                    aria-label={t('settings.signOutDevice', { device: device.device })}
                    aria-describedby={'ps-device-' + device.id}
                    disabled={busy}
                    onClick={() => signOut('/api/users/me/sessions/' + device.id, (row) => row.id !== device.id, t('settings.deviceSignedOut', { device: device.device }))}
                  >
                    {t('settings.signOut')}
                  </button>
                )}
              </li>
            ))}
          </ul>
          {devices.some((device) => !device.current) ? (
            <button type="button" className="sx-ps-btn sx-ps-btn--block" disabled={busy} onClick={() => signOut('/api/users/me/sessions', (row) => row.current, t('settings.othersSignedOut'))}>
              {t('settings.signOutOthers')}
            </button>
          ) : null}
          <p className="sx-ps-hint">{t('settings.unknownDevice')}</p>
          <Feedback state={error} />
        </div>
      )}
    </Panel>
  );
}

function PersonalizationPanel() {
  const t = useT();
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState(null);

  const clear = async () => {
    setAsking(false);
    setBusy(true);
    setStatus(null);
    try {
      await api.delete('/api/users/me/personalization');
      toast(t('settings.personalizationCleared'));
    } catch (requestError) {
      setStatus({
        text: requestError.status === 429
          ? t('settings.clearedTooOften')
          : requestError.message || t('settings.clearFailed'),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title={t('settings.personalization')}>
      <div className="sx-ps-form">
        <p className="sx-ps-hint">{t('settings.personalizationHint')}</p>
        <button type="button" className="sx-ps-btn sx-ps-btn--block" disabled={busy} onClick={() => setAsking(true)}>
          {busy ? t('settings.clearing') : t('settings.clearPersonalization')}
        </button>
        <Feedback state={status} />
      </div>
      {asking ? (
        <Dialog className="sx-modal-backdrop" role="alertdialog" aria-labelledby="ps-clear-title" aria-describedby="ps-clear-text" onClose={() => setAsking(false)}>
          <section className="sx-people-dialog">
            <div className="sx-people-dialog-head">
              <strong id="ps-clear-title">{t('settings.clearTitle')}</strong>
              <IconButton variant="plain" label={t('settings.close')} data-dialog-close onClick={() => setAsking(false)}>×</IconButton>
            </div>
            <div className="sx-post-editor-fields">
              <div id="ps-clear-text" className="sx-ps-form">
                <p className="sx-ps-hint">
                  {t('settings.clearText1')}
                </p>
                <p className="sx-ps-hint">
                  {t('settings.clearText2')}
                </p>
              </div>
              <button type="button" className="sx-ps-btn sx-ps-btn--block" data-autofocus onClick={() => setAsking(false)}>{t('settings.keepIt')}</button>
              <button type="button" className="sx-ps-btn sx-ps-btn--danger sx-ps-btn--block" onClick={clear}>{t('settings.clearIt')}</button>
            </div>
          </section>
        </Dialog>
      ) : null}
    </Panel>
  );
}

/*
 * Account settings. Owner-only by construction: the route is wrapped in
 * <RequireAuth>, this page has no :username parameter, and every request below
 * is a /me endpoint that the server resolves from the session cookie (writes
 * additionally require the CSRF token). There is no way to point it at
 * another account.
 */
export default function ProfileSettingsPage() {
  const t = useT();
  const { user, loading, setUser } = useAuth();
  const toast = useToast();
  const { falKey } = useWallet({ withFalKey: true });
  const navigate = useNavigate();
  const avatarInputRef = useRef(null);
  const [form, setForm] = useState({ display_name: '', bio: '', website: '' });
  const [busy, setBusy] = useState('');
  const [profileStatus, setProfileStatus] = useState(null);
  const [profileFieldError, setProfileFieldError] = useState({});
  const [avatarStatus, setAvatarStatus] = useState(null);
  const [passwords, setPasswords] = useState({ current_password: '', new_password: '' });
  const [passwordStatus, setPasswordStatus] = useState(null);
  // A new password signs out the other devices and stops a waiting email change: both panels read again.
  const [passwordChanges, setPasswordChanges] = useState(0);
  const [blocked, setBlocked] = useState(null);
  const [blockHandle, setBlockHandle] = useState('');
  const [blockStatus, setBlockStatus] = useState(null);
  const [blockedOpen, setBlockedOpen] = useState(true);
  const [deleteForm, setDeleteForm] = useState({ current_password: '', confirmation: '' });
  const [deleteStatus, setDeleteStatus] = useState(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  useEffect(() => {
    if (user) setForm({ display_name: user.display_name || '', bio: user.bio || '', website: user.website || '' });
  }, [user]);

  // false: loaded or loading; true: the list failed, so say so instead of "You haven't blocked anyone."
  const [blockedFailed, setBlockedFailed] = useState(false);
  const loadBlocked = useCallback(() => {
    setBlockedFailed(false);
    setBlocked(null);
    api.get('/api/users/me/blocked')
      .then((result) => setBlocked(result.users || []))
      .catch(() => {
        setBlocked([]);
        setBlockedFailed(true);
      });
  }, []);

  useEffect(() => {
    if (user) loadBlocked();
  }, [user?.id, loadBlocked]);

  const [storage, setStorage] = useState(null);
  const [exportStatus, setExportStatus] = useState(null);
  useEffect(() => {
    if (user) api.get('/api/users/me/storage').then(setStorage).catch(() => setStorage(null));
  }, [user?.id]);

  if (loading) return <SectionSkeleton label={t('settings.loadingAccount')} />;
  if (!user) return <Navigate to={'/login?next=' + encodeURIComponent('/settings/profile')} replace />;

  const dirty = form.display_name !== (user.display_name || '')
    || form.bio !== (user.bio || '')
    || form.website !== (user.website || '');
  // The preview card shows the form as typed, so it reads like the public profile will after saving.
  const previewName = form.display_name.trim() || user.username;
  const initials = previewName.slice(0, 2).toUpperCase();
  const previewWebsite = form.website.trim().replace(/^https?:\/\//, '');
  const hasRichBio = tokenizeRichText(form.bio).some((part) => part.type !== 'text');

  const run = async (name, work) => {
    setBusy(name);
    try {
      await work();
    } finally {
      setBusy('');
    }
  };

  const saveProfile = (event) => {
    event.preventDefault();
    return run('profile', async () => {
      setProfileStatus(null);
      setProfileFieldError({});
      try {
        const result = await api.patch('/api/users/me', form);
        setUser(result.user);
        toast(t('settings.profileUpdated'));
      } catch (requestError) {
        // A rejected save changes nothing. A reason tied to one field (e.g. an
        // invalid website) goes under that field; anything else beside the button.
        const field = requestError.detail?.field;
        if (['display_name', 'bio', 'website'].includes(field)) setProfileFieldError({ [field]: requestError.message });
        else setProfileStatus({ ok: false, text: requestError.message || t('settings.profileFailed') });
      }
    });
  };

  const downloadData = () => run('export', async () => {
    setExportStatus(null);
    try {
      const data = await api.get('/api/users/me/export');
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'echo-export-' + user.username + '-' + new Date().toISOString().slice(0, 10) + '.json';
      link.click();
      URL.revokeObjectURL(url);
    } catch (requestError) {
      setExportStatus({
        text: requestError.status === 429
          ? t('settings.exportTooOften')
          : requestError.message || t('settings.exportFailed'),
      });
    }
  });

  const resetProfile = () => {
    setForm({ display_name: user.display_name || '', bio: user.bio || '', website: user.website || '' });
    setProfileStatus(null);
    setProfileFieldError({});
  };

  const uploadAvatar = async (event) => {
    const input = event.target;
    const file = input.files?.[0];
    if (!file) return;
    setAvatarStatus(null);
    if (file.size > 5 * 1024 * 1024) {
      setAvatarStatus({ ok: false, text: t('settings.avatarSize', { size: (file.size / 1048576).toFixed(1) }) });
      input.value = '';
      return;
    }
    if (file.type && !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setAvatarStatus({ ok: false, text: t('settings.avatarType', { type: file.type }) });
      input.value = '';
      return;
    }
    await run('avatar', async () => {
      try {
        const result = await api.upload('/api/users/me/avatar', file);
        setUser(result.user);
        toast(t('settings.avatarUpdated'));
      } catch (requestError) {
        setAvatarStatus({ ok: false, text: (AVATAR_ERRORS[requestError.code] && t(AVATAR_ERRORS[requestError.code])) || requestError.message || t('settings.avatarFailed') });
      }
    });
    input.value = '';
  };

  const removeAvatar = () => run('avatar', async () => {
    setAvatarStatus(null);
    try {
      const result = await api.delete('/api/users/me/avatar');
      setUser(result.user);
      toast(t('settings.avatarRemoved'));
    } catch (requestError) {
      setAvatarStatus({ ok: false, text: requestError.message || t('settings.avatarRemoveFailed') });
    }
  });

  const newPassword = passwords.new_password;
  const passwordRules = {
    length: newPassword.length >= PASSWORD_MIN && newPassword.length <= PASSWORD_MAX,
    different: newPassword.length > 0 && newPassword !== passwords.current_password,
    mixed: /\d/.test(newPassword) && /[^A-Za-z0-9]/.test(newPassword),
  };
  const canChangePassword = Boolean(passwords.current_password) && passwordRules.length && passwordRules.different;
  // Why UPDATE PASSWORD is disabled: the first unmet requirement, in words.
  const passwordWhy = !passwords.current_password
    ? t('settings.needCurrentPassword')
    : !passwordRules.length
      ? t('settings.passwordLength', { min: PASSWORD_MIN, max: PASSWORD_MAX })
      : !passwordRules.different
        ? t('settings.passwordSame')
        : '';

  const changePassword = (event) => {
    event.preventDefault();
    if (!canChangePassword) return undefined;
    return run('password', async () => {
      setPasswordStatus(null);
      try {
        await api.patch('/api/auth/password', passwords);
        setPasswords({ current_password: '', new_password: '' });
        setPasswordChanges((count) => count + 1);
        toast(t('settings.passwordUpdated'));
      } catch (requestError) {
        setPasswordStatus({ ok: false, text: requestError.message || t('settings.passwordFailed') });
      }
    });
  };

  const addBlock = (event) => {
    event.preventDefault();
    const handle = blockHandle.trim().replace(/^@+/, '');
    if (!handle) return undefined;
    return run('block', async () => {
      setBlockStatus(null);
      try {
        await api.put('/api/users/' + encodeURIComponent(handle) + '/block');
        const result = await api.get('/api/users/me/blocked');
        setBlocked(result.users || []);
        setBlockedFailed(false);
        // Keep anything the user already started typing for the next handle.
        setBlockHandle((current) => (current.trim().replace(/^@+/, '') === handle ? '' : current));
        setBlockedOpen(true);
        toast(t('settings.blockedToast', { handle: '@' + handle }));
      } catch (requestError) {
        setBlockStatus({ ok: false, text: (BLOCK_ERRORS[requestError.code] && t(BLOCK_ERRORS[requestError.code])) || requestError.message || t('settings.blockFailed') });
      }
    });
  };

  const unblockUser = (username) => run('block', async () => {
    setBlockStatus(null);
    try {
      await api.delete('/api/users/' + encodeURIComponent(username) + '/block');
      setBlocked((current) => (current || []).filter((person) => person.username !== username));
      toast(t('settings.unblockedToast', { handle: '@' + username }));
    } catch (requestError) {
      setBlockStatus({ ok: false, text: requestError.message || t('settings.unblockFailed') });
    }
  });

  const confirmationMatches = deleteForm.confirmation.trim().replace(/^@/, '').toLowerCase() === user.username.toLowerCase();
  const deleteReady = Boolean(deleteForm.current_password) && confirmationMatches;
  const deleteAccount = (event) => {
    event.preventDefault();
    // Enter inside a field submits the form even while the button is disabled,
    // so the guards are re-checked here.
    if (!deleteReady) return;
    setDeleteConfirmOpen(true);
  };
  const confirmDeleteAccount = () => {
    setDeleteConfirmOpen(false);
    return run('delete', async () => {
      setDeleteStatus(null);
      try {
        // The API's own confirmation token is fixed; the typed handle below is
        // the user-facing safeguard.
        await api.delete('/api/users/me', { current_password: deleteForm.current_password, confirmation: 'DELETE' });
        // A full reload, not a client-side navigate: clearing the user would let
        // the route's RequireAuth guard win and bounce to the login screen, and
        // a reload also drops every bit of the deleted account's cached state.
        hardRedirect('/reels');
      } catch (requestError) {
        setDeleteStatus({ ok: false, text: requestError.message || t('settings.deleteFailed') });
      }
    });
  };

  const blockedCount = blocked?.length ?? 0;
  // Why a button is disabled is always read out to screen readers, but shows on
  // screen only once that form has been started: an untouched form needs no warning.
  const passwordStarted = Boolean(passwords.current_password || newPassword);
  const deleteStarted = Boolean(deleteForm.current_password || deleteForm.confirmation);

  return (
    <div className="sx-ps">
      {/* No "signed in as" line or VIEW PROFILE key: the preview below shows the handle,
          and the account menu links to the profile. */}
      <header className="sx-ps-head sx-ps-head--title-only">
        <h1 className="sx-ps-title">{t('settings.title')}</h1>
      </header>

      <div className="sx-ps-grid">
        <div className="sx-ps-col">
          <Panel title={t('settings.publicProfile')}>
            <div className="sx-ps-avatar" role="group" aria-label={t('settings.profilePreview')}>
              <span className="sx-ps-preview-tag" aria-hidden="true">{t('settings.preview')}</span>
              {/* The avatar itself is the photo picker. */}
              <button
                type="button"
                className={'sx-ps-avatar-dock' + (busy === 'avatar' ? ' is-busy' : '')}
                disabled={busy === 'avatar'}
                onClick={() => avatarInputRef.current?.click()}
                aria-label={user.avatar_url ? t('settings.changePhoto') : t('settings.uploadPhoto')}
                title={t('settings.photoTypes')}
              >
                <span className="sx-ps-avatar-disc" style={user.avatar_url ? undefined : { backgroundColor: user.avatar_color }}>
                  {user.avatar_url ? <img src={user.avatar_url} alt="" /> : initials}
                </span>
                <span className="sx-ps-avatar-overlay" aria-hidden="true">
                  <EditIcon className="sx-ps-avatar-icon" />
                  {busy === 'avatar' ? t('settings.uploading') : t('settings.change')}
                </span>
                <span className="sx-ps-avatar-badge" aria-hidden="true"><EditIcon className="sx-ps-avatar-icon" /></span>
              </button>
              <div className="sx-ps-avatar-body">
                <div className="sx-pf-identity">
                  <strong className="sx-pf-name">{previewName}</strong>
                  <p className="sx-pf-handle">@{user.username}</p>
                  {form.bio.trim() ? <p className="sx-pf-bio"><RichText text={form.bio} /></p> : <p className="sx-ps-hint">{t('settings.noBio')}</p>}
                  {previewWebsite ? <span className="sx-pf-link">{previewWebsite} ↗</span> : null}
                </div>
                {user.avatar_url ? (
                  <div className="sx-ps-actions">
                    <button type="button" className="sx-ps-btn sx-ps-btn--small sx-ps-btn--quiet" disabled={busy === 'avatar'} onClick={removeAvatar}>{t('settings.removePhoto')}</button>
                  </div>
                ) : null}
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={uploadAvatar}
                  disabled={busy === 'avatar'}
                  className="sx-ps-file"
                  aria-label={t('settings.chooseAvatar')}
                />
                <Feedback state={avatarStatus} />
              </div>
            </div>

            <form className="sx-ps-form" onSubmit={saveProfile} noValidate>
              <FormField label={t('settings.username')} id="ps-username">
                {(field) => (
                  <div className="sx-ps-locked">
                    <input {...field} className="sx-ps-input" value={user.username} readOnly aria-readonly="true" />
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                      <path d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </div>
                )}
              </FormField>
              <FormField label={t('settings.displayName')} id="ps-display-name" error={profileFieldError.display_name}>
                <input className="sx-ps-input" maxLength={60} value={form.display_name} onChange={(event) => { setForm({ ...form, display_name: event.target.value }); setProfileFieldError({}); }} />
              </FormField>
              <FormField
                label={t('settings.bio')}
                meta={form.bio.length + ' / ' + BIO_MAX}
                id="ps-bio"
                hint={hasRichBio ? null : t('settings.bioHint')}
                error={profileFieldError.bio}
              >
                <textarea className="sx-ps-input sx-ps-textarea" rows={3} maxLength={BIO_MAX} value={form.bio} onChange={(event) => { setForm({ ...form, bio: event.target.value }); setProfileFieldError({}); }} />
              </FormField>
              <FormField label={t('settings.website')} id="ps-website" error={profileFieldError.website}>
                <input className="sx-ps-input" type="text" inputMode="url" autoCapitalize="none" spellCheck={false} placeholder="example.com" value={form.website} onChange={(event) => { setForm({ ...form, website: event.target.value }); setProfileFieldError({}); }} />
              </FormField>
              <div className="sx-ps-submit">
                <button type="submit" className="sx-ps-btn sx-ps-btn--primary" disabled={busy === 'profile' || !dirty}>
                  {busy === 'profile' ? t('settings.saving') : t('settings.saveProfile')}
                </button>
                {dirty ? <button type="button" className="sx-ps-btn sx-ps-btn--quiet" onClick={resetProfile}>{t('settings.discard')}</button> : null}
              </div>
              <Feedback state={profileStatus} />
            </form>
          </Panel>

          <Panel
            title={t('settings.falKey')}
            status={falKey?.configured ? { tone: 'ok', text: t('settings.keySaved', { hint: falKey.hint || '' }).trim() } : { tone: 'muted', text: t('settings.keyNotSet') }}
          >
            <p className="sx-ps-hint">{t('settings.falHint')}</p>
            <Link to="/wallet#fal-key" className="sx-ps-btn sx-ps-list-note">{falKey?.configured ? t('settings.manageKey') : t('settings.addKey')}</Link>
          </Panel>
        </div>

        <div className="sx-ps-col">
          <EmailPanel key={'email-' + passwordChanges} email={user.email} />

          <Panel title={t('settings.password')}>
            <form className="sx-ps-form" onSubmit={changePassword}>
              <FormField label={t('settings.currentPassword')} id="ps-current-password">
                <PasswordInput name={t('settings.currentPasswordName')} autoComplete="current-password" placeholder="••••••••••••" value={passwords.current_password} onChange={(event) => setPasswords({ ...passwords, current_password: event.target.value })} />
              </FormField>
              <FormField label={t('settings.newPassword')} id="ps-new-password">
                <PasswordInput name={t('settings.newPasswordName')} autoComplete="new-password" maxLength={PASSWORD_MAX} placeholder="••••••••••••" value={newPassword} onChange={(event) => setPasswords({ ...passwords, new_password: event.target.value })} />
              </FormField>
              <PasswordMeter password={newPassword} />
              <ul className="sx-ps-checks" aria-label={t('settings.passwordRules')}>
                <Check pass={passwordRules.length}>{t('settings.ruleLength', { min: PASSWORD_MIN, max: PASSWORD_MAX })}</Check>
                <Check pass={passwordRules.different}>{t('settings.ruleDifferent')}</Check>
                <Check pass={passwordRules.mixed} advisory>{t('settings.ruleMixed')}</Check>
              </ul>
              <button
                type="submit"
                className="sx-ps-btn sx-ps-btn--block"
                disabled={busy === 'password' || !canChangePassword}
                aria-describedby={passwordWhy ? 'ps-password-why' : undefined}
              >
                {busy === 'password' ? t('settings.changing') : t('settings.changePassword')}
              </button>
              {passwordWhy ? <p id="ps-password-why" className={passwordStarted ? 'sx-ps-hint' : 'sx-sr-only'}>{passwordWhy}</p> : null}
              <Feedback state={passwordStatus} />
            </form>
          </Panel>

          <DevicesPanel key={'devices-' + passwordChanges} />

          <Panel title={t('settings.blockedAccounts')}>
            <form className="sx-ps-form" onSubmit={addBlock}>
              <FormField label={t('settings.blockSomeone')} id="ps-block-handle">
                {(field) => (
                  <div className="sx-ps-inline">
                    <input {...field} className="sx-ps-input" autoCapitalize="none" spellCheck={false} placeholder="@handle" value={blockHandle} onChange={(event) => setBlockHandle(event.target.value)} />
                    <button type="submit" className="sx-ps-btn" disabled={busy === 'block' || !blockHandle.trim().replace(/^@+/, '')}>{t('settings.block')}</button>
                  </div>
                )}
              </FormField>
              <Feedback state={blockStatus} />
            </form>
            {blocked === null ? <p className="sx-ps-hint sx-ps-list-note">{t('settings.loading')}</p> : blockedFailed ? (
              <p className="sx-ps-hint sx-ps-list-note" role="alert">
                {t('settings.blockedFailed')}{' '}
                <button type="button" className="sx-ps-btn sx-ps-btn--small sx-ps-btn--quiet" onClick={loadBlocked}>{t('settings.retry')}</button>
              </p>
            ) : blockedCount ? (
              <div className="sx-ps-list">
                <div className="sx-ps-list-head">
                  <span><strong>{t('settings.blockedHead')}</strong><em>{blockedCount}</em></span>
                  <button type="button" className="sx-ps-btn sx-ps-btn--small sx-ps-btn--quiet" aria-expanded={blockedOpen} onClick={() => setBlockedOpen((open) => !open)}>
                    {blockedOpen ? t('settings.hideList') : t('settings.showList')}
                  </button>
                </div>
                {blockedOpen ? (
                  <ul className="sx-ps-rows">
                    {blocked.map((person) => (
                      <li key={person.id} className="sx-ps-row">
                        <span><strong>@{person.username}</strong>{person.display_name ? <small>{person.display_name}</small> : null}</span>
                        <button type="button" className="sx-ps-btn sx-ps-btn--small" disabled={busy === 'block'} onClick={() => unblockUser(person.username)}>{t('settings.unblock')}</button>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : <p className="sx-ps-hint sx-ps-list-note">{t('settings.noneBlocked')}</p>}
          </Panel>

          {user.can_moderate ? (
            <Panel title={t('settings.moderation')}>
              <button type="button" className="sx-ps-btn" onClick={() => navigate('/moderation')}>{t('settings.openModeration')}</button>
            </Panel>
          ) : null}

          <PersonalizationPanel />

          <Panel title={t('settings.yourData')}>
            <div className="sx-ps-form">
              {typeof storage?.used_bytes === 'number' ? (
                <p className="sx-ps-hint">
                  {storage.limit_bytes
                    ? t('settings.storageOf', { used: formatStorage(storage.used_bytes), limit: formatStorage(storage.limit_bytes) })
                    : t('settings.storage', { used: formatStorage(storage.used_bytes) })}
                </p>
              ) : null}
              {storage?.limit_bytes ? (
                <div className="sx-ov-track" role="meter" aria-label={t('settings.storageUsed')} aria-valuemin={0} aria-valuemax={storage.limit_bytes} aria-valuenow={storage.used_bytes}>
                  <span className={'sx-ov-fill ' + (storage.used_bytes >= storage.limit_bytes ? 'sx-ov-hot' : 'sx-ov-now')} style={{ width: Math.min(100, (storage.used_bytes / storage.limit_bytes) * 100) + '%' }} />
                </div>
              ) : null}
              <p className="sx-ps-hint">
                {t('settings.exportHint')}
              </p>
              <button type="button" className="sx-ps-btn sx-ps-btn--block" disabled={busy === 'export'} onClick={downloadData}>
                {busy === 'export' ? t('settings.preparing') : t('settings.download')}
              </button>
              <Feedback state={exportStatus} />
            </div>
          </Panel>

          <Panel title={t('settings.deleteAccount')} tone="danger">
            <form className="sx-ps-form" onSubmit={deleteAccount}>
              <p className="sx-ps-hint">
                {t('settings.deleteHint')}
              </p>
              <FormField label={t('settings.passwordCaps')} id="ps-delete-password">
                <input className="sx-ps-input" type="password" autoComplete="current-password" value={deleteForm.current_password} onChange={(event) => setDeleteForm({ ...deleteForm, current_password: event.target.value })} />
              </FormField>
              <FormField label={t('settings.typeToConfirm', { username: user.username })} id="ps-delete-confirm">
                <input className="sx-ps-input sx-ps-input--danger" autoCapitalize="none" spellCheck={false} placeholder={user.username} value={deleteForm.confirmation} onChange={(event) => setDeleteForm({ ...deleteForm, confirmation: event.target.value })} />
              </FormField>
              <button
                type="submit"
                className="sx-ps-btn sx-ps-btn--danger sx-ps-btn--block"
                disabled={busy === 'delete' || !deleteReady}
                aria-describedby={deleteReady ? undefined : 'ps-delete-why'}
              >
                {busy === 'delete' ? t('settings.deleting') : t('settings.deleteAccount')}
              </button>
              {deleteReady ? null : <p id="ps-delete-why" className={deleteStarted ? 'sx-ps-hint' : 'sx-sr-only'}>{t('settings.deleteWhy')}</p>}
              <Feedback state={deleteStatus} />
            </form>
            {deleteConfirmOpen ? (
              <Dialog className="sx-modal-backdrop" role="alertdialog" aria-labelledby="ps-delete-confirm-title" aria-describedby="ps-delete-confirm-text" onClose={() => setDeleteConfirmOpen(false)}>
                <section className="sx-people-dialog">
                  <div className="sx-people-dialog-head">
                    <strong id="ps-delete-confirm-title">{t('settings.deleteTitle', { handle: '@' + user.username.toUpperCase() })}</strong>
                    <IconButton variant="plain" label={t('settings.close')} data-dialog-close onClick={() => setDeleteConfirmOpen(false)}>×</IconButton>
                  </div>
                  <div className="sx-post-editor-fields">
                    <p id="ps-delete-confirm-text" className="sx-ps-hint">{t('settings.deleteText')}</p>
                    <button type="button" className="sx-ps-btn sx-ps-btn--block" data-autofocus onClick={() => setDeleteConfirmOpen(false)}>{t('settings.keepAccount')}</button>
                    <button type="button" className="sx-ps-btn sx-ps-btn--danger sx-ps-btn--block" onClick={confirmDeleteAccount}>{t('settings.deleteMine')}</button>
                  </div>
                </section>
              </Dialog>
            ) : null}
          </Panel>
        </div>
      </div>
    </div>
  );
}
