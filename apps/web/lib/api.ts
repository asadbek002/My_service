import { takePushToken } from './push-token';
import { noteApiTime } from './perf';
import { queryClient } from './query-client';

const rawBase = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001/api';
export const API_BASE = rawBase.endsWith('/api') ? rawBase : rawBase.replace(/\/+$/, '') + '/api';

export class ApiError extends Error {
  constructor(message: string, public status: number, public data?: Record<string, unknown>) { super(message); }
}

// AccessToken in-memory (sessionStorage fallback)
let _accessToken: string | null = null;
let _expiresAt = 0;

export function setAccessToken(token: string, expiresIn: number) {
  _accessToken = token;
  _expiresAt = Date.now() + expiresIn * 1000 - 30000; // 30s buffer
  try { sessionStorage.setItem('ms_at', JSON.stringify({ token, exp: _expiresAt })); } catch {}
  // Not a credential: only tells the home page to open the app instead of the landing.
  try { localStorage.setItem('ms_signed_in', '1'); } catch {}
}

function getAccessToken(): string | null {
  if (_accessToken && Date.now() < _expiresAt) return _accessToken;
  try {
    const raw = sessionStorage.getItem('ms_at');
    if (raw) { const d = JSON.parse(raw); if (Date.now() < d.exp) { _accessToken = d.token; _expiresAt = d.exp; return _accessToken; } }
  } catch {}
  return null;
}

export function clearAccess() {
  _accessToken = null; _expiresAt = 0; freshMe = null;
  try { sessionStorage.removeItem('ms_at'); localStorage.removeItem('ms_signed_in'); } catch {}
}

// Single-flight: parallel requests must share one refresh, otherwise the server
// sees the rotated refresh token reused and revokes the whole session family.
// The Web Lock also serializes tabs, which share the refresh cookie: the next tab
// runs after the cookie has been rotated and sends the new one.
let refreshing: Promise<string | null> | null = null;
/** Who is signed in, as the refresh answered it (the app opening needs no separate /auth/me then). */
let freshMe: unknown = null;
function refreshToken(): Promise<string | null> {
  refreshing ??= lockedRefresh().finally(() => { refreshing = null; });
  return refreshing;
}

async function lockedRefresh(): Promise<string | null> {
  if (typeof navigator === 'undefined' || !navigator.locks) return doRefresh();
  return await navigator.locks.request('myservice-refresh', doRefresh);
}

async function doRefresh(): Promise<string | null> {
  try {
    const res = await fetch(API_BASE + '/auth/refresh', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json', Origin: window.location.origin },
    });
    if (!res.ok) return null;
    const d = await res.json() as { accessToken: string; expiresIn: number; me?: unknown };
    setAccessToken(d.accessToken, d.expiresIn);
    freshMe = d.me ?? null;
    return d.accessToken;
  } catch { return null; }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let token = getAccessToken();
  if (!token) token = await refreshToken();

  const headers: Record<string, string> = { 'Content-Type': 'application/json', Origin: typeof window !== 'undefined' ? window.location.origin : (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000'), ...init?.headers as Record<string, string> };
  if (token) headers['Authorization'] = 'Bearer ' + token;

  const started = typeof performance !== 'undefined' ? performance.now() : 0;
  const res = await fetch(API_BASE + path, { ...init, credentials: 'include', headers });
  if (res.ok && started) noteApiTime(performance.now() - started);

  if (res.status === 401) {
    // Token muddati tugagan — refresh sinab ko'ramiz
    const newToken = await refreshToken();
    if (newToken) {
      headers['Authorization'] = 'Bearer ' + newToken;
      const retry = await fetch(API_BASE + path, { ...init, credentials: 'include', headers });
      if (retry.status === 401) { clearAccess(); throw new ApiError('SESSION_EXPIRED', 401); }
      if (!retry.ok) { const b = await retry.json().catch(() => ({})) as { message?: string }; throw new ApiError(b.message ?? 'REQUEST_FAILED', retry.status); }
      if (retry.status === 204) return undefined as T;
      return retry.json() as Promise<T>;
    }
    clearAccess(); throw new ApiError('SESSION_EXPIRED', 401);
  }
  if (res.status === 403) { const b = await res.json().catch(() => ({})) as { message?: string }; throw new ApiError(b.message ?? 'FORBIDDEN', 403); }
  if (!res.ok) { const b = await res.json().catch(() => ({})) as { message?: string }; throw new ApiError(b.message ?? 'REQUEST_FAILED', res.status); }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export function api<T = unknown>(path: string, init?: RequestInit): Promise<T> { return request<T>(path, init); }

/**
 * /auth/me. When the app has just opened (no token yet), the refresh that is needed anyway brings the
 * answer along: one round trip instead of two before anything else can load.
 */
export async function fetchMe<T>(): Promise<T> {
  if (!getAccessToken()) {
    await refreshToken();
    const me = freshMe; freshMe = null;
    if (me) return me as T;
  }
  return request<T>('/auth/me');
}

export async function apiBlob(path: string, init?: RequestInit): Promise<Blob> {
  let token = getAccessToken();
  if (!token) token = await refreshToken();
  const headers: Record<string, string> = { Origin: typeof window !== 'undefined' ? window.location.origin : '' };
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const res = await fetch(API_BASE + path, { ...init, credentials: 'include', headers });
  if (!res.ok) throw new ApiError('REQUEST_FAILED', res.status);
  return res.blob();
}

export async function login(loginId: string, password: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(API_BASE + '/auth/login', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json', Origin: window.location.origin },
      body: JSON.stringify({ login: loginId.trim(), password }),
    });
  } catch { throw new ApiError('NETWORK_ERROR', 0); }
  if (res.status === 401) throw new ApiError('LOGIN_FAILED', 401);
  if (!res.ok) { const b = await res.json().catch(() => ({})) as { message?: string }; throw new ApiError(b.message ?? 'LOGIN_FAILED', res.status); }
  const d = await res.json() as { accessToken: string; expiresIn: number };
  setAccessToken(d.accessToken, d.expiresIn);
  queryClient.clear();
}

export async function logout(): Promise<void> {
  // The iPhone app: this phone stops getting this user's order alerts.
  const push = takePushToken();
  if (push) await api('/push/devices/' + encodeURIComponent(push), { method: 'DELETE' }).catch(() => undefined);
  // Nothing of this user's stays cached for whoever signs in next on this device.
  try { await api('/auth/logout', { method: 'POST' }); } finally { clearAccess(); queryClient.clear(); }
}

/**
 * Calls that work without signing in (sign-up, password reset, phone confirmation).
 * The error keeps the server's body: a reset can answer with the accounts to choose from.
 */
export async function publicPost<T>(path: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(API_BASE + path, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json', Origin: window.location.origin },
      body: JSON.stringify(body),
    });
  } catch { throw new ApiError('NETWORK_ERROR', 0); }
  const data = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) {
    const message = Array.isArray(data.message) ? 'INVALID_INPUT' : typeof data.message === 'string' ? data.message : 'REQUEST_FAILED';
    throw new ApiError(message, res.status, data);
  }
  return data as T;
}
export async function publicGet<T>(path: string): Promise<T> {
  const res = await fetch(API_BASE + path, { credentials: 'include' });
  if (!res.ok) throw new ApiError('REQUEST_FAILED', res.status);
  return res.json() as Promise<T>;
}
/** Sign-up and reset answer like a login: keep the access token (the refresh cookie is already set). */
export function signedIn(d: { accessToken: string; expiresIn: number }) { setAccessToken(d.accessToken, d.expiresIn); }
