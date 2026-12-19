import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { api } from '../../api/client.js';
import { useAuth } from '../../hooks/AuthContext.jsx';
import { NOTICE_TEXT, REQUEST_STATUS, shortDate } from '../../utils/noticeText.js';

/*
 * The signed-in person's notices from ECHO staff (GET /api/notices) and their own support
 * requests with staff replies (GET /api/support/mine). Opening it marks the notices read.
 */
export default function SupportInbox() {
  const { refresh } = useAuth();
  const location = useLocation();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const noticesRef = useRef(null);

  useEffect(() => {
    let live = true;
    Promise.all([api.get('/api/notices'), api.get('/api/support/mine')])
      .then(([noticeList, mine]) => {
        if (!live) return;
        setData({ notices: noticeList?.notices || [], requests: mine?.requests || [] });
        if (noticeList?.unread) {
          // The header banner reads the count from /api/auth/me.
          api.post('/api/notices/read', {}).then(() => refresh?.()).catch(() => {});
        }
      })
      .catch(() => { if (live) setError(NOTICE_TEXT.loadFailed); });
    return () => { live = false; };
  }, [refresh]);

  // The banner links to /support#notices; the router does not scroll to a hash on its own.
  useEffect(() => {
    if (data && location.hash === '#notices') noticesRef.current?.scrollIntoView?.({ block: 'start' });
  }, [data, location.hash]);

  if (error) return <div className="sx-ps-feedback sx-ps-feedback--err sx-legal-section" role="alert">{error}</div>;
  if (!data) return null;
  return (
    <>
      <section className="sx-legal-section sx-support-inbox" id="notices" ref={noticesRef}>
        <h2>{NOTICE_TEXT.noticesTitle}</h2>
        {data.notices.length ? (
          <ul className="sx-support-list">
            {data.notices.map((notice) => (
              <li key={notice.id} className={notice.read ? '' : 'sx-support-unread'}>
                <div className="sx-support-item-head">
                  <strong>{notice.title}</strong>
                  <span className="sx-support-date">{shortDate(notice.created_at)}</span>
                </div>
                <p className="sx-support-body">{notice.body}</p>
                {notice.link ? <Link to={notice.link}>{notice.link_label}</Link> : null}
              </li>
            ))}
          </ul>
        ) : <p>{NOTICE_TEXT.noticesEmpty}</p>}
      </section>
      <section className="sx-legal-section sx-support-inbox" id="requests">
        <h2>{NOTICE_TEXT.requestsTitle}</h2>
        {data.requests.length ? (
          <ul className="sx-support-list">
            {data.requests.map((request) => (
              <li key={request.id}>
                <div className="sx-support-item-head">
                  <strong>{request.subject || request.category.replace('_', ' ').toUpperCase()}</strong>
                  <span className="sx-support-date">{REQUEST_STATUS[request.status] || request.status}</span>
                  <span className="sx-support-date">{shortDate(request.created_at)}</span>
                </div>
                {request.replies.length ? request.replies.map((reply, index) => (
                  <blockquote key={index} className="sx-support-reply">
                    <span>{NOTICE_TEXT.replyFrom} · {shortDate(reply.created_at)}</span>
                    <p className="sx-support-body">{reply.body}</p>
                  </blockquote>
                )) : <p className="sx-support-date">{NOTICE_TEXT.noReplyYet}</p>}
              </li>
            ))}
          </ul>
        ) : <p>{NOTICE_TEXT.requestsEmpty}</p>}
      </section>
    </>
  );
}
