import {
  FileGuide, LandingActions, LandingEnd, LandingFaq, LandingHead, LandingRow, LatestReels, OneLink, ROCKET,
} from '../components/landing/LandingKit.jsx';
import LookWindow from '../components/landing/LookWindow.jsx';
import {
  SHARE_FAQ, SHARE_HEADING, SHARE_INTRO, SHARE_SECTIONS,
  SOCIAL_FAQ, SOCIAL_HEADING, SOCIAL_INTRO, SOCIAL_SECTIONS,
} from './landingText.js';

/* The search landing pages. The server sends the same copy to crawlers (server/seo/pages.py LANDING_PAGES). */

function SharePage() {
  const [[filesTitle, [filesIntro, ...captions]], [stepsTitle, steps], formats, fit, wrong, watch] = SHARE_SECTIONS;
  return (
    <article className="sx-ld">
      <LandingHead title={SHARE_HEADING} intro={SHARE_INTRO}><LandingActions /></LandingHead>
      <LandingRow title={filesTitle} paragraphs={[filesIntro]}><FileGuide captions={captions} /></LandingRow>
      <LandingRow title={stepsTitle}>
        <ol className="sx-ld-steps">
          {/* The crawler text numbers the steps itself; here the list does. */}
          {steps.map((text) => <li key={text}>{text.replace(/^\d+\. /, '')}</li>)}
        </ol>
      </LandingRow>
      {[formats, fit, wrong].map(([title, paragraphs]) => <LandingRow key={title} title={title} paragraphs={paragraphs} />)}
      <LandingRow title={watch[0]} paragraphs={watch[1]}><OneLink /></LandingRow>
      <LandingFaq faq={SHARE_FAQ} />
      <LandingEnd page="share" />
    </article>
  );
}

function SocialPage() {
  const [kinds, whatYouCanDo, ...rest] = SOCIAL_SECTIONS;
  return (
    <article className="sx-ld">
      <LandingHead title={SOCIAL_HEADING} intro={SOCIAL_INTRO}><LandingActions /></LandingHead>
      <LookWindow scene={ROCKET} />
      <LandingRow title={kinds[0]} paragraphs={kinds[1]} />
      <LandingRow title={whatYouCanDo[0]} paragraphs={whatYouCanDo[1]}><LatestReels /></LandingRow>
      {rest.map(([title, paragraphs]) => <LandingRow key={title} title={title} paragraphs={paragraphs} />)}
      <LandingFaq faq={SOCIAL_FAQ} />
      <LandingEnd page="social" />
    </article>
  );
}

export default function LandingPage({ page }) {
  return page === 'share' ? <SharePage /> : <SocialPage />;
}
