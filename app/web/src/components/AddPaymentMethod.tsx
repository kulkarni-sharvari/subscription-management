import { useState } from 'react'
import { toFormError } from '../api/client'
import { checkNickname, createPaymentMethod, PAYMENT_METHOD_LABEL, type PaymentMethod, type PaymentMethodType } from '../api/subscriptions'
import { FormField, SelectField } from './FormField'

// Adding a payment method: a type and an optional nickname. No card numbers are ever stored; the
// nickname refuses more than 4 digits (the API and the database check again).
export function AddPaymentMethod({ onAdded, onCancel }: { onAdded: (method: PaymentMethod) => void; onCancel?: () => void }) {
  const [type, setType] = useState<PaymentMethodType>('credit_card')
  const [nickname, setNickname] = useState('')
  const [nicknameError, setNicknameError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function add() {
    const problem = checkNickname(nickname)
    setNicknameError(problem)
    setError(null)
    if (problem) return
    setBusy(true)
    try {
      onAdded(await createPaymentMethod(type, nickname.trim() || undefined))
      setNickname('')
      setBusy(false)
    } catch (err) {
      const { message, field } = toFormError(err)
      if (field === 'nickname') setNicknameError(message)
      else setError(message)
      setBusy(false)
    }
  }

  return (
    <div className="stack">
      <SelectField label="Payment method type" value={type} onChange={(e) => setType(e.target.value as PaymentMethodType)}>
        {Object.entries(PAYMENT_METHOD_LABEL).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </SelectField>
      <FormField
        label="Nickname (optional)"
        value={nickname}
        maxLength={40}
        placeholder="e.g. Chase Visa"
        hint="Helps tell two cards apart. Never enter a card number."
        error={nicknameError}
        onChange={(e) => setNickname(e.target.value)}
      />
      {error && (
        <p role="alert" className="alert-error">
          {error}
        </p>
      )}
      <div className="flex gap-3">
        <button type="button" className="btn-secondary" onClick={() => void add()} disabled={busy}>
          {busy ? 'Adding…' : 'Add payment method'}
        </button>
        {onCancel && (
          <button type="button" className="btn-secondary" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        )}
      </div>
    </div>
  )
}
