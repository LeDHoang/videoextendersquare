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

const BIO_MAX = 150;

const AVATAR_ERRORS = {
  AVATAR_TOO_LARGE: 'That image is over 5 MB. Export or compress it under 5 MB and retry.',
  AVATAR_DIMENSIONS_TOO_LARGE: 'That image has too many pixels. Shrink it (e.g. 2048 px wide) and retry.',
  INVALID_AVATAR: 'That file is not a readable PNG, JPEG, or WebP image. iPhone HEIC photos must be exported as JPG/PNG first.',
};

const BLOCK_ERRORS = {
  SELF_BLOCK: "You can't block yourself.",
  USER_NOT_FOUND: 'No active profile has that handle.',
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
  const [shown, setShown] = useState(false);
  return (
    <div className="sx-ps-inline">
      <input className="sx-ps-input" type={shown ? 'text' : 'password'} {...inputProps} />
      <button
        type="button"
        className="sx-ps-btn sx-ps-btn--small sx-ps-btn--quiet"
        aria-pressed={shown}
        aria-label={(shown ? 'Hide ' : 'Show ') + name}
        onClick={() => setShown((value) => !value)}
      >
        {shown ? 'HIDE' : 'SHOW'}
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
  return (
    <li className={'sx-ps-check' + (pass ? ' sx-ps-check--pass' : '')}>
      <span aria-hidden="true">{pass ? '✓' : '○'}</span>
      <span>{children}{advisory ? <em> (recommended)</em> : null}</span>
    </li>
  );
}

const EMPTY_EMAIL = { new_email: '', current_password: '' };

// The address changes only when the link sent to the new one is opened (server/routers/account_security.py).
function EmailPanel({ email }) {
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
      setError({ field: requestError.detail?.field, text: requestError.message || 'Could not change your email.' });
    } finally {
      setBusy(false);
    }
  };
  const fieldError = (name) => (error?.field === name ? error.text : undefined);
  const edit = (key) => (event) => { setForm({ ...form, [key]: event.target.value }); setError(null); };
  const ready = form.new_email.trim() && form.current_password;

  return (
    <Panel title="Email">
      <p className="sx-ps-hint sx-ps-email">Your email is <strong>{email}</strong></p>
      {waiting ? (
        <div className="sx-ps-form">
          <p className="sx-ps-hint" role="status" tabIndex={-1} ref={noteRef}>
            We sent a link to <strong>{waiting}</strong>. Open it within 1 hour to finish. Until then your email stays the same.
          </p>
          <button type="button" className="sx-ps-btn sx-ps-btn--block" disabled={busy} onClick={() => send(() => api.delete('/api/users/me/email-change'))}>Cancel change</button>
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
          <FormField label="NEW EMAIL" id="ps-new-email" error={fieldError('new_email')}>
            <input ref={inputRef} className="sx-ps-input" type="email" autoComplete="email" autoCapitalize="none" spellCheck={false} placeholder="you@example.com" value={form.new_email} onChange={edit('new_email')} />
          </FormField>
          <FormField label="YOUR PASSWORD" id="ps-email-password" error={fieldError('current_password')}>
            {(field) => <PasswordInput {...field} name="your password" autoComplete="current-password" placeholder="••••••••••••" value={form.current_password} onChange={edit('current_password')} />}
          </FormField>
          <button type="submit" className="sx-ps-btn sx-ps-btn--block" disabled={busy || !ready}>{busy ? 'Sending…' : 'Change email'}</button>
        </form>
      )}
      {error && !['new_email', 'current_password'].includes(error.field) ? <Feedback state={error} /> : null}
    </Panel>
  );
}

const shortTime = (value) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function DevicesPanel() {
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
      setError({ text: requestError.message || 'Could not sign out this device.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="Signed-in devices">
      {failed ? (
        <p className="sx-ps-hint" role="alert">
          Could not load your devices.{' '}
          <button type="button" className="sx-ps-btn sx-ps-btn--small sx-ps-btn--quiet" onClick={load}>Retry</button>
        </p>
      ) : !devices ? <p className="sx-ps-hint">Loading…</p> : (
        <div className="sx-ps-form">
          <ul className="sx-ps-rows sx-ps-devices" aria-label="Signed-in devices" tabIndex={-1} ref={listRef}>
            {devices.map((device) => (
              <li key={device.id} className="sx-ps-row">
                <span>
                  <strong>{device.device}</strong>
                  <small id={'ps-device-' + device.id}>{device.current ? 'This device' : 'Last used ' + shortTime(device.last_used_at)}</small>
                </span>
                {device.current ? null : (
                  <button
                    type="button"
                    className="sx-ps-btn"
                    aria-label={'Sign out ' + device.device}
                    aria-describedby={'ps-device-' + device.id}
                    disabled={busy}
                    onClick={() => signOut('/api/users/me/sessions/' + device.id, (row) => row.id !== device.id, device.device + ' signed out.')}
                  >
                    Sign out
                  </button>
                )}
              </li>
            ))}
          </ul>
          {devices.some((device) => !device.current) ? (
            <button type="button" className="sx-ps-btn sx-ps-btn--block" disabled={busy} onClick={() => signOut('/api/users/me/sessions', (row) => row.current, 'All other devices are signed out.')}>
              Sign out all other devices
            </button>
          ) : null}
          <p className="sx-ps-hint">Do you see a device you do not know? Sign it out, then change your password.</p>
          <Feedback state={error} />
        </div>
      )}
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
function PersonalizationPanel() {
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
      toast('Personalization cleared.');
    } catch (requestError) {
      setStatus({
        text: requestError.status === 429
          ? 'You have cleared this several times today. Try again tomorrow.'
          : requestError.message || 'Could not clear your personalization.',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="Personalization">
      <div className="sx-ps-form">
        <p className="sx-ps-hint">For You learns from what you watch, skip, like and hide. Clear it to start over.</p>
        <button type="button" className="sx-ps-btn sx-ps-btn--block" disabled={busy} onClick={() => setAsking(true)}>
          {busy ? 'Clearing…' : 'Clear personalization'}
        </button>
        <Feedback state={status} />
      </div>
      {asking ? (
        <Dialog className="sx-modal-backdrop" role="alertdialog" aria-labelledby="ps-clear-title" aria-describedby="ps-clear-text" onClose={() => setAsking(false)}>
          <section className="sx-people-dialog">
            <div className="sx-people-dialog-head">
              <strong id="ps-clear-title">CLEAR PERSONALIZATION?</strong>
              <IconButton variant="plain" label="Close" data-dialog-close onClick={() => setAsking(false)}>×</IconButton>
            </div>
            <div className="sx-post-editor-fields">
              <div id="ps-clear-text" className="sx-ps-form">
                <p className="sx-ps-hint">
                  This removes what For You learned about you: the reels you watched or skipped, the creators and topics you lean towards, and your Not interested choices. Reels and creators you hid can show up again.
                </p>
                <p className="sx-ps-hint">
                  Your likes, saves, follows, comments and posts stay, and view counts do not change. People you follow still shape For You, and it learns again from what you watch next. This can't be undone.
                </p>
              </div>
              <button type="button" className="sx-ps-btn sx-ps-btn--block" data-autofocus onClick={() => setAsking(false)}>Keep it</button>
              <button type="button" className="sx-ps-btn sx-ps-btn--danger sx-ps-btn--block" onClick={clear}>Clear it</button>
            </div>
          </section>
        </Dialog>
      ) : null}
    </Panel>
  );
}

export default function ProfileSettingsPage() {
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

  if (loading) return <SectionSkeleton label="Loading account" />;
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
        toast('Profile updated.');
      } catch (requestError) {
        // A rejected save changes nothing. A reason tied to one field (e.g. an
        // invalid website) goes under that field; anything else beside the button.
        const field = requestError.detail?.field;
        if (['display_name', 'bio', 'website'].includes(field)) setProfileFieldError({ [field]: requestError.message });
        else setProfileStatus({ ok: false, text: requestError.message || 'Could not update profile.' });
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
          ? 'You have downloaded your data several times today. Try again tomorrow.'
          : requestError.message || 'Could not prepare your data.',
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
      setAvatarStatus({ ok: false, text: 'That image is ' + (file.size / 1048576).toFixed(1) + ' MB — avatars must be 5 MB or smaller.' });
      input.value = '';
      return;
    }
    if (file.type && !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setAvatarStatus({ ok: false, text: 'That file is "' + file.type + '" — avatars must be PNG, JPEG, or WebP. iPhone HEIC photos must be exported as JPG/PNG first.' });
      input.value = '';
      return;
    }
    await run('avatar', async () => {
      try {
        const result = await api.upload('/api/users/me/avatar', file);
        setUser(result.user);
        toast('Avatar updated.');
      } catch (requestError) {
        setAvatarStatus({ ok: false, text: AVATAR_ERRORS[requestError.code] || requestError.message || 'Could not update avatar.' });
      }
    });
    input.value = '';
  };

  const removeAvatar = () => run('avatar', async () => {
    setAvatarStatus(null);
    try {
      const result = await api.delete('/api/users/me/avatar');
      setUser(result.user);
      toast('Avatar removed.');
    } catch (requestError) {
      setAvatarStatus({ ok: false, text: requestError.message || 'Could not remove avatar.' });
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
    ? 'Enter your current password to change it.'
    : !passwordRules.length
      ? `Your new password needs ${PASSWORD_MIN}–${PASSWORD_MAX} characters.`
      : !passwordRules.different
        ? 'Your new password must be different from the current one.'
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
        toast('Password updated. Other devices are signed out.');
      } catch (requestError) {
        setPasswordStatus({ ok: false, text: requestError.message || 'Could not update password.' });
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
        toast('@' + handle + ' blocked.');
      } catch (requestError) {
        setBlockStatus({ ok: false, text: BLOCK_ERRORS[requestError.code] || requestError.message || 'Could not block this account.' });
      }
    });
  };

  const unblockUser = (username) => run('block', async () => {
    setBlockStatus(null);
    try {
      await api.delete('/api/users/' + encodeURIComponent(username) + '/block');
      setBlocked((current) => (current || []).filter((person) => person.username !== username));
      toast('@' + username + ' unblocked.');
    } catch (requestError) {
      setBlockStatus({ ok: false, text: requestError.message || 'Could not unblock this user.' });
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
        setDeleteStatus({ ok: false, text: requestError.message || 'Could not delete account.' });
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
        <h1 className="sx-ps-title">Profile settings</h1>
      </header>

      <div className="sx-ps-grid">
        <div className="sx-ps-col">
          <Panel title="Public profile">
            <div className="sx-ps-avatar" role="group" aria-label="Profile preview">
              <span className="sx-ps-preview-tag" aria-hidden="true">PREVIEW</span>
              {/* The avatar itself is the photo picker. */}
              <button
                type="button"
                className={'sx-ps-avatar-dock' + (busy === 'avatar' ? ' is-busy' : '')}
                disabled={busy === 'avatar'}
                onClick={() => avatarInputRef.current?.click()}
                aria-label={user.avatar_url ? 'Change profile photo' : 'Upload profile photo'}
                title="PNG, JPEG or WebP, up to 5 MB"
              >
                <span className="sx-ps-avatar-disc" style={user.avatar_url ? undefined : { backgroundColor: user.avatar_color }}>
                  {user.avatar_url ? <img src={user.avatar_url} alt="" /> : initials}
                </span>
                <span className="sx-ps-avatar-overlay" aria-hidden="true">
                  <EditIcon className="sx-ps-avatar-icon" />
                  {busy === 'avatar' ? 'UPLOADING…' : 'CHANGE'}
                </span>
                <span className="sx-ps-avatar-badge" aria-hidden="true"><EditIcon className="sx-ps-avatar-icon" /></span>
              </button>
              <div className="sx-ps-avatar-body">
                <div className="sx-pf-identity">
                  <strong className="sx-pf-name">{previewName}</strong>
                  <p className="sx-pf-handle">@{user.username}</p>
                  {form.bio.trim() ? <p className="sx-pf-bio"><RichText text={form.bio} /></p> : <p className="sx-ps-hint">No bio yet.</p>}
                  {previewWebsite ? <span className="sx-pf-link">{previewWebsite} ↗</span> : null}
                </div>
                {user.avatar_url ? (
                  <div className="sx-ps-actions">
                    <button type="button" className="sx-ps-btn sx-ps-btn--small sx-ps-btn--quiet" disabled={busy === 'avatar'} onClick={removeAvatar}>Remove photo</button>
                  </div>
                ) : null}
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={uploadAvatar}
                  disabled={busy === 'avatar'}
                  className="sx-ps-file"
                  aria-label="Choose avatar image"
                />
                <Feedback state={avatarStatus} />
              </div>
            </div>

            <form className="sx-ps-form" onSubmit={saveProfile} noValidate>
              <FormField label="USERNAME" id="ps-username">
                {(field) => (
                  <div className="sx-ps-locked">
                    <input {...field} className="sx-ps-input" value={user.username} readOnly aria-readonly="true" />
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                      <path d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </div>
                )}
              </FormField>
              <FormField label="DISPLAY NAME" id="ps-display-name" error={profileFieldError.display_name}>
                <input className="sx-ps-input" maxLength={60} value={form.display_name} onChange={(event) => { setForm({ ...form, display_name: event.target.value }); setProfileFieldError({}); }} />
              </FormField>
              <FormField
                label="BIO"
                meta={form.bio.length + ' / ' + BIO_MAX}
                id="ps-bio"
                hint={hasRichBio ? null : '#tags, @mentions and links get highlighted.'}
                error={profileFieldError.bio}
              >
                <textarea className="sx-ps-input sx-ps-textarea" rows={3} maxLength={BIO_MAX} value={form.bio} onChange={(event) => { setForm({ ...form, bio: event.target.value }); setProfileFieldError({}); }} />
              </FormField>
              <FormField label="WEBSITE" id="ps-website" error={profileFieldError.website}>
                <input className="sx-ps-input" type="text" inputMode="url" autoCapitalize="none" spellCheck={false} placeholder="example.com" value={form.website} onChange={(event) => { setForm({ ...form, website: event.target.value }); setProfileFieldError({}); }} />
              </FormField>
              <div className="sx-ps-submit">
                <button type="submit" className="sx-ps-btn sx-ps-btn--primary" disabled={busy === 'profile' || !dirty}>
                  {busy === 'profile' ? 'Saving…' : 'Save profile'}
                </button>
                {dirty ? <button type="button" className="sx-ps-btn sx-ps-btn--quiet" onClick={resetProfile}>Discard</button> : null}
              </div>
              <Feedback state={profileStatus} />
            </form>
          </Panel>

          <Panel
            title="Fal API key"
            status={falKey?.configured ? { tone: 'ok', text: 'SAVED ' + (falKey.hint || '') } : { tone: 'muted', text: 'NOT SET' }}
          >
            <p className="sx-ps-hint">Optional: pay fal.ai directly instead of using credits.</p>
            <Link to="/wallet#fal-key" className="sx-ps-btn sx-ps-list-note">{falKey?.configured ? 'Manage key in wallet' : 'Add key in wallet'}</Link>
          </Panel>
        </div>

        <div className="sx-ps-col">
          <EmailPanel key={'email-' + passwordChanges} email={user.email} />

          <Panel title="Password">
            <form className="sx-ps-form" onSubmit={changePassword}>
              <FormField label="CURRENT PASSWORD" id="ps-current-password">
                <PasswordInput name="current password" autoComplete="current-password" placeholder="••••••••••••" value={passwords.current_password} onChange={(event) => setPasswords({ ...passwords, current_password: event.target.value })} />
              </FormField>
              <FormField label="NEW PASSWORD" id="ps-new-password">
                <PasswordInput name="new password" autoComplete="new-password" maxLength={PASSWORD_MAX} placeholder="••••••••••••" value={newPassword} onChange={(event) => setPasswords({ ...passwords, new_password: event.target.value })} />
              </FormField>
              <PasswordMeter password={newPassword} />
              <ul className="sx-ps-checks" aria-label="Password requirements">
                <Check pass={passwordRules.length}>{PASSWORD_MIN}–{PASSWORD_MAX} characters</Check>
                <Check pass={passwordRules.different}>Different from current</Check>
                <Check pass={passwordRules.mixed} advisory>Number &amp; symbol</Check>
              </ul>
              <button
                type="submit"
                className="sx-ps-btn sx-ps-btn--block"
                disabled={busy === 'password' || !canChangePassword}
                aria-describedby={passwordWhy ? 'ps-password-why' : undefined}
              >
                {busy === 'password' ? 'Changing…' : 'Change password'}
              </button>
              {passwordWhy ? <p id="ps-password-why" className={passwordStarted ? 'sx-ps-hint' : 'sx-sr-only'}>{passwordWhy}</p> : null}
              <Feedback state={passwordStatus} />
            </form>
          </Panel>

          <DevicesPanel key={'devices-' + passwordChanges} />

          <Panel title="Blocked accounts">
            <form className="sx-ps-form" onSubmit={addBlock}>
              <FormField label="BLOCK SOMEONE" id="ps-block-handle">
                {(field) => (
                  <div className="sx-ps-inline">
                    <input {...field} className="sx-ps-input" autoCapitalize="none" spellCheck={false} placeholder="@handle" value={blockHandle} onChange={(event) => setBlockHandle(event.target.value)} />
                    <button type="submit" className="sx-ps-btn" disabled={busy === 'block' || !blockHandle.trim().replace(/^@+/, '')}>Block</button>
                  </div>
                )}
              </FormField>
              <Feedback state={blockStatus} />
            </form>
            {blocked === null ? <p className="sx-ps-hint sx-ps-list-note">Loading…</p> : blockedFailed ? (
              <p className="sx-ps-hint sx-ps-list-note" role="alert">
                Could not load blocked accounts.{' '}
                <button type="button" className="sx-ps-btn sx-ps-btn--small sx-ps-btn--quiet" onClick={loadBlocked}>Retry</button>
              </p>
            ) : blockedCount ? (
              <div className="sx-ps-list">
                <div className="sx-ps-list-head">
                  <span><strong>BLOCKED</strong><em>{blockedCount}</em></span>
                  <button type="button" className="sx-ps-btn sx-ps-btn--small sx-ps-btn--quiet" aria-expanded={blockedOpen} onClick={() => setBlockedOpen((open) => !open)}>
                    {blockedOpen ? 'Hide' : 'Show'}
                  </button>
                </div>
                {blockedOpen ? (
                  <ul className="sx-ps-rows">
                    {blocked.map((person) => (
                      <li key={person.id} className="sx-ps-row">
                        <span><strong>@{person.username}</strong>{person.display_name ? <small>{person.display_name}</small> : null}</span>
                        <button type="button" className="sx-ps-btn sx-ps-btn--small" disabled={busy === 'block'} onClick={() => unblockUser(person.username)}>Unblock</button>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : <p className="sx-ps-hint sx-ps-list-note">You haven't blocked anyone.</p>}
          </Panel>

          {user.can_moderate ? (
            <Panel title="Moderation">
              <button type="button" className="sx-ps-btn" onClick={() => navigate('/moderation')}>Open moderation queue</button>
            </Panel>
          ) : null}

          <PersonalizationPanel />

          <Panel title="Your data">
            <div className="sx-ps-form">
              {typeof storage?.used_bytes === 'number' ? (
                <p className="sx-ps-hint">
                  Your posts use {formatStorage(storage.used_bytes)}{storage.limit_bytes ? ' of ' + formatStorage(storage.limit_bytes) : ''}.
                </p>
              ) : null}
              {storage?.limit_bytes ? (
                <div className="sx-ov-track" role="meter" aria-label="Storage used" aria-valuemin={0} aria-valuemax={storage.limit_bytes} aria-valuenow={storage.used_bytes}>
                  <span className={'sx-ov-fill ' + (storage.used_bytes >= storage.limit_bytes ? 'sx-ov-hot' : 'sx-ov-now')} style={{ width: Math.min(100, (storage.used_bytes / storage.limit_bytes) * 100) + '%' }} />
                </div>
              ) : null}
              <p className="sx-ps-hint">
                Download a copy of your data as one JSON file: profile, posts with links to their media, comments, likes, follows, saves, packs, messages, support requests, notices and credits.
              </p>
              <button type="button" className="sx-ps-btn sx-ps-btn--block" disabled={busy === 'export'} onClick={downloadData}>
                {busy === 'export' ? 'Preparing…' : 'Download my data'}
              </button>
              <Feedback state={exportStatus} />
            </div>
          </Panel>

          <Panel title="Delete account" tone="danger">
            <form className="sx-ps-form" onSubmit={deleteAccount}>
              <p className="sx-ps-hint">
                Closes your account for good. Your posts and comments are hidden, and your uploads, their stored copies and your saved fal key are deleted. Messages you sent are hidden from others but kept for safety review. A post that staff removed or that has an open report is kept too.
              </p>
              <FormField label="PASSWORD" id="ps-delete-password">
                <input className="sx-ps-input" type="password" autoComplete="current-password" value={deleteForm.current_password} onChange={(event) => setDeleteForm({ ...deleteForm, current_password: event.target.value })} />
              </FormField>
              <FormField label={'TYPE "' + user.username + '" TO CONFIRM'} id="ps-delete-confirm">
                <input className="sx-ps-input sx-ps-input--danger" autoCapitalize="none" spellCheck={false} placeholder={user.username} value={deleteForm.confirmation} onChange={(event) => setDeleteForm({ ...deleteForm, confirmation: event.target.value })} />
              </FormField>
              <button
                type="submit"
                className="sx-ps-btn sx-ps-btn--danger sx-ps-btn--block"
                disabled={busy === 'delete' || !deleteReady}
                aria-describedby={deleteReady ? undefined : 'ps-delete-why'}
              >
                {busy === 'delete' ? 'Deleting…' : 'Delete account'}
              </button>
              {deleteReady ? null : <p id="ps-delete-why" className={deleteStarted ? 'sx-ps-hint' : 'sx-sr-only'}>Enter your password and type your username to delete.</p>}
              <Feedback state={deleteStatus} />
            </form>
            {deleteConfirmOpen ? (
              <Dialog className="sx-modal-backdrop" role="alertdialog" aria-labelledby="ps-delete-confirm-title" aria-describedby="ps-delete-confirm-text" onClose={() => setDeleteConfirmOpen(false)}>
                <section className="sx-people-dialog">
                  <div className="sx-people-dialog-head">
                    <strong id="ps-delete-confirm-title">DELETE @{user.username.toUpperCase()}?</strong>
                    <IconButton variant="plain" label="Close" data-dialog-close onClick={() => setDeleteConfirmOpen(false)}>×</IconButton>
                  </div>
                  <div className="sx-post-editor-fields">
                    <p id="ps-delete-confirm-text" className="sx-ps-hint">Your profile, posts, comments and viewing history go away for good. This can't be undone.</p>
                    <button type="button" className="sx-ps-btn sx-ps-btn--block" data-autofocus onClick={() => setDeleteConfirmOpen(false)}>Keep my account</button>
                    <button type="button" className="sx-ps-btn sx-ps-btn--danger sx-ps-btn--block" onClick={confirmDeleteAccount}>Delete my account</button>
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
