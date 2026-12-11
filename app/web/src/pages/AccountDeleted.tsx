import { Link } from 'react-router'
import { AuthLayout } from '../components/AuthLayout'

// Shown once the account is deleted (Story 18). Public: the session has already ended.
export default function AccountDeleted() {
  return (
    <AuthLayout title="Your account was deleted">
      <p role="status">Your account and your data were permanently deleted. You have been signed out everywhere.</p>
      <p className="muted">A confirmation email is on its way to your old address.</p>
      <p>
        <Link to="/register" className="link">
          Create a new account
        </Link>
      </p>
    </AuthLayout>
  )
}
