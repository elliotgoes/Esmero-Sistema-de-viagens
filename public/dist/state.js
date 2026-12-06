const TOKEN_KEY = 'voyagecore_token';
const USER_KEY = 'voyagecore_user';
let currentUser = null;
const listeners = new Set();
export function getToken() {
    return localStorage.getItem(TOKEN_KEY);
}
export function getCurrentUser() {
    if (currentUser)
        return currentUser;
    const raw = localStorage.getItem(USER_KEY);
    if (!raw)
        return null;
    try {
        currentUser = JSON.parse(raw);
        return currentUser;
    }
    catch {
        return null;
    }
}
export function setSession(token, user) {
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(USER_KEY, JSON.stringify(user));
    currentUser = user;
    notify();
}
export function setCurrentUser(user) {
    localStorage.setItem(USER_KEY, JSON.stringify(user));
    currentUser = user;
    notify();
}
export function clearSession() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    currentUser = null;
    notify();
}
export function hasAnyRole(allowed) {
    const user = getCurrentUser();
    return user !== null && allowed.includes(user.role);
}
export function subscribeAuth(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}
function notify() {
    for (const fn of listeners)
        fn();
}
