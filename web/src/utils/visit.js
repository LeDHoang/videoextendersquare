import { api } from '../api/client.js';

const KEY = 'sx-ad-tag';

// "source/campaign/content" of the ad link this tab came from; '' without one.
export function adTag() {
  try {
    return sessionStorage.getItem(KEY) || '';
  } catch {
    return '';
  }
}

// Once per page load: count the visit (server/routers/visits.py) and keep the ad tag for a sign-up in this tab.
export function recordVisit() {
  const query = new URLSearchParams(window.location.search);
  const tag = ['utm_source', 'utm_campaign', 'utm_content'].map((name) => query.get(name)).filter(Boolean)
    .map((part) => part.replaceAll('/', '-')).join('/');
  try {
    if (tag) sessionStorage.setItem(KEY, tag);
  } catch { /* storage blocked: the visit still counts */ }
  api.post('/api/visits', { source: tag || adTag() }, { keepalive: true }).catch(() => {});
}
