import { api } from './client'

// Story 18. Emails a one-time code to the address on file; a new one replaces the last.
export const requestDeletionCode = () => api.post<void>('/account/deletion-code')
// Permanently deletes the signed-in account. The API also clears the session cookies.
export const deleteAccount = (code: string) => api.post<void>('/account/delete', { confirmation: 'DELETE', code })
