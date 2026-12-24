import {
  FrameToView, LandingActions, LandingEnd, LandingFaq, LandingHead, LandingRow, LatestReels, OneLink,
} from '../components/landing/LandingKit.jsx';
import { EchoGlassLogo } from '../components/icons/EchoGlassLogo.jsx';
import { ABOUT_FAQ, ABOUT_INTRO, ABOUT_SECTIONS } from './aboutText.js';

const PICTURES = [<LatestReels />, <FrameToView />, null, <OneLink />];

/* About ECHO: what the app is and does. The server sends the same copy to crawlers (server/seo). */
export default function AboutPage() {
  return (
    <article className="sx-ld">
      <div className="sx-ld-opener">
        <LandingHead title="About ECHO Multiverse" intro={ABOUT_INTRO}><LandingActions /></LandingHead>
        <EchoGlassLogo className="sx-ld-mark" aria-hidden="true" />
      </div>
      {ABOUT_SECTIONS.map(([title, text], index) => (
        <LandingRow key={title} title={title} paragraphs={[text]}>{PICTURES[index]}</LandingRow>
      ))}
      <LandingFaq faq={ABOUT_FAQ} />
      <LandingEnd page="about" />
    </article>
  );
}
