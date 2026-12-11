import { lazy, Suspense } from 'react'
import { Navigate, Route, Routes } from 'react-router'
import { PublicOnly, RequireAuth } from './auth/RouteGuards'
import AccountDeleted from './pages/AccountDeleted'
import AddSubscription from './pages/AddSubscription'
import ConfirmEmail from './pages/ConfirmEmail'
import Home from './pages/Home'
import Login from './pages/Login'
import Register from './pages/Register'
import Settings from './pages/Settings'
import SubscriptionDetail from './pages/SubscriptionDetail'
import Unsubscribe from './pages/Unsubscribe'

// Lazy-loaded: the chart library is most of the bundle.
const Analytics = lazy(() => import('./pages/Analytics'))

function App() {
  return (
    <Routes>
      <Route element={<PublicOnly />}>
        <Route path="/login" element={<Login />} />
        <Route path="/register" element={<Register />} />
      </Route>
      {/* Not guarded: the email link signs the user in itself. */}
      <Route path="/auth/confirm" element={<ConfirmEmail />} />
      {/* Not guarded: the email link is signed (Story 10). */}
      <Route path="/unsubscribe" element={<Unsubscribe />} />
      {/* Not guarded: shown after account deletion, with no session (Story 18). */}
      <Route path="/account-deleted" element={<AccountDeleted />} />
      <Route element={<RequireAuth />}>
        <Route path="/" element={<Home />} />
        <Route path="/subscriptions/new" element={<AddSubscription />} />
        <Route path="/subscriptions/:id" element={<SubscriptionDetail />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="/analytics" element={<Suspense fallback={<p className="muted">Loading…</p>}><Analytics /></Suspense>} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}

export default App
