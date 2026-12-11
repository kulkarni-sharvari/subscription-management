import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { api, ApiError, setSessionEndedHandler } from '../api/client'
import { AuthContext, type AuthState, type User } from './auth-context'

// Keeps the stored time zone in step with the browser's.
function syncTimeZone(stored: string) {
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (browserZone && browserZone !== stored) {
    api.patch('/me', { timeZone: browserZone }).catch(() => {})
  }
}


export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [status, setStatus] = useState<AuthState['status']>('loading')

  const loadUser = useCallback(async () => {
    try {
      const me = await api.get<User>('/me')
      setUser(me)
      setStatus('authenticated')
      syncTimeZone(me.timeZone)
    } catch (err) {
      // Only a 401 means signed out; other failures (server down) prove nothing.
      if (!(err instanceof ApiError) || err.status !== 401) throw err
      setUser(null)
      setStatus('anonymous')
    }
  }, [])

  // First load: check for an existing session (e.g. after a refresh).
  useEffect(() => {
    let cancelled = false
    api
      .get<User>('/me')
      .then((me) => {
        if (cancelled) return
        setUser(me)
        setStatus('authenticated')
        syncTimeZone(me.timeZone)
      })
      .catch(() => {
        // Signed out or API unreachable: either way, show the login screen.
        if (!cancelled) setStatus('anonymous')
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Session died while open: back to login.
  useEffect(() => {
    setSessionEndedHandler(() => {
      setUser(null)
      setStatus('anonymous')
    })
    return () => setSessionEndedHandler(null)
  }, [])

  const value = useMemo<AuthState>(
    () => ({
      status,
      user,
      async login(email, password) {
        await api.post('/auth/login', { email, password })
        await loadUser()
      },
      async register(email, password) {
        const { message } = await api.post<{ message: string }>('/auth/register', { email, password })
        return message
      },
      async confirmEmail(tokenHash) {
        await api.post('/auth/confirm', { tokenHash })
        await loadUser()
      },
      async logout() {
        try {
          await api.post('/auth/logout')
        } finally {
          // Leave the signed-in screens even if the request failed.
          setUser(null)
          setStatus('anonymous')
        }
      },
      accountDeleted() {
        setUser(null)
        setStatus('anonymous')
      },
    }),
    [status, user, loadUser],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
