import { useEffect, useState } from 'react';
import { api } from '../../api/client.js';
import { formatStorage } from '../../utils/bytes.js';
import { Mono } from '../ui/primitives.jsx';
import { when } from './usePagedList.js';

// Admin only: stored files still waiting to be deleted (GET /api/admin/file-deletions),
// and what the retention job deletes, or would delete while it is off.
const KINDS = {
  post: 'POST MEDIA', trace: 'UPLOAD LOG', render: 'JOB RESULT', gpu: 'EXTEND+ FILE', incoming: 'DIRECT UPLOAD', avatar: 'AVATAR',
};
const REASONS = { account: 'ACCOUNT DELETED', purge: 'PURGE MEDIA', retention: 'RETENTION', unclaimed: 'UPLOAD NEVER USED' };
const HELD = { removed_by_staff: 'REMOVED BY STAFF', open_report: 'AN OPEN REPORT', source_kept: 'SOURCE COPY KEPT BY STAFF' };
const posts = (count) => count + (count === 1 ? ' post' : ' posts');

export default function FileDeletionsCard() {
  const [data, setData] = useState(null);

  useEffect(() => {
    let live = true;
    api.get('/api/admin/file-deletions').then((result) => { if (live) setData(result); }).catch(() => {});
    return () => { live = false; };
  }, []);

  if (!data?.retention) return null;
  const { counts, items, retention, closed_accounts: closedAccounts } = data;
  const heldPosts = Object.values(retention.held).reduce((sum, count) => sum + count, 0);
  const listed = items.filter((item) => item.status !== 'pending');

  return (
    <div className="sx-ov">
      <section className="sx-ov-sec" id="sx-ov-file-deletions">
        <h2>FILE DELETIONS</h2>
        <p>Stored files of deleted accounts and purged posts. A failed delete is tried again by itself; files kept as evidence wait for PURGE MEDIA or for the report to close.</p>
        <div className="sx-ov-tiles">
          <div className={'sx-ov-tile' + (counts.failed ? ' sx-ov-tile-bad' : '')}>
            <span className="sx-ov-tile-label">FAILED</span><b className="sx-ov-big">{counts.failed}</b>
            <span className="sx-ov-note">tried again by themselves</span>
          </div>
          <div className="sx-ov-tile">
            <span className="sx-ov-tile-label">KEPT AS EVIDENCE</span><b className="sx-ov-big">{counts.held}</b>
            <span className="sx-ov-note">of deleted accounts and purged posts</span>
          </div>
          <div className="sx-ov-tile">
            <span className="sx-ov-tile-label">WAITING</span><b className="sx-ov-big">{counts.pending}</b>
            <span className="sx-ov-note">next pass, or a later clean-up check</span>
          </div>
          <div className="sx-ov-tile">
            <span className="sx-ov-tile-label">DELETED-POST RETENTION</span><b className="sx-ov-big">{retention.enabled ? 'ON' : 'OFF'}</b>
            <span className="sx-ov-note">
              {posts(retention.posts)} ({formatStorage(retention.bytes)}) deleted over {retention.days} days ago {retention.enabled ? 'go next' : 'would go'}; {posts(heldPosts)} ({formatStorage(retention.held_bytes)}) kept as evidence
            </span>
          </div>
        </div>
        {closedAccounts ? <p>{closedAccounts} accounts closed before this list existed still have stored files. Queue them with scripts/batch_purge_deleted_media.py.</p> : null}
        {listed.length ? (
          <ul className="sx-report-history" aria-label="Files not deleted yet">
            {listed.map((item) => (
              <li key={item.kind + item.target}>
                <Mono>
                  {KINDS[item.kind] || item.kind.toUpperCase()} {item.target} · {REASONS[item.reason] || item.reason.toUpperCase()} · {item.status === 'held'
                    ? 'KEPT: ' + (HELD[item.error] || 'EVIDENCE')
                    : 'FAILED ' + item.attempts + '× · ' + (item.error || 'NO DETAILS') + ' · NEXT TRY ' + when(item.next_try_at)}
                </Mono>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </div>
  );
}
