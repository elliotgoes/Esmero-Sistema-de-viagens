export type Role = 'admin' | 'gerente' | 'consultor' | 'financeiro' | 'operacional';

export interface AuthUser {
  id: number;
  name: string;
  email: string;
  role: Role;
  max_discount_pct: number;
  commission_rate_pct: number;
  active: number;
  must_change_password: boolean;
}

const TOKEN_KEY = 'voyagecore_token';
const USER_KEY = 'voyagecore_user';

let currentUser: AuthUser | null = null;
const listeners = new Set<() => void>();

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function getCurrentUser(): AuthUser | null {
  if (currentUser) return currentUser;
  const raw = localStorage.getItem(USER_KEY);
  if (!raw) return null;
  try {
    currentUser = JSON.parse(raw) as AuthUser;
    return currentUser;
  } catch {
    return null;
  }
}

export function setSession(token: string, user: AuthUser): void {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
  currentUser = user;
  notify();
}

export function setCurrentUser(user: AuthUser): void {
  localStorage.setItem(USER_KEY, JSON.stringify(user));
  currentUser = user;
  notify();
}

export function clearSession(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  currentUser = null;
  notify();
}

export function hasAnyRole(allowed: readonly Role[]): boolean {
  const user = getCurrentUser();
  return user !== null && allowed.includes(user.role);
}

export function subscribeAuth(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(): void {
  for (const fn of listeners) fn();
}
