import { NavLink } from 'react-router-dom';
import { AnimatedEchoLogo } from '../icons/AnimatedEchoLogo.jsx';
import { RawIcon } from '../icons/RawIcon.jsx';
import instagram from '../icons/svg/social-instagram.svg?raw';
import reddit from '../icons/svg/social-reddit.svg?raw';
import x from '../icons/svg/social-x.svg?raw';
import { useT } from '../../i18n/index.jsx';

const SOCIALS = [
  ['ECHO on X', 'https://x.com/EchoMultiHQ', x],
  ['ECHO on Instagram', 'https://www.instagram.com/echomultiversehq/', instagram],
  ['ECHO on Reddit', 'https://www.reddit.com/user/JackHoangEcho/', reddit],
];

const LINKS = [
  ['/about', 'footer.about'],
  ['/share-vr180-360-video', 'footer.share'],
  ['/vr-social-media', 'footer.vrSocial'],
  ['/vr180-videos', 'footer.vr180'],
  ['/360-videos', 'footer.v360'],
  ['/guides', 'footer.guides'],
  ['/terms', 'footer.terms'],
  ['/privacy', 'footer.privacy'],
  ['/rules', 'footer.rules'],
  ['/pricing', 'footer.pricing'],
  ['/support', 'footer.support'],
];

export default function Footer() {
  const t = useT();
  return (
    <footer className="sx-footer">
      <div className="sx-footer-inner">
        <div className="sx-footer-id">
          <NavLink to="/reels" className="sx-footer-brand" title="ECHO 2K Engine">
            <AnimatedEchoLogo className="sx-footer-logo" />
            <span className="sx-wordmark" data-echo="ECHO">ECHO</span>
          </NavLink>
          <div className="sx-footer-socials">
            {SOCIALS.map(([name, href, icon]) => (
              <a key={href} href={href} className="sx-footer-social" aria-label={name} title={name} target="_blank" rel="noreferrer">
                <RawIcon src={icon} />
              </a>
            ))}
          </div>
        </div>
        <p className="sx-footer-legal">
          © {new Date().getFullYear()} ECHO Inc.
          {LINKS.map(([to, key]) => (
            <span key={to}> · <NavLink to={to} className="sx-footer-link">{t(key)}</NavLink></span>
          ))}
        </p>
      </div>
    </footer>
  );
}
