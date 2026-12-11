import { useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router'
import { deleteAccount, requestDeletionCode } from '../api/account'
import { toFormError } from '../api/client'
import { useAuth } from '../auth/auth-context'
import { FormField } from './FormField'

// How long the database host keeps backups, which may still hold the deleted data (SEC-069).
// Set from the hosting plan: Supabase Pro keeps daily backups for 7 days. [verify for this project]
export const BACKUP_RETENTION = '7 days'

// Story 18: delete the account. Three steps: read what happens, get a code by email, then enter
// the code and type DELETE. The API checks everything again; this only guides the user.
export function DeleteAccountSection() {
  const { user, accountDeleted } = useAuth()
  const navigate = useNavigate()
  const [step, setStep] = useState<'closed' | 'explain' | 'confirm'>('closed')
  const [code, setCode] = useState('')
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  async function sendCode() {
    setBusy(true)
    setError(null)
    try {
      await requestDeletionCode()
      setCode('')
      setNotice(`We emailed a 6-digit code to ${user?.email ?? 'your address'}. It expires in 10 minutes.`)
      setStep('confirm')
    } catch (err) {
      setError(toFormError(err).message)
    } finally {
      setBusy(false)
    }
  }

  async function confirm(event: FormEvent) {
    event.preventDefault()
    if (!/^\d{6}$/.test(code) || typed !== 'DELETE') return
    setBusy(true)
    setError(null)
    try {
      await deleteAccount(code)
      // Leave the signed-in pages first, then end the session here.
      navigate('/account-deleted', { replace: true })
      accountDeleted()
    } catch (err) {
      setError(toFormError(err).message)
      setBusy(false)
    }
  }

  const close = () => {
    setStep('closed')
    setError(null)
    setNotice(null)
    setCode('')
    setTyped('')
  }

  return (
    <section className="card stack" aria-label="Delete account">
      <h2 className="font-medium">Delete account</h2>
      {step === 'closed' ? (
        <>
          <p className="muted text-sm">Permanently delete your account and your data.</p>
          <div>
            <button type="button" className="btn-danger" onClick={() => setStep('explain')}>
              Delete my account…
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="alert-error stack text-sm">
            <p>
              <strong>This is permanent and cannot be undone.</strong> There is no grace period and no way to recover the account.
            </p>
            <p>
              <strong>Deleted now:</strong> your account and email address, your subscriptions, your payment methods and your email history.
            </p>
            <p>
              <strong>Kept:</strong> past payment records (amount, date and status only), with every link to you, your subscriptions and your
              payment methods removed. They can no longer be traced to you.
            </p>
            <p>Copies may remain in our database host's encrypted backups for up to {BACKUP_RETENTION}, after which they are gone.</p>
          </div>

          {step === 'explain' && (
            <div className="flex flex-wrap gap-3">
              <button type="button" className="btn-danger" onClick={() => void sendCode()} disabled={busy}>
                {busy ? 'Sending…' : 'Email me a code'}
              </button>
              <button type="button" className="btn-secondary" onClick={close} disabled={busy}>
                Cancel
              </button>
            </div>
          )}

          {step === 'confirm' && (
            <form className="stack" onSubmit={(e) => void confirm(e)} noValidate aria-label="Confirm account deletion">
              {notice && (
                <p role="status" className="muted text-sm">
                  {notice}
                </p>
              )}
              <FormField
                label="6-digit code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              />
              <FormField label="Type DELETE to confirm" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
              <div className="flex flex-wrap gap-3">
                <button type="submit" className="btn-danger" disabled={busy || !/^\d{6}$/.test(code) || typed !== 'DELETE'}>
                  {busy ? 'Deleting…' : 'Permanently delete my account'}
                </button>
                <button type="button" className="btn-secondary" onClick={close} disabled={busy}>
                  Cancel
                </button>
              </div>
              <div>
                <button type="button" className="link" onClick={() => void sendCode()} disabled={busy}>
                  Send a new code
                </button>
              </div>
            </form>
          )}

          {error && (
            <p role="alert" className="alert-error">
              {error}
            </p>
          )}
        </>
      )}
    </section>
  )
}
