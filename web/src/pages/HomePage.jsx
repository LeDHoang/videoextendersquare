import { Navigate } from 'react-router-dom';
import { hasSessionHint } from '../api/client.js';
import {
  FrameToView, LandingActions, LandingEnd, LandingHead, LandingRow, LatestReels, OneLink, TOWER,
} from '../components/landing/LandingKit.jsx';
import LookWindow from '../components/landing/LookWindow.jsx';
import { SectionSkeleton } from '../components/ui/Skeleton.jsx';
import { useAuth } from '../hooks/AuthContext.jsx';
import { HOME_HEADING, HOME_INTRO, HOME_SECTIONS } from './landingText.js';

const PICTURES = [<FrameToView />, <OneLink />, <LatestReels />];

/*
 * The home page for visitors who are not signed in; members go straight to the feed. It used to send
 * everyone to /reels, so search engines, which run the app, indexed "/" as an unlabelled video player.
 * It shows before the session check answers: robots.txt keeps /api/auth/me from Googlebot, so for it
 * the check never ends.
 */
export default function HomePage() {
  const { user, loading } = useAuth();
  if (user) return <Navigate to="/reels" replace />;
  if (loading && hasSessionHint()) return <SectionSkeleton label="Loading page" />;
  return (
    <article className="sx-ld">
      <LandingHead title={HOME_HEADING} intro={HOME_INTRO}><LandingActions /></LandingHead>
      <LookWindow scene={TOWER} />
      {HOME_SECTIONS.map(([title, paragraphs], index) => (
        <LandingRow key={title} title={title} paragraphs={paragraphs}>{PICTURES[index]}</LandingRow>
      ))}
      <LandingEnd />
    </article>
  );
}
