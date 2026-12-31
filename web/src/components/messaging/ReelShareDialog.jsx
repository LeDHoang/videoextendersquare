import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../../api/client.js';
import { useAuth } from '../../hooks/AuthContext.jsx';
import { clientId, useMessaging } from '../../hooks/MessagingContext.jsx';
import { echoQrPng, echoQrSvg, svgDataUrl } from '../../utils/echoQr.js';
import Dialog from '../ui/Dialog.jsx';
import IconButton from '../ui/IconButton.jsx';
import { useT } from '../../i18n/index.jsx';

export default function ReelShareDialog() {
  const t = useT();
  const { user } = useAuth();
  const messaging = useMessaging();
  const navigate = useNavigate();
  const location = useLocation();
  const linkRef = useRef(null);
  // Bumped on every open/target change so a send still in flight from an
  // earlier open cannot write its results into the fresh dialog.
  const openGeneration = useRef(0);
  const target = messaging.shareTarget;
  // Require an explicit pack kind — reel payloads in pack playback context may
  // carry a pack_id without being a pack share.
  const kind = target?.kind === 'pack' ? 'pack' : 'reel';
  const targetId = kind === 'pack' ? (target?.pack_id || target?.id) : (target?.post_id || target?.id);
  const [metadata, setMetadata] = useState(null);
  const [qrUrl, setQrUrl] = useState('');
  const [qrPng, setQrPng] = useState('');
  const [status, setStatus] = useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [searchFailed, setSearchFailed] = useState(false);
  const [selected, setSelected] = useState([]);
  const [note, setNote] = useState('');
  const [delivery, setDelivery] = useState([]);
  const [sending, setSending] = useState(false);
  const [batchId, setBatchId] = useState(() => clientId('share'));

  useEffect(() => {
    if (!targetId) return undefined;
    let alive = true;
    openGeneration.current += 1;
    setMetadata(null);
    setQrUrl('');
    setQrPng('');
    setStatus('');
    setQuery('');
    setResults([]);
    setSelected([]);
    setNote('');
    setDelivery([]);
    setSending(false);
    setBatchId(clientId('share'));
    const metadataPath = kind === 'pack'
      ? `/api/packs/${encodeURIComponent(targetId)}/share`
      : `/api/posts/${encodeURIComponent(targetId)}/share`;
    api.get(metadataPath)
      .then(async (value) => {
        if (!alive) return;
        setMetadata(value);
        setQrUrl(svgDataUrl(echoQrSvg(value.canonical_url)));
        const png = await echoQrPng(value.canonical_url);
        if (alive) setQrPng(png);
      })
      .catch((error) => alive && setStatus(error.message || t('share.prepareFailed')));
    return () => { alive = false; };
  }, [kind, targetId]);

  useEffect(() => {
    if (!user || !query.trim()) {
      setResults([]);
      return undefined;
    }
    let alive = true;
    const timer = setTimeout(() => {
      api.get('/api/search/suggestions', { q: query, limit: 10 })
        .then((value) => {
          if (!alive) return;
          setSearchFailed(false);
          setResults((value.users || []).filter((person) => !person.is_me));
        })
        .catch(() => {
          if (!alive) return;
          setSearchFailed(true);
          setResults([]);
        });
    }, 180);
    return () => { alive = false; clearTimeout(timer); };
  }, [query, user]);

  if (!target) return null;

  const copyLink = async () => {
    if (!metadata?.canonical_url) return;
    try {
      await navigator.clipboard.writeText(metadata.canonical_url);
      setStatus(t('common.linkCopied'));
    } catch {
      // Clipboard blocked (insecure origin, permissions): select the visible link so Ctrl/⌘+C finishes the job.
      linkRef.current?.focus();
      linkRef.current?.select();
      setStatus(t('share.copyFallback'));
    }
  };

  const nativeShare = async () => {
    if (!metadata?.canonical_url) return;
    if (!navigator.share) return copyLink();
    try {
      await navigator.share({ title: metadata.title, text: metadata.share_text, url: metadata.canonical_url });
    } catch (error) {
      if (error.name !== 'AbortError') setStatus(t('share.nativeFailed'));
    }
  };

  const toggleRecipient = (username) => {
    setSelected((current) => {
      if (current.includes(username)) return current.filter((item) => item !== username);
      if (current.length >= 10) {
        setStatus(t('share.max'));
        return current;
      }
      return [...current, username];
    });
  };

  const sendToRecipients = async (usernames = selected) => {
    if (!user) {
      try {
        sessionStorage.setItem('echo:resume-share', JSON.stringify({
          kind,
          target_id: targetId,
          created_at: Date.now(),
        }));
      } catch {
        // Authentication can continue without persistence.
      }
      navigate('/login?next=' + encodeURIComponent(location.pathname + location.search));
      return;
    }
    if (!usernames.length) return;
    const generation = openGeneration.current;
    setSending(true);
    setStatus('');
    try {
      const response = await api.post('/api/messages/share-content', {
        kind,
        target_id: targetId,
        usernames,
        note,
        client_id: batchId,
      });
      if (generation !== openGeneration.current) {
        await messaging.refreshAll();
        return;
      }
      setDelivery((current) => {
        const retained = current.filter((row) => !usernames.includes(row.username));
        return [...retained, ...(response.results || [])];
      });
      setStatus(response.failed ? t('share.resultFailed', { ok: response.succeeded, failed: response.failed }) : t('share.result', { ok: response.succeeded }));
      if (!response.failed) setBatchId(clientId('share'));
      await messaging.refreshAll();
    } catch (error) {
      if (generation === openGeneration.current) setStatus(error.message || t(kind === 'pack' ? 'share.packFailed' : 'share.reelFailed'));
    } finally {
      if (generation === openGeneration.current) setSending(false);
    }
  };

  return (
    <Dialog className="sx-modal-backdrop" aria-labelledby="sx-share-title" onClose={messaging.closeShare}>
      <section className="sx-share-dialog">
        <header>
          <div><small>{kind === 'pack' ? t('share.pack') : t('share.reel')}</small><strong id="sx-share-title">{metadata?.title || target.title || t('share.preparing')}</strong></div>
          <IconButton variant="plain" label={t('share.close')} data-dialog-close data-autofocus onClick={messaging.closeShare}>×</IconButton>
        </header>

        {kind === 'pack' && metadata ? (
          <div className="sx-share-pack-preview" role="status" aria-label={t('share.packPreview', { title: metadata.title })}>
            <span aria-hidden="true">▦</span>
            <span>{t('share.available', { count: metadata.playable_count ?? metadata.reel_count ?? 0 })}</span>
            {metadata.creator?.username ? <span>@{metadata.creator.username}</span> : null}
            {metadata.needs_repair ? <span>{t('share.hidden')}</span> : null}
          </div>
        ) : null}

        <div className="sx-share-link-row">
          <input ref={linkRef} readOnly value={metadata?.canonical_url || ''} aria-label={t(kind === 'pack' ? 'share.packLink' : 'share.reelLink')} placeholder={metadata ? undefined : t('share.preparing')} onFocus={(event) => event.target.select()} />
          {/* The status line sits at the foot of a dialog that scrolls on phones; the button itself confirms the copy. */}
          <button type="button" onClick={copyLink} disabled={!metadata}>{status === t('common.linkCopied') ? t('share.copied') : t('share.copy')}</button>
          {navigator.share ? <button type="button" onClick={nativeShare} disabled={!metadata}>{t('posted.share')}</button> : null}
        </div>

        <div className="sx-share-grid">
          <div className="sx-share-qr">
            <strong>ECHO QR</strong>
            {qrUrl ? <img src={qrUrl} alt={t(kind === 'pack' ? 'share.qrPack' : 'share.qrReel')} /> : <div>{t('share.generating')}</div>}
            {qrPng ? <a href={qrPng} download={`echo-qr-${kind}-${targetId}.png`}>{t('share.png')}</a> : null}
          </div>

          <div className="sx-share-recipients">
            <strong>{t('share.sendIn')} <span>{selected.length}/10</span></strong>
            {!user ? (
              <button type="button" onClick={() => sendToRecipients([])}>{t('share.signIn')}</button>
            ) : (
              <>
                <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('share.searchPeople')} aria-label={t('share.searchAria')} />
                <div className="sx-share-people">
                  {results.map((person) => (
                    <button type="button" key={person.id} className={selected.includes(person.username) ? 'sx-active' : ''} onClick={() => toggleRecipient(person.username)} aria-pressed={selected.includes(person.username)}>
                      <span>@{person.username}</span><small>{selected.includes(person.username) ? t('share.selected') : person.display_name}</small>
                    </button>
                  ))}
                  {!results.length && query.trim()
                    ? (searchFailed ? <small role="alert">{t('msg.searchFailed')}</small> : <small>{t('share.noPeople')}</small>)
                    : null}
                </div>
                <label className="sx-share-note-label" htmlFor="sx-share-note">{t('share.note')}</label>
                <textarea id="sx-share-note" value={note} onChange={(event) => setNote(event.target.value)} maxLength={500} placeholder={t('share.notePlaceholder')} />
                <button type="button" onClick={() => sendToRecipients()} disabled={!selected.length || sending || !metadata}>{sending ? t('msg.sending') : t('share.sendTo', { count: selected.length || 0 })}</button>
              </>
            )}
          </div>
        </div>

        {delivery.length ? (
          <div className="sx-share-delivery" aria-live="polite">
            {delivery.map((row) => (
              <div key={row.username}><span>@{row.username}</span><strong className={row.ok ? 'sx-ok' : 'sx-fail'}>{row.ok ? t('share.delivered') : row.message}</strong>{!row.ok ? <button type="button" onClick={() => sendToRecipients([row.username])}>{t('common.retryCaps')}</button> : null}</div>
            ))}
          </div>
        ) : null}
        {status ? <p className="sx-share-status" role="status">{status}</p> : null}
      </section>
    </Dialog>
  );
}
