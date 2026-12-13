import { Link } from 'react-router-dom';
import { Section } from '../components/legal/LegalKit.jsx';
import { ABOUT_FAQ, ABOUT_INTRO, ABOUT_SECTIONS } from './aboutText.js';

/* About ECHO: what the app is and does. The server sends the same copy to crawlers (server/seo). */
export default function AboutPage() {
  return (
    <article className="sx-legal">
      <header className="sx-ps-head">
        <div>
          <h1 className="sx-ps-title">ABOUT ECHO</h1>
          <div className="sx-ps-kicker">{ABOUT_INTRO}</div>
        </div>
      </header>

      {ABOUT_SECTIONS.map(([heading, text], index) => (
        <Section key={heading} id={`about-${index + 1}`} title={heading}>
          <p>{text}</p>
        </Section>
      ))}

      <Section id="about-faq" title="Questions">
        <dl>
          {ABOUT_FAQ.map(([question, answer]) => (
            <div key={question}>
              <dt><strong>{question}</strong></dt>
              <dd>{answer}</dd>
            </div>
          ))}
        </dl>
        <p>
          <Link to="/pricing">Pricing</Link> · <Link to="/reels">Watch reels</Link> · <Link to="/explore">Explore</Link>
        </p>
      </Section>
    </article>
  );
}
