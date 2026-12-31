import { useMemo, useState } from 'react';
import { GatedReason, Mono } from '../ui/primitives.jsx';
import { Button, ToggleRow } from '../ui/controls.jsx';
import LocationField from '../ui/LocationField.jsx';
import { LocationIcon } from '../icons/index.jsx';
import { CAPTION_MAX, TAGS_MAX, TITLE_MAX } from './mediaItems.js';
import { useT } from '../../i18n/index.jsx';

// Title, caption, tags, location, visibility and comments of one post. `draft` is
// { title, caption, tags, location, visibility, comments_enabled }; onChange receives the next draft.
export default function PostForm({ draft, onChange }) {
  const tr = useT();
  const [tagDraft, setTagDraft] = useState('');
  const [tagError, setTagError] = useState('');
  const { title, caption, tags, location } = draft;
  const set = (change) => onChange({ ...draft, ...change });

  const captionTags = useMemo(() => {
    const found = [];
    const re = /#([A-Za-z0-9_]{1,30})/g;
    let m;
    while ((m = re.exec(caption || '')) && found.length < TAGS_MAX) {
      const t = m[1].toLowerCase();
      if (!found.includes(t)) found.push(t);
    }
    return found;
  }, [caption]);
  const autoTags = captionTags.filter((t) => !tags.includes(t)).slice(0, Math.max(0, TAGS_MAX - tags.length));

  const addTag = () => {
    const t = tagDraft.trim().replace(/^#+/, '').toLowerCase().replace(/\s+/g, '_');
    setTagDraft('');
    if (!t || tags.includes(t)) return;
    if (tags.length >= TAGS_MAX) {
      setTagError(tr('post.tagMax', { count: TAGS_MAX }));
      return;
    }
    if (!/^[a-z0-9_]{1,30}$/.test(t)) {
      setTagError(tr('post.tagRule'));
      return;
    }
    setTagError('');
    set({ tags: [...tags, t] });
  };

  return (
    <div className="sx-media-form">
      <div className="sx-studio-field">
        <div className="sx-studio-label-row">
          <label className="sx-studio-label" htmlFor="post-title">{tr('common.title')}</label>
          <span className="sx-studio-label-value">{title.length}/{TITLE_MAX}</span>
        </div>
        <input id="post-title" className="sx-input" value={title} maxLength={TITLE_MAX} onChange={(e) => set({ title: e.target.value })} placeholder="Give your post a title…" />
      </div>
      <div className="sx-studio-field">
        <div className="sx-studio-label-row">
          <label className="sx-studio-label" htmlFor="post-caption">{tr('common.caption')}</label>
          <span className="sx-studio-label-value">{caption.length}/{CAPTION_MAX}</span>
        </div>
        <textarea id="post-caption" className="sx-textarea" rows={3} value={caption} maxLength={CAPTION_MAX} onChange={(e) => set({ caption: e.target.value })} placeholder="Say something… #neon #viral" />
      </div>
      <div className="sx-studio-field">
        <div className="sx-studio-label-row">
          <label className="sx-studio-label" htmlFor="post-tag">{tr('post.tags')}</label>
          <span className="sx-studio-label-value">{tags.length + autoTags.length}/{TAGS_MAX}</span>
        </div>
        <div className="sx-studio-tag-input">
          <input
            id="post-tag"
            className="sx-input"
            value={tagDraft}
            onChange={(e) => setTagDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ',') {
                e.preventDefault();
                addTag();
              }
            }}
            placeholder={tr('post.addTag')}
          />
          <Button onClick={addTag}>{tr('post.add')}</Button>
        </div>
        {tagError ? <GatedReason>{tagError}</GatedReason> : null}
        {tags.length + autoTags.length ? (
          <div className="sx-tag-row" aria-label={tr('post.tagsAria')}>
            {tags.map((t) => (
              <button type="button" key={t} className="sx-tag-chip" onClick={() => set({ tags: tags.filter((x) => x !== t) })} title="Remove tag">
                #{t} ✕
              </button>
            ))}
            {autoTags.map((t) => (
              <span key={`c-${t}`} className="sx-tag-chip sx-tag-auto" title={tr('post.autoTag')}>#{t}</span>
            ))}
          </div>
        ) : null}
      </div>
      <div className="sx-studio-field">
        <span className="sx-studio-label">{tr('post.location')}</span>
        <LocationField value={location} onChange={(next) => set({ location: next })} />
        {location?.display_name ? (
          <Mono><LocationIcon className="sx-location-inline" /> {location.display_name}</Mono>
        ) : location?.city ? (
          <Mono><LocationIcon className="sx-location-inline" /> {location.city}{location.country ? `, ${location.country}` : ''} (CUSTOM)</Mono>
        ) : null}
      </div>
      <div className="sx-studio-field">
        <ToggleRow
          label={tr('common.privatePost')}
          checked={draft.visibility === 'private'}
          onChange={(on) => set({ visibility: on ? 'private' : 'public' })}
        />
        {draft.visibility === 'private' ? <Mono>{tr('common.privateHint')}</Mono> : null}
      </div>
      <div className="sx-studio-field">
        <ToggleRow
          label={tr('common.allowComments')}
          checked={draft.comments_enabled !== false}
          onChange={(on) => set({ comments_enabled: on })}
        />
        {draft.comments_enabled === false ? <Mono>{tr('post.noComments')}</Mono> : null}
      </div>
    </div>
  );
}
