import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { DomainError, ForbiddenError, NotFoundError, ValidationError } from './errors.ts';

export class RawHttpResponse {
  readonly statusCode: number;
  readonly contentType: string;
  readonly body: string | Buffer;
  readonly headers: Record<string, string>;

  constructor(
    body: string | Buffer,
    contentType: string,
    statusCode = 200,
    headers: Record<string, string> = {},
  ) {
    this.body = body;
    this.contentType = contentType;
    this.statusCode = statusCode;
    this.headers = headers;
  }
}

export class SseStreamResponse {
  readonly connect: (
    req: IncomingMessage,
    res: ServerResponse,
    baseHeaders: Record<string, string | number>,
  ) => void;

  constructor(
    connect: (
      req: IncomingMessage,
      res: ServerResponse,
      baseHeaders: Record<string, string | number>,
    ) => void,
  ) {
    this.connect = connect;
  }
}

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
};

export function buildCorsHeaders(req: IncomingMessage): Record<string, string> {
  const configured = process.env.ALLOWED_ORIGINS?.trim();
  if (!configured) return {};
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  const list = configured
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) return {};

  let allowOrigin: string | null = null;
  if (list.includes('*')) {
    allowOrigin = '*';
  } else if (origin && list.includes(origin)) {
    allowOrigin = origin;
  }
  if (!allowOrigin) return {};

  const out: Record<string, string> = {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
  if (allowOrigin !== '*') {
    out.Vary = 'Origin';
  }
  return out;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const MAX_JSON_BODY_BYTES = 1024 * 1024;
export const MAX_PDF_UPLOAD_BYTES = 5 * 1024 * 1024;

export async function readRawBody(req: IncomingMessage, maxBytes = MAX_PDF_UPLOAD_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      throw new DomainError(
        `Arquivo excede o limite máximo de ${Math.round(maxBytes / (1024 * 1024))} MB`,
        'PAYLOAD_TOO_LARGE',
        413,
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new DomainError('Payload excede o limite máximo de 1 MB', 'PAYLOAD_TOO_LARGE', 413);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ValidationError('Corpo JSON deve ser um objeto');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof DomainError) throw err;
    throw new ValidationError('JSON inválido no corpo da requisição');
  }
}

export function sendCompressedResponse(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  body: string | Buffer,
  headers: Record<string, string | number>,
): void {
  const rawBuf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
  const outHeaders: Record<string, string | number> = {
    ...SECURITY_HEADERS,
    ...headers,
  };

  if (acceptEncoding.includes('gzip') && rawBuf.byteLength > 1024) {
    const gzipped = zlib.gzipSync(rawBuf);
    const existingVary = typeof outHeaders.Vary === 'string' ? outHeaders.Vary : '';
    outHeaders['Content-Encoding'] = 'gzip';
    outHeaders.Vary = existingVary ? `${existingVary}, Accept-Encoding` : 'Accept-Encoding';
    outHeaders['Content-Length'] = gzipped.byteLength;
    res.writeHead(statusCode, outHeaders);
    res.end(gzipped);
    return;
  }

  outHeaders['Content-Length'] = rawBuf.byteLength;
  res.writeHead(statusCode, outHeaders);
  res.end(rawBuf);
}

export function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  data: unknown,
  extraHeaders: Record<string, string | number> = {},
): void {
  const payload = JSON.stringify(data, null, 2);
  sendCompressedResponse(req, res, statusCode, payload, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
}

export function tryServeStatic(
  req: IncomingMessage,
  rawUrl: string,
  pathname: string,
  publicDir: string,
  res: ServerResponse,
): boolean {
  let decodedRaw = rawUrl.split('?')[0] ?? '/';
  try {
    decodedRaw = decodeURIComponent(decodedRaw);
  } catch {
    throw new ValidationError('URL inválida');
  }

  if (
    decodedRaw.includes('..') ||
    decodedRaw.includes('\\') ||
    decodedRaw.includes('\0')
  ) {
    throw new ForbiddenError('Caminho inválido');
  }

  let relFile: string;
  let cacheControl = 'no-cache';
  const extraHeaders: Record<string, string> = {};
  if (pathname === '/' || pathname === '/index.html') {
    relFile = 'index.html';
  } else if (pathname === '/manifest.webmanifest') {
    relFile = 'manifest.webmanifest';
    cacheControl = 'public, max-age=300';
  } else if (pathname === '/sw.js') {
    relFile = 'sw.js';
    cacheControl = 'no-cache';
    extraHeaders['Service-Worker-Allowed'] = '/';
  } else if (pathname === '/design-tokens.json') {
    relFile = 'design-tokens.json';
    cacheControl = 'public, max-age=300';
  } else if (
    pathname.startsWith('/styles/') ||
    pathname.startsWith('/dist/') ||
    pathname.startsWith('/icons/')
  ) {
    relFile = pathname.slice(1);
    cacheControl = 'public, max-age=300';
  } else {
    return false;
  }

  const resolvedRoot = path.resolve(publicDir);
  const resolvedTarget = path.resolve(resolvedRoot, relFile);
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    throw new ForbiddenError('Acesso fora da pasta pública negado');
  }

  if (!fs.existsSync(resolvedTarget) || !fs.statSync(resolvedTarget).isFile()) {
    throw new NotFoundError('Arquivo estático', pathname);
  }

  const ext = path.extname(resolvedTarget).toLowerCase();
  const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  const content = fs.readFileSync(resolvedTarget);
  sendCompressedResponse(req, res, 200, content, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    ...extraHeaders,
  });
  return true;
}
