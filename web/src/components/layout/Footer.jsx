import { NavLink } from 'react-router-dom';
import { AnimatedEchoLogo } from '../icons/AnimatedEchoLogo.jsx';

export default function Footer() {
  return (
    <footer className="sx-footer">
      <div className="sx-footer-inner">
        <NavLink to="/reels" className="sx-footer-brand" title="ECHO 2K Engine">
          <AnimatedEchoLogo className="sx-footer-logo" />
          <span className="sx-wordmark" data-echo="ECHO">ECHO</span>
        </NavLink>
        <p className="sx-footer-legal">
          © {new Date().getFullYear()} ECHO Inc. · <NavLink to="/about" className="sx-footer-link">ABOUT</NavLink> · <NavLink to="/share-vr180-360-video" className="sx-footer-link">SHARE VR180 &amp; 360° VIDEO</NavLink> · <NavLink to="/vr-social-media" className="sx-footer-link">VR SOCIAL MEDIA</NavLink> · <NavLink to="/terms" className="sx-footer-link">TERMS</NavLink> · <NavLink to="/privacy" className="sx-footer-link">PRIVACY</NavLink> · <NavLink to="/rules" className="sx-footer-link">RULES</NavLink> · <NavLink to="/child-safety" className="sx-footer-link">CHILD SAFETY</NavLink> · <NavLink to="/delete-account" className="sx-footer-link">DELETE ACCOUNT</NavLink> · <NavLink to="/pricing" className="sx-footer-link">PRICING</NavLink> · <NavLink to="/support" className="sx-footer-link">SUPPORT</NavLink>
        </p>
      </div>
    </footer>
  );
}
