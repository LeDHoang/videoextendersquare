import { useEffect } from 'react';
import { tNow } from '../i18n/translate.js';

const BASE = 'ECHO';

// App routes named in the viewer's language; the guides, legal and landing pages
// keep their English names, as their text is English.
const TITLE_KEYS = {
  '/image': 'title.image',
  '/video': 'title.video',
  '/reels': 'title.reels',
  '/reels/immersive-preview': 'title.immersive',
  '/explore': 'title.explore',
  '/login': 'title.signIn',
  '/signup': 'title.signUp',
  '/forgot-password': 'title.reset',
  '/reset-password': 'title.reset',
  '/packs/new': 'title.newPack',
  '/settings/profile': 'title.settings',
  '/messages': 'title.messages',
  '/wallet': 'title.credits',
  '/upload': 'title.upload',
  '/verify-email': 'title.verify',
  '/confirm-email': 'title.confirm',
};

const STATIC_TITLES = {
  '/image': 'Image',
  '/video': 'Video',
  '/reels': 'Reels',
  '/reels/immersive-preview': 'Immersive preview',
  '/explore': 'Explore',
  '/login': 'Sign in',
  '/signup': 'Create account',
  '/forgot-password': 'Reset password',
  '/reset-password': 'Reset password',
  '/packs/new': 'Create reel pack',
  '/settings/profile': 'Profile settings',
  '/messages': 'Messages',
  '/wallet': 'Credits',
  '/upload': 'Upload',
  '/moderation': 'Moderation',
  '/terms': 'Terms of Service',
  '/privacy': 'Privacy Policy',
  '/support': 'Support',
  '/rules': 'Community rules',
  '/about': 'About',
  '/share-vr180-360-video': 'Share VR180 and 360° video',
  '/vr-social-media': 'VR social media',
  '/vr180-videos': 'VR180 videos',
  '/360-videos': '360° videos',
  '/guides': 'Guides to VR180 and 360° video',
  '/guides/relive-memories-in-vr': 'Relive a memory in VR from a normal phone video',
  '/guides/share-360-vr180-video-any-device': 'Share a 360° or VR180 video that plays on any screen',
  '/guides/turn-normal-video-into-vr-ai': 'Can AI turn a normal video into a VR video?',
  '/guides/watch-vr-video-without-headset': 'Can you watch VR videos without a headset?',
  '/guides/watch-vr-video-quest-browser': 'How do I watch VR videos in the Meta Quest browser?',
  '/guides/vr180-vs-360-video': 'VR180 vs 360° video: which should you use?',
  '/guides/watch-iphone-spatial-video-on-quest': 'How do I watch iPhone spatial video on a Meta Quest?',
  '/guides/make-360-video-smaller': 'How to make a 360° video file smaller',
  '/guides/360-video-looks-flat': 'Why your 360° or VR180 video looks flat or stretched',
  '/guides/send-vr-video-without-headset': 'How to send a VR video to someone without a headset',
  '/pricing': 'Pricing',
  '/verify-email': 'Verify email',
  '/confirm-email': 'Confirm new email',
};

function decode(part) {
  try { return decodeURIComponent(part); } catch (_) { return part; }
}

// Page name for a pathname, or '' for the bare brand title (only the home page).
export function routeTitle(pathname) {
  const path = (pathname || '/').replace(/\/+$/, '') || '/';
  if (TITLE_KEYS[path]) return tNow(TITLE_KEYS[path]);
  if (STATIC_TITLES[path]) return STATIC_TITLES[path];
  const parts = path.split('/').filter(Boolean).map(decode);
  // Each route has an exact depth; a deeper path is the 404 page.
  const depth = parts.length;
  if (depth === 3 && parts[0] === 'explore' && parts[1] === 'tag') return `#${parts[2]}`;
  // The slug is not a name; LocationExplorePage sets the place name once it loads.
  if (depth === 3 && parts[0] === 'explore' && parts[1] === 'location') return tNow('title.location');
  if (depth === 2 && parts[0] === 'profile') return `@${parts[1]}`;
  if (depth === 3 && parts[0] === 'packs' && parts[2] === 'edit') return tNow('title.editPack');
  if (depth === 2 && parts[0] === 'packs') return tNow('title.pack');
  if (depth === 2 && parts[0] === 'guides') return 'Guide';
  if (depth === 2 && parts[0] === 'messages') return tNow('title.messages');
  if (depth === 2 && parts[0] === 'reels') return tNow('title.reels');
  // Every route in App.jsx is named above, so anything else is the catch-all 404 page.
  // NotFoundPage cannot set this itself: App's effect runs after its child's and would overwrite it.
  return path === '/' ? '' : tNow('title.notFound');
}

// The page's own title as the server wrote it (server/seo adds a canonical link with it),
// read once on the first call; '' when there is none or the visitor has navigated.
let serverTitle = null;

function readServerTitle() {
  if (serverTitle === null) {
    // A bare brand title (noindex pages: login, upload, settings...) names no page; use the route title.
    const title = document.querySelector('link[rel="canonical"]') ? document.title : '';
    serverTitle = title.trim() === BASE ? '' : title;
  }
  return serverTitle;
}

// The visitor moved to another page: route titles from now on.
export function leaveServerTitle() {
  serverTitle = '';
}

// Sets "<title> · ECHO" while mounted; an empty title keeps the bare brand.
// keepServerTitle: on the first load keep the server's title (search engines run the app,
// and "Rain in Tokyo by @alice" beats the route name "Reels").
export function useDocumentTitle(title, { keepServerTitle = false } = {}) {
  useEffect(() => {
    const kept = keepServerTitle ? readServerTitle() : '';
    document.title = kept || (title ? `${title} · ${BASE}` : BASE);
  }, [title, keepServerTitle]);
}
