import {
  IndustrialAboutIcon,
  IndustrialCreditsIcon,
  IndustrialExploreIcon,
  IndustrialImageIcon,
  IndustrialMessageIcon,
  IndustrialProfileIcon,
  IndustrialReelsIcon,
  IndustrialSavedIcon,
  IndustrialSettingsIcon,
  IndustrialStaffIcon,
  IndustrialUploadIcon,
  IndustrialVideoIcon,
} from '../icons/index.jsx';

/**
 * The app's destinations, each with the one label every place uses for it: the header,
 * the sidebar (the drawer below 900px), the phone tab bar and the account menu. Each place
 * picks the ones it shows, in its own order. CSS sets the case (most draw them in capitals).
 * label is the English text; places show t(key), its translation (web/src/i18n).
 */
export const NAV = {
  reels: { to: '/reels', label: 'Reels', key: 'nav.reels', Icon: IndustrialReelsIcon },
  explore: { to: '/explore', label: 'Explore', key: 'nav.explore', Icon: IndustrialExploreIcon },
  upload: { to: '/upload', label: 'Upload', key: 'nav.upload', Icon: IndustrialUploadIcon },
  messages: { to: '/messages', label: 'Messages', key: 'nav.messages', Icon: IndustrialMessageIcon },
  credits: { to: '/wallet', label: 'Credits', key: 'nav.credits', Icon: IndustrialCreditsIcon }, // TEMP glyph — final art to follow
  image: { to: '/image', label: 'Image', key: 'nav.image', Icon: IndustrialImageIcon, adminOnly: true },
  video: { to: '/video', label: 'Video', key: 'nav.video', Icon: IndustrialVideoIcon, adminOnly: true },
  settings: { to: '/settings/profile', label: 'Settings', key: 'nav.settings', Icon: IndustrialSettingsIcon },
  staff: { to: '/moderation', label: 'Staff', key: 'nav.staff', Icon: IndustrialStaffIcon },
  about: { to: '/about', label: 'About', key: 'nav.about', Icon: IndustrialAboutIcon },
};

export const HEADER_NAV = [NAV.reels, NAV.explore];

export const SIDEBAR_NAV = [NAV.reels, NAV.explore, NAV.messages, NAV.upload, NAV.image, NAV.video];

export const BOTTOM_NAV = [NAV.reels, NAV.explore, NAV.upload, NAV.messages];

// The signed-in user's saved reels and packs: the SAVED tab of their own profile.
export function savedNav(user) {
  return { to: '/profile/' + encodeURIComponent(user.username) + '?tab=saved', label: 'Saved', key: 'nav.saved', Icon: IndustrialSavedIcon };
}

// The account menu: the user's own profile and saved reels, then settings and, for staff, moderation.
// Credits is not a row: the balance in the menu head links there.
export function accountNav(user) {
  const profile = '/profile/' + encodeURIComponent(user.username);
  return [
    { to: profile, label: 'Profile', key: 'nav.profile', Icon: IndustrialProfileIcon },
    savedNav(user),
    NAV.settings,
    ...(user.can_moderate ? [NAV.staff] : []),
  ];
}
