import { Link, useParams } from 'react-router-dom';
import { FrameToView, LandingEnd, LandingFaq, LandingHead, LandingRow, OneLink } from '../components/landing/LandingKit.jsx';
import GUIDES from '../content/guides.json';
import NotFoundPage from './NotFoundPage.jsx';

const FIGURES = { frame: <FrameToView />, screens: <OneLink /> };
// What kind of piece an entry is, shown over its summary and by its date.
const KINDS = { article: 'Article', answer: 'Question' };
const kindOf = (guide) => KINDS[guide.kind] || 'Guide';
const day = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

function GuideTable({ table }) {
  return (
    <div className="sx-ld-table">
      <table>
        <thead><tr>{table.head.map((text) => <th key={text} scope="col">{text}</th>)}</tr></thead>
        <tbody>
          {table.rows.map((row) => (
            <tr key={row[0]}>{row.map((text, index) => (index ? <td key={table.head[index]}>{text}</td> : <th key={text} scope="row">{text}</th>))}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* All guides, in the file's order. The server sends the same copy to crawlers (server/seo/pages.py _guides). */
export function GuidesPage() {
  return (
    <article className="sx-ld">
      <LandingHead title="Guides to VR180 and 360° video" intro="How-tos, short answers and articles for people who film, edit and share immersive video. Where we can test something, we do, and show the numbers." />
      <ul className="sx-ld-posts">
        {GUIDES.map((guide) => (
          <li key={guide.slug}>
            <Link to={`/guides/${guide.slug}`}><h2>{guide.heading}</h2></Link>
            <div>
              <p className="sx-ld-kind">{kindOf(guide)}</p>
              <p>{guide.summary}</p>
            </div>
          </li>
        ))}
      </ul>
      <LandingEnd page="guides" />
    </article>
  );
}

/* One guide (web/src/content/guides.json). The server sends the same copy to crawlers (server/seo/pages.py _guide). */
export default function GuidePage() {
  const { slug } = useParams();
  const guide = GUIDES.find((item) => item.slug === slug);
  if (!guide) return <NotFoundPage />;
  return (
    <article className="sx-ld">
      <LandingHead title={guide.heading} intro={guide.intro}>
        <p className="sx-ld-date">{kindOf(guide)} · <time dateTime={guide.published}>{day(guide.published)}</time> · <Link to="/guides">All guides</Link></p>
      </LandingHead>
      {guide.sections.map((section) => (
        <LandingRow key={section.heading} title={section.heading} paragraphs={section.paragraphs}>
          {section.steps ? <ol className="sx-ld-steps">{section.steps.map((text) => <li key={text}>{text}</li>)}</ol> : null}
          {section.table ? <GuideTable table={section.table} /> : null}
          {section.code ? <pre className="sx-ld-code"><code>{section.code}</code></pre> : null}
          {section.after || section.links ? (
            <div className="sx-ld-text sx-ld-after">
              {section.after?.map((text) => <p key={text}>{text}</p>)}
              {section.links?.map(([text, href]) => (
                <p key={href}>{href.startsWith('/') ? <Link to={href}>{text}</Link> : <a href={href}>{text}</a>}</p>
              ))}
            </div>
          ) : null}
          {section.figure ? FIGURES[section.figure] : null}
        </LandingRow>
      ))}
      {guide.faq ? <LandingFaq faq={guide.faq} /> : null}
      <LandingEnd page="guides" />
    </article>
  );
}
