import { Suspense, lazy, useEffect } from 'react';
import { Routes, Route, useLocation, useNavigationType } from 'react-router-dom';
import AppShell from './components/layout/AppShell.jsx';
import { SectionSkeleton } from './components/ui/Skeleton.jsx';
import RequireAuth from './components/auth/RequireAuth.jsx';
import { useDocumentTitle, routeTitle, leaveServerTitle } from './hooks/useDocumentTitle.js';
import { useI18n } from './i18n/index.jsx';

const HomePage = lazy(() => import('./pages/HomePage.jsx'));
const LandingPage = lazy(() => import('./pages/LandingPage.jsx'));
const WatchPage = lazy(() => import('./pages/WatchPage.jsx'));
const GuidesPage = lazy(() => import('./pages/GuidePage.jsx').then((module) => ({ default: module.GuidesPage })));
const GuidePage = lazy(() => import('./pages/GuidePage.jsx'));
const ImagePage = lazy(() => import('./pages/ImagePage.jsx'));
const VideoPage = lazy(() => import('./pages/VideoPage.jsx'));
const ReelsPage = lazy(() => import('./pages/ReelsPage.jsx'));
const ImmersivePreviewPage = lazy(() => import('./pages/ImmersivePreviewPage.jsx'));
const ExplorePage = lazy(() => import('./pages/ExplorePage.jsx'));
const TagExplorePage = lazy(() => import('./pages/TagExplorePage.jsx'));
const LocationExplorePage = lazy(() => import('./pages/LocationExplorePage.jsx'));
const UploadPage = lazy(() => import('./pages/UploadPage.jsx'));
const AuthPage = lazy(() => import('./pages/AuthPage.jsx'));
const ProfilePage = lazy(() => import('./pages/ProfilePage.jsx'));
const PackPage = lazy(() => import('./pages/PackPage.jsx'));
const PackEditorPage = lazy(() => import('./pages/PackEditorPage.jsx'));
const ProfileSettingsPage = lazy(() => import('./pages/ProfileSettingsPage.jsx'));
const MessagesPage = lazy(() => import('./pages/MessagesPage.jsx'));
const WalletPage = lazy(() => import('./pages/WalletPage.jsx'));

const PasswordResetPage = lazy(() => import('./pages/PasswordResetPage.jsx'));
const VerifyEmailPage = lazy(() => import('./pages/VerifyEmailPage.jsx'));
const ConfirmEmailPage = lazy(() => import('./pages/ConfirmEmailPage.jsx'));
const ModerationPage = lazy(() => import('./pages/ModerationPage.jsx'));
const TermsPage = lazy(() => import('./pages/TermsPage.jsx'));
const PrivacyPage = lazy(() => import('./pages/PrivacyPage.jsx'));
const RulesPage = lazy(() => import('./pages/RulesPage.jsx'));
const AboutPage = lazy(() => import('./pages/AboutPage.jsx'));
const PricingPage = lazy(() => import('./pages/PricingPage.jsx'));
const SupportPage = lazy(() => import('./pages/SupportPage.jsx'));
const NotFoundPage = lazy(() => import('./pages/NotFoundPage.jsx'));
export default function App() {
  const { pathname } = useLocation();
  const navigationType = useNavigationType();
  // A link click (PUSH) leaves the page the server titled; the "/" -> "/reels" redirect of a signed-in visitor is a REPLACE and does not.
  useEffect(() => {
    if (navigationType === 'PUSH') leaveServerTitle();
  }, [navigationType, pathname]);
  useI18n(); // the title follows a change of language
  useDocumentTitle(routeTitle(pathname), { keepServerTitle: true });
  return (
    <Suspense fallback={<SectionSkeleton label="Loading page" />}>
      <Routes>
        <Route element={<AppShell />}>
          <Route index element={<HomePage />} />
          <Route path="/share-vr180-360-video" element={<LandingPage page="share" />} />
          <Route path="/vr-social-media" element={<LandingPage page="social" />} />
          <Route path="/vr180-videos" element={<WatchPage key="vr180" path="/vr180-videos" />} />
          <Route path="/360-videos" element={<WatchPage key="360" path="/360-videos" />} />
          <Route path="/guides" element={<GuidesPage />} />
          <Route path="/guides/:slug" element={<GuidePage />} />
          <Route path="/image" element={<RequireAuth adminOnly><ImagePage /></RequireAuth>} />
          <Route path="/video" element={<RequireAuth adminOnly><VideoPage /></RequireAuth>} />
          <Route path="/reels" element={<ReelsPage />} />
          <Route path="/reels/:postId" element={<ReelsPage />} />
          <Route path="/reels/immersive-preview" element={<RequireAuth adminOnly><ImmersivePreviewPage /></RequireAuth>} />
          <Route path="/explore" element={<ExplorePage />} />
          <Route path="/explore/tag/:tag" element={<TagExplorePage />} />
          <Route path="/explore/location/:key" element={<LocationExplorePage />} />
          <Route path="/login" element={<AuthPage mode="login" />} />
          <Route path="/signup" element={<AuthPage mode="register" />} />
          <Route path="/verify-email" element={<VerifyEmailPage />} />
          <Route path="/confirm-email" element={<ConfirmEmailPage />} />
          <Route path="/forgot-password" element={<PasswordResetPage requestOnly />} />
          <Route path="/reset-password" element={<PasswordResetPage />} />
          <Route path="/profile/:username" element={<ProfilePage />} />
          <Route path="/packs/new" element={<RequireAuth><PackEditorPage /></RequireAuth>} />
          <Route path="/packs/:packId/edit" element={<RequireAuth><PackEditorPage /></RequireAuth>} />
          <Route path="/packs/:packId" element={<PackPage />} />
          <Route path="/settings/profile" element={<RequireAuth><ProfileSettingsPage /></RequireAuth>} />
          <Route path="/messages" element={<RequireAuth><MessagesPage /></RequireAuth>} />
          <Route path="/wallet" element={<RequireAuth><WalletPage /></RequireAuth>} />
          <Route path="/messages/:conversationId" element={<RequireAuth><MessagesPage /></RequireAuth>} />
          <Route path="/upload" element={<RequireAuth><UploadPage /></RequireAuth>} />
          <Route path="/terms" element={<TermsPage />} />
          <Route path="/privacy" element={<PrivacyPage />} />
          <Route path="/rules" element={<RulesPage />} />
          <Route path="/about" element={<AboutPage />} />
          <Route path="/pricing" element={<PricingPage />} />
          <Route path="/support" element={<SupportPage />} />
          <Route path="/moderation" element={<RequireAuth><ModerationPage /></RequireAuth>} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
    </Suspense>
  );
}
