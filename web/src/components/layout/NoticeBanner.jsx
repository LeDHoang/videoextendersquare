import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../../hooks/AuthContext.jsx';
import { NOTICE_TEXT } from '../../utils/noticeText.js';

/** Unread notices from ECHO staff (count from /api/auth/me): a link to read them on the Support page. */
export default function NoticeBanner() {
  const { user } = useAuth();
  const location = useLocation();
  const count = user?.unread_notices || 0;
  if (!count || location.pathname.startsWith('/support')) return null;
  return (
    <div className="sx-notice-banner" role="status">
      <span>{NOTICE_TEXT.banner(count)}</span>
      <Link to="/support#notices">{NOTICE_TEXT.bannerLink}</Link>
    </div>
  );
}
