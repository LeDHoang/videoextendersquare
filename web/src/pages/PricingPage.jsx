import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client.js';
import { useAuth } from '../hooks/AuthContext.jsx';
import { PACK_BLURBS, PACK_NAMES } from '../utils/creditPacks.js';

/*
 * Public pricing. Packs come from /api/billing/catalog and example job prices
 * from /api/billing/price-examples, which prices every credit model through the
 * real quote functions, so no figure here is hand-written. Buying happens on
 * /wallet; this page only links there.
 */

const BUY_PATH = '/wallet#add-credits';

const TASKS = [
  { id: 'video_extend', title: 'Widen a video', note: (r) => `${r.video.seconds} s vertical clip (${r.video.width}×${r.video.height}) filled to square` },
  { id: 'video_upscale', title: 'Upscale a video', note: (r) => `The same ${r.video.seconds} s clip, upscaled` },
  { id: 'video_extend_plus', title: 'Make a 180° VR video', note: () => 'Any clip of 1–15 s, one flat price, delivered in 4K' },
  { id: 'image_extend', title: 'Widen a photo', note: (r) => `Vertical photo (${r.image.width}×${r.image.height}) filled to square` },
  { id: 'image_upscale', title: 'Upscale a photo', note: () => 'The same photo, upscaled' },
];

const formatCredits = (value) => Number(value).toLocaleString();
const formatOption = (option) => String(option || '').replace(/k$/i, 'K');

function Section({ title, note, children }) {
  const titleId = useId();
  return (
    <section className="sx-cr-section" aria-labelledby={titleId}>
      <header className="sx-cr-section-head">
        <h2 id={titleId}>{title}</h2>
        {note ? <span className="sx-cr-section-note">{note}</span> : null}
      </header>
      {children}
    </section>
  );
}

function TaskGroup({ task, reference, rows }) {
  const titleId = useId();
  return (
    <section className="sx-pr-group" aria-labelledby={titleId}>
      <h3 id={titleId}>{task.title}</h3>
      <p className="sx-cr-fine">{task.note(reference)}</p>
      <ul className="sx-cr-ledger">
        {rows.map((row) => (
          <li className="sx-cr-row sx-pr-row" key={row.model}>
            <div className="sx-cr-row-main">
              <span className="sx-cr-row-label">{row.label}</span>
              {row.option ? <span className="sx-cr-row-note">{formatOption(row.option)}</span> : null}
            </div>
            <div className="sx-cr-row-delta">{formatCredits(row.credits)} credits<small>${row.usd}</small></div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function PricingPage() {
  const { user } = useAuth();
  const [catalog, setCatalog] = useState(null);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [examples, setExamples] = useState(null);
  const [examplesFailed, setExamplesFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.get('/api/billing/catalog')
      .then((body) => { if (!cancelled) setCatalog(body); })
      .catch(() => { if (!cancelled) setCatalogFailed(true); });
    api.get('/api/billing/price-examples')
      .then((body) => { if (!cancelled) setExamples(body); })
      .catch(() => { if (!cancelled) setExamplesFailed(true); });
    return () => { cancelled = true; };
  }, []);

  const packs = catalog?.packs || [];
  const buying = Boolean(catalog?.credits_enabled && catalog?.stripe_enabled);
  const featuredId = packs.length >= 3 ? packs[1].id : null;
  const buyLink = user ? BUY_PATH : '/signup?next=' + encodeURIComponent(BUY_PATH);

  return (
    <div className="sx-ps sx-cr sx-pr">
      <header className="sx-ps-head">
        <div>
          <h1 className="sx-cr-title">Pricing</h1>
          <div className="sx-cr-kicker">Free to watch. Pay only when you transform a clip with cloud AI.</div>
        </div>
      </header>

      <Section title="Free">
        <ul className="sx-pr-free">
          <li>Watching reels, Explore and Reel Packs, on a phone, a laptop or a headset.</li>
          <li>Posting, sharing, likes, comments and messages.</li>
          <li>Processing that runs on ECHO&apos;s own server when you upload.</li>
        </ul>
        {catalog?.reel_rewards_enabled ? (
          <p className="sx-cr-fine">Signed-in viewers also earn a few credits a day for watching reels.</p>
        ) : null}
      </Section>

      <Section title="Credit packs" note="One-time purchase · credits never expire">
        {catalogFailed ? <div className="sx-ps-feedback sx-ps-feedback--err" role="alert">Credit packs couldn&apos;t load. Reload the page to try again.</div> : null}
        {!catalog && !catalogFailed ? <div className="sx-ps-hint" role="status">Loading credit packs…</div> : null}
        {catalog && !buying ? <p className="sx-cr-copy">Buying credits opens soon. These are the packs it will start with.</p> : null}
        {packs.length ? (
          <div className="sx-cr-packs">
            {packs.map((pack) => {
              const bonus = Math.max(0, Number(pack.credits) - Number(pack.amount_cents));
              const featured = pack.id === featuredId;
              const price = `$${(pack.amount_cents / 100).toFixed(pack.amount_cents % 100 ? 2 : 0)}`;
              return (
                <article className={'sx-cr-pack' + (featured ? ' sx-cr-pack--featured' : '')} key={pack.id} data-testid="pricing-pack">
                  <div className="sx-cr-pack-tag">{featured ? 'Most popular' : (PACK_NAMES[pack.id] || pack.label)}</div>
                  <div className="sx-pr-price">{price}</div>
                  <div className="sx-cr-pack-credits"><b>{formatCredits(pack.credits)}</b> credits</div>
                  {bonus > 0 ? <div className="sx-cr-bonus">+{formatCredits(bonus)} bonus</div> : null}
                  <p className="sx-cr-pack-blurb">{PACK_BLURBS[pack.id] || 'One-time purchase. Credits never expire.'}</p>
                  {buying && pack.configured ? (
                    <Link
                      to={buyLink}
                      className={'sx-ps-btn sx-ps-btn--block' + (featured ? ' sx-ps-btn--primary' : '')}
                      aria-label={`${user ? 'Buy' : 'Get started with'} ${formatCredits(pack.credits)} credits for ${price}`}
                    >
                      {user ? 'Buy' : 'Get started'}
                    </Link>
                  ) : null}
                </article>
              );
            })}
          </div>
        ) : null}
        <p className="sx-cr-fine">
          1 credit = $0.01 of cloud work. Credits are non-transferable and have no cash value.
          See the <Link to="/terms">Terms</Link> for refunds.
        </p>
      </Section>

      <Section title="What a job costs" note="Live prices">
        {examplesFailed ? <div className="sx-ps-feedback sx-ps-feedback--err" role="alert">Example prices couldn&apos;t load. Reload the page to try again.</div> : null}
        {!examples && !examplesFailed ? <div className="sx-ps-hint" role="status">Loading example prices…</div> : null}
        {examples ? (
          <div className="sx-pr-groups">
            {TASKS.map((task) => {
              const rows = examples.examples.filter((row) => row.task === task.id);
              return rows.length ? <TaskGroup key={task.id} task={task} reference={examples.reference} rows={rows} /> : null;
            })}
          </div>
        ) : null}
        <p className="sx-cr-fine">
          Prices follow each AI model&apos;s current rate and the length and size of your file. You see the exact
          price before every job, and it holds for 10 minutes. You can also run jobs on your own fal.ai key and
          pay fal directly{user ? <> (<Link to="/wallet#fal-key">My Fal key</Link>)</> : null}.
        </p>
      </Section>
    </div>
  );
}
