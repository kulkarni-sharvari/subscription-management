// The app's only API caller; the session is in httpOnly cookies, so no token passes through here.
const BASE = '/api/v1'

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly field?: string

  constructor(status: number, code: string, message: string, field?: string) {
    super(message)
    this.status = status
    this.code = code
    this.field = field
  }
}

interface RequestOptions {
  method?: string
  body?: unknown
  headers?: Record<string, string>
}

// Called when the session cannot be renewed; AuthProvider listens.
let onSessionEnded: (() => void) | null = null
export function setSessionEndedHandler(handler: (() => void) | null) {
  onSessionEnded = handler
}

// Abandons hung requests so the page cannot freeze.
const REQUEST_TIMEOUT_MS = 10_000

async function send(path: string, { method = 'GET', body, headers }: RequestOptions): Promise<Response> {
  try {
    return await fetch(`${BASE}${path}`, {
      method,
      credentials: 'same-origin', // send the session cookies
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      throw new ApiError(0, 'TIMEOUT', 'The server took too long to respond. Please try again.')
    }
    throw new ApiError(0, 'NETWORK_ERROR', 'Cannot reach the server. Check your connection and try again.')
  }
}

// Expected failures are { error: { code, message, field? } }; anything else becomes a generic error.
async function toApiError(res: Response): Promise<ApiError> {
  try {
    const { error } = await res.json()
    return new ApiError(res.status, error.code, error.message, error.field)
  } catch {
    return new ApiError(res.status, 'UNKNOWN_ERROR', 'Something went wrong. Please try again.')
  }
}

// Parallel requests share one refresh: the server rotates the refresh token, so a second
// concurrent refresh would fail.
let refreshing: Promise<boolean> | null = null
function refreshSession(): Promise<boolean> {
  refreshing ??= send('/auth/refresh', { method: 'POST' })
    .then((res) => res.ok)
    .catch(() => false)
    .finally(() => {
      refreshing = null
    })
  return refreshing
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  let res = await send(path, options)

  // Expired access token: refresh once and retry. Not for auth endpoints, where a 401 means
  // wrong credentials.
  if (res.status === 401 && !path.startsWith('/auth/')) {
    if (await refreshSession()) {
      res = await send(path, options)
    } else {
      onSessionEnded?.()
    }
  }

  if (!res.ok) throw await toApiError(res)
  return (res.status === 204 ? undefined : await res.json()) as T
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown, headers?: Record<string, string>) => request<T>(path, { method: 'POST', body, headers }),
  patch: <T>(path: string, body?: unknown) => request<T>(path, { method: 'PATCH', body }),
}

// Only ApiError messages are shown; they are written to be safe for users.
export function toFormError(err: unknown): { message: string; field?: string } {
  if (err instanceof ApiError) return { message: err.message, field: err.field }
  return { message: 'Something went wrong. Please try again.' }
}
