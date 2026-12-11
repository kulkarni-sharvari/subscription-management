import { Navigate, Outlet } from 'react-router'
import { useAuth } from './auth-context'

// UI convenience only; the API checks the session on every request.
export function RequireAuth() {
  const { status } = useAuth()
  if (status === 'loading') return <p className="page-center muted">Loading…</p>
  if (status === 'anonymous') return <Navigate to="/login" replace />
  return <Outlet />
}

// Keeps signed-in users away from login and register.
export function PublicOnly() {
  const { status } = useAuth()
  if (status === 'loading') return <p className="page-center muted">Loading…</p>
  if (status === 'authenticated') return <Navigate to="/" replace />
  return <Outlet />
}
