import { useEffect, useState } from 'react';
import { api } from '../../api/client.js';
import { Button } from '../ui/controls.jsx';
import StaffActionDialog from './StaffActionDialog.jsx';
import { when } from './usePagedList.js';

// Admin only: the Extend+ pause, today's GPU spend and its dispatcher (GET/PUT /api/admin/extend-plus).
// The dispatcher pauses itself on a full day or a provider sign-in error; only staff clear a pause.
const REASONS = {
  admin: 'Paused by staff.',
  daily_spend: "No room left under today's ceiling for one more run.",
  auth: 'The GPU provider refused our sign-in. Check its token first.',
};

const usd = (value) => '$' + Number(value || 0).toFixed(2);

export default function ExtendPlusCard() {
  const [state, setState] = useState(null);
  const [dialog, setDialog] = useState(null);

  useEffect(() => {
    let live = true;
    api.get('/api/admin/extend-plus').then((result) => { if (live) setState(result); }).catch(() => {});
    return () => { live = false; };
  }, []);

  if (!state?.enabled) return null;

  const { paused } = state;
  const flip = () => setDialog({
    title: (paused ? 'RESUME' : 'PAUSE') + ' EXTEND+',
    text: !paused
      ? 'New jobs are refused and no GPU run starts. Runs in progress finish. Queued jobs wait, then expire after 60 min with their credits returned.'
      : state.pauses_again
        ? "Today's spend leaves no room for one more run, so it pauses again within seconds. Raise SX_EXTEND_PLUS_DAILY_USD, or wait for 00:00 UTC."
        : 'New jobs are taken again and queued jobs start.',
    confirmLabel: paused ? 'RESUME' : 'PAUSE',
    onSubmit: async (values) => {
      setState(await api.put('/api/admin/extend-plus', { [paused ? 'unpause' : 'pause']: true, ...values }));
    },
  });

  const tiles = [
    {
      label: 'DISPATCH', bad: Boolean(paused), value: paused ? 'PAUSED' : 'RUNNING',
      note: paused ? (REASONS[paused.reason] || paused.reason) + ' Since ' + when(paused.at) + ' UTC.' : 'New jobs are taken and run.',
      action: <Button onClick={flip}>{paused ? 'RESUME' : 'PAUSE'}</Button>,
    },
    {
      label: 'GPU SPEND TODAY', bad: state.pauses_again, value: usd(state.spend_usd_today) + (state.ceiling_usd ? ' / ' + usd(state.ceiling_usd) : ''),
      note: 'Up to ' + usd(state.in_flight_usd) + ' more for runs in progress. ' + (state.ceiling_usd ? 'Resets at 00:00 UTC.' : 'No daily ceiling is set.'),
    },
    {
      label: 'DISPATCHER', bad: !state.dispatcher_alive, value: state.dispatcher_alive ? 'ONLINE' : 'OFFLINE',
      note: (state.dispatcher_seen_at ? 'Last seen ' + when(state.dispatcher_seen_at) + ' UTC.' : 'Never seen.') + (state.dispatcher_alive ? '' : ' New jobs are refused until it is back.'),
    },
  ];

  return (
    <div className="sx-ov">
      <section className="sx-ov-sec" id="sx-ov-extend-plus">
        <h2>EXTEND+</h2>
        <p>Paid 180° jobs on a rented GPU. It pauses itself when the day&apos;s spend is used up or the provider refuses our sign-in.</p>
        <div className="sx-ov-tiles">
          {tiles.map((tile) => (
            <div key={tile.label} className={'sx-ov-tile' + (tile.bad ? ' sx-ov-tile-bad' : '')}>
              <span className="sx-ov-tile-label" data-state={tile.bad ? 'bad' : 'ok'}><i className="sx-ov-dot" />{tile.label}</span>
              <b className="sx-ov-big">{tile.value}</b>
              <span className="sx-ov-note">{tile.note}</span>
              {tile.action}
            </div>
          ))}
        </div>
      </section>
      {dialog ? <StaffActionDialog {...dialog} onClose={() => setDialog(null)} /> : null}
    </div>
  );
}
