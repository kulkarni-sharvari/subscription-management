import { useState } from 'react'
import { Link } from 'react-router'
import { api, toFormError } from '../api/client'
import { AuthLayout } from '../components/AuthLayout'

// Public; opening it changes nothing because mail scanners open links. Only the button POSTs
// the signed link for the API to verify (Story 10).
export default function Unsubscribe() {
  // Read once, then cleared from the address bar so the signed link stays out of history.
  const [link] = useState(() => {
    const query = new URLSearchParams(window.location.search)
    const u = query.get('u')
    const t = query.get('t')
    window.history.replaceState(null, '', window.location.pathname)
    return u && t ? new URLSearchParams({ u, t }).toString() : null
  })
  const [state, setState] = useState<'ready' | 'sending' | 'done'>('ready')
  const [error, setError] = useState<string | null>(link ? null : 'This unsubscribe link is not valid.')

  async function unsubscribe() {
    setState('sending')
    setError(null)
    try {
      await api.post(`/email/unsubscribe?${link}`)
      setState('done')
    } catch (err) {
      setError(toFormError(err).message)
      setState('ready')
    }
  }

  return (
    <AuthLayout title="Monthly summary email">
      {state === 'done' ? (
        <p role="status">You will no longer get the monthly summary. You can turn it back on in Settings.</p>
      ) : (
        <>
          {error && (
            <p role="alert" className="alert-error">
              {error}
            </p>
          )}
          {link && (
            <>
              <p className="muted">Stop the summary email sent on the 1st of each month? Other emails, such as renewal reminders, are not affected.</p>
              <button type="button" className="btn-primary" disabled={state === 'sending'} onClick={() => void unsubscribe()}>
                Unsubscribe
              </button>
            </>
          )}
        </>
      )}
      <Link to="/" className="link">
        Go to the app
      </Link>
    </AuthLayout>
  )
}
