import { lazy, Suspense, type ReactNode } from 'react';
import { Navigate, Outlet, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { useSession, WorkspaceProvider } from './lib/session';
import { store } from './lib/storage';
import { Loading } from './ui/kit';
import { Shell } from './shell/Shell';
import { ForgotPassword, Login, Signup } from './pages/Auth';
import { InvitePage } from './pages/Invite';
import { Welcome } from './pages/Welcome';
import { Home } from './pages/Home';
import { ConsentBanner } from './ui/ConsentBanner';

const CookiesPage = lazy(() => import('./pages/Cookies'));
const ConsentPage = lazy(() => import('./pages/Consent'));
const PrivacyPage = lazy(() => import('./pages/Consent').then((m) => ({ default: m.PrivacyPage })));
const TermsPage = lazy(() => import('./pages/Consent').then((m) => ({ default: m.TermsPage })));

const Inbox = lazy(() => import('./pages/Inbox'));
const Team = lazy(() => import('./pages/Team'));
const People = lazy(() => import('./pages/People'));
const Bookings = lazy(() => import('./pages/Bookings'));
const AgentPage = lazy(() => import('./pages/Agent'));
const Apps = lazy(() => import('./pages/Apps'));
const Calls = lazy(() => import('./pages/Calls'));
const Knowledge = lazy(() => import('./pages/Knowledge'));
const Assistant = lazy(() => import('./pages/Assistant'));
const Automations = lazy(() => import('./pages/Automations'));
const AutomationEditor = lazy(() => import('./pages/AutomationEditor'));
const Approvals = lazy(() => import('./pages/Approvals'));
const ActivityPage = lazy(() => import('./pages/Activity'));
const NotificationsPage = lazy(() => import('./pages/Notifications'));
const SettingsPage = lazy(() => import('./pages/Settings'));
const ProfilePage = lazy(() => import('./pages/Profile'));
const Agency = lazy(() => import('./pages/Agency'));
const Company = lazy(() => import('./pages/Company'));
const Engineer = lazy(() => import('./pages/Engineer'));
const ConnectEditor = lazy(() => import('./pages/ConnectEditor'));
const PublicBooking = lazy(() => import('./pages/PublicBooking'));
const VerifyPhonePage = lazy(() => import('./pages/VerifyPhone'));

/** Shown for a moment while the app checks who is signed in. */
function Boot() {
  return (
    <div className="grid min-h-dvh place-items-center" role="status" aria-label="Loading">
      <span className="grid size-12 place-items-center rounded-2xl bg-brand art-float">
        <svg viewBox="0 0 32 32" width="26" height="26" aria-hidden>
          <path d="M16 6.5l8 4.6v9.8l-8 4.6-8-4.6v-9.8z" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinejoin="round" />
          <circle cx="16" cy="16" r="2.7" fill="#F2A516" />
        </svg>
      </span>
    </div>
  );
}

function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useSession();
  const loc = useLocation();
  if (loading) return <Boot />;
  if (!user) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  if (user.requiresPhoneVerification && loc.pathname !== '/verify-phone') return <Navigate to="/verify-phone" replace />;
  return <>{children}</>;
}

function WorkspaceRoute() {
  const { wid } = useParams();
  const { workspaces } = useSession();
  if (!wid || !workspaces.some((w) => w.id === wid)) return <NotFoundWorkspace />;
  store.set('ah.lastWorkspace', wid);
  return (
    <WorkspaceProvider wid={wid}>
      <Outlet />
    </WorkspaceProvider>
  );
}

function NotFoundWorkspace() {
  const { workspaces } = useSession();
  if (workspaces.length) return <Navigate to={`/w/${workspaces[0]!.id}`} replace />;
  return <Navigate to="/welcome" replace />;
}

function Landing() {
  const { user, workspaces, loading } = useSession();
  if (loading) return <Boot />;
  if (!user) return <Navigate to="/login" replace />;
  if (user.requiresPhoneVerification) return <Navigate to="/verify-phone" replace />;
  const last = store.get('ah.lastWorkspace');
  const target = workspaces.find((w) => w.id === last) ?? workspaces[0];
  return <Navigate to={target ? `/w/${target.id}` : '/welcome'} replace />;
}

export function App() {
  return (
    <Suspense fallback={<Loading />}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/signup" element={<Signup />} />
        <Route path="/forgot-password" element={<ForgotPassword />} />
        <Route path="/verify-phone" element={<RequireAuth><VerifyPhonePage /></RequireAuth>} />
        <Route path="/cookies" element={<CookiesPage />} />
        <Route path="/consent" element={<ConsentPage />} />
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/terms" element={<TermsPage />} />
        <Route path="/invite/:token" element={<InvitePage />} />
        <Route path="/book/:token" element={<PublicBooking />} />
        <Route
          path="/welcome"
          element={
            <RequireAuth>
              <Welcome />
            </RequireAuth>
          }
        />
        <Route
          path="/connect/:client"
          element={
            <RequireAuth>
              <ConnectEditor />
            </RequireAuth>
          }
        />
        <Route
          path="/agency"
          element={
            <RequireAuth>
              <Agency />
            </RequireAuth>
          }
        />
        <Route
          path="/w/:wid"
          element={
            <RequireAuth>
              <WorkspaceRoute />
            </RequireAuth>
          }
        >
          <Route element={<Shell />}>
            <Route index element={<Home />} />
            <Route path="company" element={<Company />} />
            <Route path="inbox" element={<Inbox />} />
            <Route path="people" element={<People />} />
            <Route path="people/:personId" element={<People />} />
            <Route path="bookings" element={<Bookings />} />
            <Route path="team" element={<Team />} />
            <Route path="team/:agentId" element={<AgentPage />} />
            <Route path="calls" element={<Calls />} />
            <Route path="apps" element={<Apps />} />
            <Route path="knowledge" element={<Knowledge />} />
            <Route path="assistant" element={<Assistant />} />
            <Route path="assistant/:cid" element={<Assistant />} />
            <Route path="automations" element={<Automations />} />
            <Route path="automations/:id" element={<AutomationEditor />} />
            <Route path="engineer" element={<Engineer />} />
            <Route path="engineer/:sid" element={<Engineer />} />
            <Route path="approvals" element={<Approvals />} />
            <Route path="activity" element={<ActivityPage />} />
            <Route path="notifications" element={<NotificationsPage />} />
            <Route path="profile" element={<ProfilePage />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="settings/:tab" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="." replace />} />
          </Route>
        </Route>
        <Route path="*" element={<Landing />} />
      </Routes>
      <ConsentBanner />
    </Suspense>
  );
}
