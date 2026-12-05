import type { Catalog } from './catalog';

export type SessionUser = {
  user?: { id: string; email: string; role: 'admin' | 'user'; disabled: boolean };
  csrfToken?: string;
};

export type AppConfig = {
  catalog: Catalog;
  settings: Record<string, string>;
  setupNeeded: boolean;
  auth: SessionUser;
};

let csrfToken = '';

export function setCSRF(token = '') {
  csrfToken = token;
}

export function csrfHeaders(): Record<string, string> {
  return csrfToken ? { 'X-CSRF-Token': csrfToken } : {};
}

/** A failed request. `status` is 0 when the server could not be reached at all. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (csrfToken && init.method && init.method !== 'GET') {
    headers.set('X-CSRF-Token', csrfToken);
  }
  let response: Response;
  try {
    response = await fetch(path, { ...init, headers });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError('Could not reach the server. Check your connection.', 0);
  }
  let data: { error?: string } & Record<string, unknown> = {};
  try {
    const text = await response.text();
    data = text ? JSON.parse(text) : {};
  } catch {
    // Proxies and gateways answer with HTML error pages; don't surface a JSON parse error.
    if (response.ok) throw new ApiError('The server sent an unreadable response.', response.status);
  }
  if (!response.ok) {
    throw new ApiError(data.error || fallbackMessage(response.status), response.status);
  }
  return data as T;
}

function fallbackMessage(status: number) {
  if (status === 413) return 'The request is too large for the server.';
  if (status === 502 || status === 503 || status === 504) return `The server is temporarily unavailable (${status}).`;
  return `Request failed with ${status}`;
}

export async function loadConfig(): Promise<AppConfig> {
  const config = await api<AppConfig>('/api/config');
  setCSRF(config.auth.csrfToken || '');
  return config;
}
