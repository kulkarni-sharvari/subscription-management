import { Link } from 'react-router'
import { AuthLayout } from '../components/AuthLayout'

// Public: the session has already ended (Story 18).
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
