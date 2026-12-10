import { useEffect, useState } from 'react'
import { toFormError } from '../api/client'
import { deactivatePaymentMethod, listPaymentMethods, methodLabel, type PaymentMethod } from '../api/subscriptions'
import { AddPaymentMethod } from './AddPaymentMethod'

const usedBy = (n: number) => (n === 0 ? 'Not used by any subscription' : n === 1 ? 'Used by 1 subscription' : `Used by ${n} subscriptions`)

// Story 12: the user's payment methods, added and removed here. Removing one is a soft delete: it
// is no longer offered when adding or changing a subscription, and the subscriptions and payments
// that use it keep it.
export function PaymentMethodsSection() {
  const [methods, setMethods] = useState<PaymentMethod[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)

  useEffect(() => {
    let cancelled = false
    listPaymentMethods()
      .then((list) => !cancelled && setMethods(list))
      .catch((err: unknown) => !cancelled && setLoadError(toFormError(err).message))
    return () => {
      cancelled = true
    }
  }, [])

  async function remove(method: PaymentMethod) {
    setBusy(true)
    setError(null)
    try {
      await deactivatePaymentMethod(method.id)
      setMethods((list) => (list ?? []).filter((m) => m.id !== method.id))
      setConfirming(null)
      setNotice(`${methodLabel(method)} removed.`)
    } catch (err) {
      setError(toFormError(err).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card stack" aria-label="Payment methods">
      <h2 className="font-medium">Payment methods</h2>
      {loadError && (
        <p role="alert" className="alert-error">
          {loadError}
        </p>
      )}
      {!methods && !loadError && <p className="muted">Loading…</p>}
      {methods && methods.length === 0 && <p className="muted">No payment methods. Add one to start adding subscriptions.</p>}
      {methods && methods.length > 0 && (
        <ul className="stack">
          {methods.map((m) => (
            <li key={m.id} className="stack">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span>
                  {methodLabel(m)}
                  <span className="muted block text-sm">{usedBy(m.inUse)}</span>
                </span>
                {confirming !== m.id && (
                  <button
                    type="button"
                    className="btn-secondary"
                    aria-label={`Remove ${methodLabel(m)}`}
                    onClick={() => {
                      setConfirming(m.id)
                      setError(null)
                      setNotice(null)
                    }}
                  >
                    Remove
                  </button>
                )}
              </div>
              {confirming === m.id && (
                <div className="stack" role="group" aria-label={`Remove ${methodLabel(m)}`}>
                  <p className="text-sm">
                    Remove <strong>{methodLabel(m)}</strong>? It will no longer be offered for new or changed subscriptions.
                    {m.inUse > 0 && ` The ${m.inUse === 1 ? 'subscription' : `${m.inUse} subscriptions`} using it keep it until you change them.`} Past payments
                    are not affected.
                  </p>
                  {error && (
                    <p role="alert" className="alert-error">
                      {error}
                    </p>
                  )}
                  <div className="flex gap-3">
                    <button type="button" className="btn-danger" onClick={() => void remove(m)} disabled={busy}>
                      {busy ? 'Removing…' : 'Yes, remove it'}
                    </button>
                    <button type="button" className="btn-secondary" onClick={() => setConfirming(null)} disabled={busy}>
                      Keep it
                    </button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {notice && (
        <p role="status" className="muted">
          {notice}
        </p>
      )}
      {methods &&
        (adding ? (
          <AddPaymentMethod
            onCancel={() => setAdding(false)}
            onAdded={(m) => {
              setMethods((list) => [...(list ?? []), m])
              setAdding(false)
              setNotice(`${methodLabel(m)} added.`)
            }}
          />
        ) : (
          <div>
            <button type="button" className="link" onClick={() => { setAdding(true); setNotice(null) }}>
              Add a payment method
            </button>
          </div>
        ))}
    </section>
  )
}
