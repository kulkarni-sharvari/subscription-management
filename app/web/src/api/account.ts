import { api } from './client'

// Emails a one-time deletion code; a new one replaces the last (Story 18).
export const requestDeletionCode = () => api.post<void>('/account/deletion-code')
// The API also clears the session cookies.
export const deleteAccount = (code: string) => api.post<void>('/account/delete', { confirmation: 'DELETE', code })
