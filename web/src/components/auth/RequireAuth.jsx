import { Navigate, useLocation } from 'react-router-dom';
import { SectionSkeleton } from '../ui/Skeleton.jsx';
import { Button } from '../ui/controls.jsx';
import { EmptyState } from '../ui/primitives.jsx';
import { useAuth } from '../../hooks/AuthContext.jsx';

export default function RequireAuth({ children, adminOnly = false }) {
  const { user, loading, unreachable, refresh } = useAuth();
  const location = useLocation();
  // The account check keeps retrying: the session is not lost, so this is no reason to sign in again.
  if (loading && unreachable) {
    return (
      <EmptyState title="CAN’T REACH ECHO" text="Your session is safe. ECHO will keep trying to connect.">
        <Button onClick={() => refresh()}>RETRY</Button>
      </EmptyState>
    );
  }
  if (loading) return <SectionSkeleton label="Checking account" />;
  if (!user) {
    const next = location.pathname + location.search;
    return <Navigate to={'/login?next=' + encodeURIComponent(next)} replace />;
  }
  if (adminOnly && user.role !== 'admin') return <Navigate to="/reels" replace />;
  return children;
}
