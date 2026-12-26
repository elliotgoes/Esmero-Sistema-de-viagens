import { clearSession, getToken } from './state.js';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface ApiResponse<T> {
  ok: boolean;
  data?: T;
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
}

function handleUnauthorized(status: number, requestToken: string | null): void {
  if (status !== 401 || !requestToken || requestToken !== getToken()) return;
  clearSession();
  window.location.replace('#/login');
}

export async function apiRequest<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = {};
  const token = path.startsWith('/api/public/') ||
    ['/api/auth/login', '/api/auth/config', '/api/auth/setup'].includes(path)
    ? null
    : getToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const rawText = await res.text();
  let parsed: ApiResponse<T> | null = null;
  try {
    parsed = JSON.parse(rawText) as ApiResponse<T>;
  } catch {
    // non-json response
  }

  if (!res.ok || !parsed?.ok) {
    handleUnauthorized(res.status, token);
    const errCode = parsed?.error?.code ?? 'HTTP_ERROR';
    const errMsg = parsed?.error?.message ?? `Falha HTTP ${res.status}`;
    throw new ApiClientError(res.status, errCode, errMsg, parsed?.error?.details);
  }

  return parsed.data as T;
}

export async function apiDownload(path: string, filename: string): Promise<void> {
  const token = getToken();
  const res = await fetch(path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    handleUnauthorized(res.status, token);
    throw new ApiClientError(res.status, 'EXPORT_ERROR', `Falha ao exportar (${res.status})`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export async function apiUploadBinary<T>(
  path: string,
  file: File,
  extraHeaders: Record<string, string> = {},
): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    'Content-Type': file.type || 'application/octet-stream',
    'X-File-Name': encodeURIComponent(file.name),
    ...extraHeaders,
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(path, {
    method: 'POST',
    headers,
    body: file,
  });
  const rawText = await res.text();
  let parsed: ApiResponse<T> | null = null;
  try {
    parsed = JSON.parse(rawText) as ApiResponse<T>;
  } catch {
    // non-json response
  }
  if (!res.ok || !parsed?.ok) {
    handleUnauthorized(res.status, token);
    const errCode = parsed?.error?.code ?? 'UPLOAD_ERROR';
    const errMsg = parsed?.error?.message ?? `Falha no envio (${res.status})`;
    throw new ApiClientError(res.status, errCode, errMsg, parsed?.error?.details);
  }
  return parsed.data as T;
}
