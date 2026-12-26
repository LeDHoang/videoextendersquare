import { NavLink } from 'react-router-dom';
import { AnimatedEchoLogo } from '../icons/AnimatedEchoLogo.jsx';
import { RawIcon } from '../icons/RawIcon.jsx';
import instagram from '../icons/svg/social-instagram.svg?raw';
import reddit from '../icons/svg/social-reddit.svg?raw';
import x from '../icons/svg/social-x.svg?raw';

const SOCIALS = [
  ['ECHO on X', 'https://x.com/EchoMultiHQ', x],
  ['ECHO on Instagram', 'https://www.instagram.com/echomultiversehq/', instagram],
  ['ECHO on Reddit', 'https://www.reddit.com/user/JackHoangEcho/', reddit],
];

export default function Footer() {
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
          © {new Date().getFullYear()} ECHO Inc. · <NavLink to="/about" className="sx-footer-link">ABOUT</NavLink> · <NavLink to="/share-vr180-360-video" className="sx-footer-link">SHARE VR180 &amp; 360° VIDEO</NavLink> · <NavLink to="/vr-social-media" className="sx-footer-link">VR SOCIAL MEDIA</NavLink> · <NavLink to="/vr180-videos" className="sx-footer-link">VR180 VIDEOS</NavLink> · <NavLink to="/360-videos" className="sx-footer-link">360° VIDEOS</NavLink> · <NavLink to="/guides" className="sx-footer-link">GUIDES</NavLink> · <NavLink to="/terms" className="sx-footer-link">TERMS</NavLink> · <NavLink to="/privacy" className="sx-footer-link">PRIVACY</NavLink> · <NavLink to="/rules" className="sx-footer-link">RULES</NavLink> · <NavLink to="/pricing" className="sx-footer-link">PRICING</NavLink> · <NavLink to="/support" className="sx-footer-link">SUPPORT</NavLink>
        </p>
      </div>
    </footer>
  );
}
