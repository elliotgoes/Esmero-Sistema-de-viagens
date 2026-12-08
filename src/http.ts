import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import type { VoyageApp } from './app.ts';
import { csvSafeCell } from './csv.ts';
import {
  AuthError,
  DomainError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from './errors.ts';
import { buildOpenApiSpec, routeSuccessStatus } from './openapi.ts';
import { assertRole, verifyAuthToken, type TokenPayload } from './security.ts';
import { resolveShareLink, revokeShareLink } from './share_links.ts';
import type {
  BookingItemStatus,
  BookingStatus,
  IncidentStatus,
  PaymentMethod,
  RequestContext,
  RoomType,
} from './types.ts';
import { Roles } from './types.ts';

type RouteParams = Record<string, string>;
const FINANCIAL_ROLES = [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO] as const;
const MANAGEMENT_ROLES = [Roles.ADMIN, Roles.GERENTE] as const;

interface RouteDef {
  method: string;
  pattern: string;
  segments: string[];
  public?: boolean;
  handler: (req: ParsedRequest, params: RouteParams) => unknown;
}

class RawHttpResponse {
  readonly statusCode: number;
  readonly contentType: string;
  readonly body: string;
  readonly headers: Record<string, string>;

  constructor(
    body: string,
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

function createWindowRateLimiter(maxFailures: number, windowMs: number, messagePrefix: string) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  let nextCleanup = 0;
  return {
    assertAllowed(key: string): void {
      const nowMs = Date.now();
      const rec = buckets.get(key);
      if (rec && rec.resetAt <= nowMs) {
        buckets.delete(key);
      } else if (rec && rec.count >= maxFailures) {
        const retrySec = Math.max(1, Math.ceil((rec.resetAt - nowMs) / 1000));
        throw new DomainError(
          `${messagePrefix}. Tente novamente em ${retrySec}s`,
          'RATE_LIMITED',
          429,
          { retry_after_seconds: retrySec },
        );
      }
    },
    recordFailure(key: string): void {
      const nowMs = Date.now();
      if (nowMs >= nextCleanup) {
        for (const [bucket, value] of buckets) {
          if (value.resetAt <= nowMs) buckets.delete(bucket);
        }
        nextCleanup = nowMs + windowMs;
      }
      const cur = buckets.get(key);
      if (!cur || cur.resetAt <= nowMs) {
        if (!cur && buckets.size >= 10_000) {
          throw new DomainError(messagePrefix, 'RATE_LIMITED', 429, { retry_after_seconds: Math.ceil(windowMs / 1000) });
        }
        buckets.set(key, { count: 1, resetAt: nowMs + windowMs });
      } else {
        cur.count += 1;
      }
    },
    clear(key: string): void {
      buckets.delete(key);
    },
  };
}

interface ParsedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown>;
  ctx: RequestContext | null;
  tokenPayload: TokenPayload | null;
  ip: string;
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
};

function buildCorsHeaders(req: IncomingMessage): Record<string, string> {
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
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function parseIntParam(raw: string | undefined, name: string): number {
  const num = Number(raw);
  if (!raw || !Number.isInteger(num) || num <= 0) {
    throw new ValidationError(`Parâmetro '${name}' inválido: ${String(raw)}`);
  }
  return num;
}

const MAX_JSON_BODY_BYTES = 1024 * 1024;

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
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

function sendCompressedResponse(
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

function sendJson(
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

function tryServeStatic(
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
  if (pathname === '/' || pathname === '/index.html') {
    relFile = 'index.html';
  } else if (pathname.startsWith('/styles/') || pathname.startsWith('/dist/')) {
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
  });
  return true;
}

function matchRoute(
  routes: RouteDef[],
  method: string,
  pathname: string,
): { route: RouteDef; params: RouteParams } | null {
  const incoming = pathname.split('/').filter(Boolean);
  for (const route of routes) {
    if (route.method !== method) continue;
    if (route.segments.length !== incoming.length) continue;

    const params: RouteParams = {};
    let matched = true;
    for (let i = 0; i < route.segments.length; i++) {
      const seg = route.segments[i] ?? '';
      const val = incoming[i] ?? '';
      if (seg.startsWith(':')) {
        params[seg.slice(1)] = decodeURIComponent(val);
      } else if (seg !== val) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return { route, params };
    }
  }
  return null;
}

export function createHttpHandler(
  app: VoyageApp,
  publicDir = path.resolve(process.cwd(), 'public'),
): http.RequestListener {
  const routes: RouteDef[] = [];
  const loginLimiter = createWindowRateLimiter(10, 15 * 60 * 1000, 'Muitas tentativas de login falhas');
  const trackLimiter = createWindowRateLimiter(10, 15 * 60 * 1000, 'Muitas tentativas de rastreio falhas');
  const publicLimiter = createWindowRateLimiter(120, 60_000, 'Muitas solicitações ao portal público');
  const checkoutLimiter = createWindowRateLimiter(12, 60_000, 'Muitos pedidos enviados em pouco tempo');

  const authenticate = (req: IncomingMessage): { ctx: RequestContext; tokenPayload: TokenPayload } => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AuthError();
    }
    const tokenPayload = verifyAuthToken(authHeader.slice(7).trim());
    if (app.auth.isTokenRevoked(tokenPayload.jti)) {
      throw new AuthError('Sessão encerrada ou token revogado');
    }
    const user = app.auth.getUserById(tokenPayload.sub);
    if (user.active !== 1) throw new AuthError('Usuário desativado');
    if (tokenPayload.password_setup && !user.must_change_password) {
      throw new AuthError('Sessão de senha temporária encerrada');
    }
    return {
      ctx: { user, ip: req.socket?.remoteAddress },
      tokenPayload,
    };
  };

  const add = (
    method: string,
    pattern: string,
    handler: RouteDef['handler'],
    isPublic = false,
  ): void => {
    routes.push({
      method,
      pattern,
      segments: pattern.split('/').filter(Boolean),
      public: isPublic,
      handler,
    });
  };

  const requireCtx = (req: ParsedRequest): RequestContext => {
    if (!req.ctx) throw new AuthError();
    return req.ctx;
  };
  const publicPackageTerms = (id: unknown) => {
    if (id == null) return { inclusions: [], exclusions: [] };
    const { inclusions, exclusions } = app.catalog.getPackageById(Number(id));
    return { inclusions, exclusions };
  };

  // F36: Health check
  add('GET', '/api/health', () => ({ status: 'ok', service: 'voyage-core-agencia' }), true);
  add('GET', '/api/public/agency', () => app.operations.getAgencySettings(), true);
  add('GET', '/api/public/packages', () => ({
    agency: app.operations.getAgencySettings(), packages: app.catalog.listPublicPackages(),
  }), true);
  add('GET', '/api/public/packages/:id', (_req, p) => ({
    agency: app.operations.getAgencySettings(), ...app.catalog.getPublicPackage(parseIntParam(p.id, 'id')),
  }), true);
  add('POST', '/api/public/packages/:id/order', (req, p) => {
    checkoutLimiter.assertAllowed(req.ip);
    checkoutLimiter.recordFailure(req.ip);
    return app.packageOrders.create(parseIntParam(p.id, 'id'), req.body);
  }, true);
  add('GET', '/api/openapi.json', () =>
    new RawHttpResponse(JSON.stringify(buildOpenApiSpec(routes)), 'application/json; charset=utf-8'),
  true);
  add('GET', '/api/reports/export', (req) => {
    const type = (req.query.get('type') ?? 'bookings') as 'bookings' | 'receivables' | 'payables';
    assertRole(requireCtx(req).user, FINANCIAL_ROLES);
    const format = (req.query.get('format') ?? 'json') as 'json' | 'csv';
    const exported = app.operations.exportReport(type, format);
    return new RawHttpResponse(exported.body, exported.contentType);
  });

  // F1-F3: Auth, Users, RBAC, Audit & Admin DB
  add('GET', '/api/auth/config', () => app.auth.getAuthConfig(), true);
  add('POST', '/api/auth/setup', (req) => app.auth.setupFirstAdmin(req.body), true);
  add(
    'POST',
    '/api/auth/login',
    (req) => {
      const email = String(req.body.email ?? '').trim().toLowerCase();
      const key = `${req.ip}::${email}`;
      loginLimiter.assertAllowed(key);

      try {
        const result = app.auth.login(email, String(req.body.password ?? ''));
        loginLimiter.clear(key);
        return result;
      } catch (err) {
        loginLimiter.recordFailure(key);
        throw err;
      }
    },
    true,
  );
  add('POST', '/api/auth/logout', (req) => {
    const ctx = requireCtx(req);
    if (!req.tokenPayload) throw new AuthError();
    return app.auth.revokeToken(ctx, req.tokenPayload);
  });
  add('PATCH', '/api/auth/password', (req) =>
    app.auth.changeOwnPassword(requireCtx(req), req.body as never),
  );
  add('GET', '/api/auth/me', (req) => requireCtx(req).user);
  add('GET', '/api/admin/db/health', (req) =>
    app.auth.getDatabaseHealth(requireCtx(req), app.dbPath),
  );
  add('GET', '/api/admin/db/backups', (req) =>
    app.auth.listDatabaseBackups(requireCtx(req)),
  );
  add('POST', '/api/admin/db/backup', (req) =>
    app.auth.backupDatabase(requireCtx(req), app.dbPath),
  );
  add('POST', '/api/users', (req) =>
    app.auth.createUser(requireCtx(req), req.body as never),
  );
  add('GET', '/api/users', (req) => app.auth.listUsers(requireCtx(req)));
  add('PATCH', '/api/users/:id/role', (req, p) =>
    app.auth.updateUserRole(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/audit-logs', (req) =>
    app.auth.queryAuditLogs(requireCtx(req), {
      entityType: req.query.get('entity_type') ?? undefined,
      entityId: req.query.get('entity_id') ?? undefined,
      action: req.query.get('action') ?? undefined,
      limit: req.query.get('limit') ? Number(req.query.get('limit')) : undefined,
    }),
  );

  // F4-F8: CRM Customers, Travelers, Documents, 360 Overview
  add('POST', '/api/customers', (req) =>
    app.crm.createCustomer(requireCtx(req), req.body as never),
  );
  add('GET', '/api/customers', (req) => {
    requireCtx(req);
    return app.crm.searchCustomers({
      q: req.query.get('q') ?? undefined,
      type: req.query.get('type') ?? undefined,
      vip_tier: req.query.get('vip_tier') ?? undefined,
      page: req.query.get('page') ? Number(req.query.get('page')) : undefined,
      limit: req.query.get('limit') ? Number(req.query.get('limit')) : undefined,
    });
  });
  add('GET', '/api/customers/:id', (req, p) => {
    requireCtx(req);
    return app.crm.getCustomerById(parseIntParam(p.id, 'id'));
  });
  add('PUT', '/api/customers/:id', (req, p) =>
    app.crm.updateCustomer(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/customers/:id/overview', (req, p) => {
    requireCtx(req);
    return app.crm.getCustomerOverview(parseIntParam(p.id, 'id'));
  });
  add('GET', '/api/customers/:id/lgpd-export', (req, p) => {
    const id = parseIntParam(p.id, 'id');
    const data = app.crm.exportCustomerData(requireCtx(req), id);
    return new RawHttpResponse(JSON.stringify(data, null, 2), 'application/json; charset=utf-8', 200, {
      'Content-Disposition': `attachment; filename="titular-${id}-lgpd.json"`,
    });
  });
  add('POST', '/api/customers/:id/lgpd-anonymize', (req, p) =>
    app.crm.anonymizeCustomer(requireCtx(req), parseIntParam(p.id, 'id'), req.body),
  );
  add('POST', '/api/customers/:id/interactions', (req, p) =>
    app.crm.createInteraction(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/customers/:id/interactions', (req, p) => {
    requireCtx(req);
    return app.crm.listInteractions(parseIntParam(p.id, 'id'));
  });
  add('PATCH', '/api/interactions/:id/complete', (req, p) =>
    app.crm.completeInteraction(requireCtx(req), parseIntParam(p.id, 'id')),
  );

  add('POST', '/api/travelers', (req) =>
    app.crm.createTraveler(requireCtx(req), req.body as never),
  );
  add('GET', '/api/travelers', (req) => {
    requireCtx(req);
    const cid = req.query.get('customer_id');
    return app.crm.listTravelers(cid ? parseIntParam(cid, 'customer_id') : undefined);
  });
  add('PUT', '/api/travelers/:id', (req, p) =>
    app.crm.updateTraveler(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('POST', '/api/travelers/:id/documents', (req, p) =>
    app.crm.addTravelDocument(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/travelers/:id/documents', (req, p) => {
    const ctx = requireCtx(req);
    const unmask = req.query.get('unmask') === 'true';
    if (unmask) {
      assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    }
    return app.crm.listTravelDocuments(parseIntParam(p.id, 'id'), unmask);
  });
  add('GET', '/api/travelers/:id/documents/:docId', (req, p) =>
    app.crm.getTravelDocumentById(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.docId, 'docId'),
    ),
  );
  add('PATCH', '/api/travelers/:id/documents/:docId/verify', (req, p) =>
    app.crm.verifyTravelDocument(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.docId, 'docId'),
      req.body.verified === undefined ? true : Boolean(req.body.verified),
    ),
  );
  add('POST', '/api/travelers/:id/loyalty', (req, p) =>
    app.crm.addTravelerLoyalty(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/travelers/:id/loyalty', (req, p) => {
    const ctx = requireCtx(req);
    const unmask = req.query.get('unmask') === 'true';
    if (unmask) {
      assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE, Roles.CONSULTOR, Roles.OPERACIONAL]);
    }
    return app.crm.listTravelerLoyalty(parseIntParam(p.id, 'id'), unmask);
  });
  add('DELETE', '/api/travelers/:id/loyalty/:loyaltyId', (req, p) =>
    app.crm.deleteTravelerLoyalty(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.loyaltyId, 'loyaltyId'),
    ),
  );

  // F9-F12: Suppliers, FX, Products, Packages
  add('POST', '/api/suppliers', (req) =>
    app.catalog.createSupplier(requireCtx(req), req.body as never),
  );
  add('GET', '/api/suppliers', (req) => {
    requireCtx(req);
    return app.catalog.listSuppliers(req.query.get('active_only') === 'true');
  });
  add('PATCH', '/api/suppliers/:id', (req, p) =>
    app.catalog.updateSupplier(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );

  add('POST', '/api/fx-rates', (req) =>
    app.catalog.setFxRate(requireCtx(req), req.body as never),
  );
  add('GET', '/api/fx-rates', (req) => {
    requireCtx(req);
    return app.catalog.listFxRates();
  });
  add('POST', '/api/fx-rates/convert', (req) => {
    requireCtx(req);
    return app.catalog.convertToBrl(
      String(req.body.currency_code ?? ''),
      Number(req.body.amount_orig_cents),
    );
  });

  add('POST', '/api/catalog/products', (req) =>
    app.catalog.createProduct(requireCtx(req), req.body as never),
  );
  add('GET', '/api/catalog/products', (req) => {
    requireCtx(req);
    return app.catalog.listProducts({
      service_type: req.query.get('service_type') ?? undefined,
      destination: req.query.get('destination') ?? undefined,
    });
  });

  add('POST', '/api/packages', (req) =>
    app.catalog.createPackageTemplate(requireCtx(req), req.body as never),
  );
  add('GET', '/api/packages', (req) => {
    requireCtx(req);
    return app.catalog.listPackages();
  });
  add('GET', '/api/package-orders', (req) => {
    const filter = req.query.get('package_id');
    return app.packageOrders.list(requireCtx(req), {
      status: req.query.get('status') ?? undefined,
      packageId: filter === null ? undefined : parseIntParam(filter, 'package_id'),
    });
  });
  add('PATCH', '/api/package-orders/:id/status', (req, p) =>
    app.packageOrders.updateStatus(requireCtx(req), parseIntParam(p.id, 'id'), req.body.status),
  );
  add('POST', '/api/package-orders/:id/convert', (req, p) =>
    app.packageOrders.convert(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('PATCH', '/api/packages/:id', (req, p) =>
    app.catalog.updatePackageTemplate(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('POST', '/api/promo-codes', (req) =>
    app.catalog.createPromoCode(requireCtx(req), req.body as never),
  );
  add('GET', '/api/promo-codes', (req) => {
    requireCtx(req);
    return app.catalog.listPromoCodes(req.query.get('active_only') === 'true');
  });
  add('POST', '/api/packages/:id/waitlist', (req, p) =>
    app.operations.addToPackageWaitlist(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      req.body as never,
    ),
  );
  add('GET', '/api/packages/:id/waitlist', (req, p) => {
    requireCtx(req);
    return app.operations.listWaitlist(parseIntParam(p.id, 'id'));
  });
  add('POST', '/api/packages/:id/waitlist/promote', (req, p) =>
    app.operations.promoteNextWaitlist(requireCtx(req), parseIntParam(p.id, 'id')),
  );

  // F33: Corporate Policies
  add('POST', '/api/corporate/policies', (req) =>
    app.operations.upsertCorporatePolicy(requireCtx(req), req.body as never),
  );
  add('GET', '/api/corporate/policies', (req) => {
    requireCtx(req);
    const cid = req.query.get('customer_id');
    return app.operations.listCorporatePolicies(cid ? parseIntParam(cid, 'customer_id') : undefined);
  });

  // F13-F18: Quotes, Items, Discount Approval, Itinerary, Expiration, Conversion
  add('POST', '/api/quotes', (req) =>
    app.quotes.createQuote(requireCtx(req), req.body as never),
  );
  add('GET', '/api/quotes', (req) => {
    requireCtx(req);
    const cid = req.query.get('customer_id');
    return app.quotes.listQuotes({
      status: req.query.get('status') ?? undefined,
      customer_id: cid ? parseIntParam(cid, 'customer_id') : undefined,
    });
  });
  add('POST', '/api/quotes/expire-overdue', (req) =>
    app.quotes.expireOverdueQuotes(
      requireCtx(req),
      typeof req.body.as_of_date === 'string' ? req.body.as_of_date : undefined,
    ),
  );
  add('GET', '/api/quotes/:id', (req, p) => {
    requireCtx(req);
    return app.quotes.getQuoteById(parseIntParam(p.id, 'id'));
  });
  add('POST', '/api/quotes/:id/items', (req, p) =>
    app.quotes.addQuoteItem(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('DELETE', '/api/quotes/:id/items/:itemId', (req, p) =>
    app.quotes.removeQuoteItem(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.itemId, 'itemId'),
    ),
  );
  add('POST', '/api/quotes/:id/itinerary', (req, p) =>
    app.quotes.setItineraryDays(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      (req.body.days as never) ?? [],
    ),
  );
  add('POST', '/api/quotes/:id/submit', (req, p) =>
    app.quotes.submitQuote(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      typeof req.body.extra_discount_cents === 'number'
        ? req.body.extra_discount_cents
        : undefined,
    ),
  );
  add('POST', '/api/quotes/:id/approve-discount', (req, p) =>
    app.quotes.approveQuoteDiscount(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/quotes/:id/approve', (req, p) =>
    app.quotes.approveQuoteByClient(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/quotes/:id/reject', (req, p) =>
    app.quotes.rejectQuote(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      String(req.body.reason ?? ''),
    ),
  );
  add('POST', '/api/quotes/:id/revise', (req, p) =>
    app.quotes.reviseQuote(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/quotes/:id/duplicate', (req, p) =>
    app.quotes.duplicateQuote(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('POST', '/api/quotes/:id/apply-promo', (req, p) =>
    app.quotes.applyPromoCode(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      String(req.body.code ?? ''),
    ),
  );
  add('POST', '/api/quotes/:id/convert', (req, p) =>
    app.quotes.convertToBooking(requireCtx(req), parseIntParam(p.id, 'id'), {
      as_of_date: typeof req.body.as_of_date === 'string' ? req.body.as_of_date : undefined,
      override_corporate_policy: Boolean(req.body.override_corporate_policy),
    }),
  );
  add('POST', '/api/quotes/:id/share-link', (req, p) =>
    app.quotes.createShareLink(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      typeof req.body.expires_in_days === 'number' ? req.body.expires_in_days : undefined,
      Boolean(req.body.force_new),
    ),
  );
  add('DELETE', '/api/share-links/:token', (req, p) =>
    revokeShareLink(app.db, requireCtx(req), String(p.token ?? '')),
  );
  add(
    'GET',
    '/api/public/proposals/:token',
    (_req, p) => {
      const token = String(p.token ?? '');
      const proposal = app.quotes.getPublicProposalByToken(token);
      const quoteId = resolveShareLink(app.db, token, 'quote').entity_id;
      const booking = app.db.prepare('SELECT id FROM bookings WHERE quote_id = ?').get(quoteId);
      const quote = app.db.prepare('SELECT package_id FROM quotes WHERE id = ?').get(quoteId);
      return { ...proposal, ...publicPackageTerms(quote?.package_id),
        pix: booking ? app.finance.getPublicBookingPix(Number(booking.id)) : null };
    },
    true,
  );
  add(
    'POST',
    '/api/public/proposals/:token/respond',
    (req, p) => app.quotes.respondPublicProposal(String(p.token ?? ''), req.body as never),
    true,
  );

  // F19-F23: Bookings, Travelers, Rooming, PNR, Readiness, Voucher
  add('GET', '/api/bookings', (req) => {
    requireCtx(req);
    const cid = req.query.get('customer_id');
    return app.bookings.listBookings({
      status: req.query.get('status') ?? undefined,
      customer_id: cid ? parseIntParam(cid, 'customer_id') : undefined,
      destination: req.query.get('destination') ?? undefined,
    });
  });
  add('GET', '/api/bookings/:id', (req, p) => {
    requireCtx(req);
    return app.bookings.getBookingById(parseIntParam(p.id, 'id'));
  });
  add('PATCH', '/api/bookings/:id/status', (req, p) =>
    app.bookings.updateBookingStatus(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      String(req.body.status ?? '') as BookingStatus,
    ),
  );
  add('POST', '/api/bookings/:id/travelers', (req, p) =>
    app.bookings.assignTraveler(requireCtx(req), parseIntParam(p.id, 'id'), {
      traveler_id: Number(req.body.traveler_id),
      room_label: typeof req.body.room_label === 'string' ? req.body.room_label : undefined,
      room_type: typeof req.body.room_type === 'string' ? (req.body.room_type as RoomType) : undefined,
      special_notes:
        typeof req.body.special_notes === 'string' ? req.body.special_notes : undefined,
    }),
  );
  add('PATCH', '/api/bookings/:id/travelers/:travelerId', (req, p) =>
    app.bookings.updateTravelerRoom(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.travelerId, 'travelerId'),
      req.body as { room_label?: string | null; room_type?: RoomType | null; special_notes?: string | null },
    ),
  );
  add('DELETE', '/api/bookings/:id/travelers/:travelerId', (req, p) =>
    app.bookings.removeTraveler(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.travelerId, 'travelerId'),
    ),
  );
  add('GET', '/api/bookings/:id/rooms', (req, p) => {
    requireCtx(req);
    return app.bookings.getRoomingList(parseIntParam(p.id, 'id'));
  });
  add('PATCH', '/api/bookings/:id/items/:itemId/pnr', (req, p) =>
    app.bookings.updateItemPnr(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      parseIntParam(p.itemId, 'itemId'),
      req.body as {
        pnr_code?: string;
        ticket_number?: string;
        status?: BookingItemStatus;
        supplier_deadline?: string;
        notes?: string;
      },
    ),
  );
  add('GET', '/api/bookings/:id/readiness', (req, p) => {
    requireCtx(req);
    return app.bookings.checkPreDepartureReadiness(
      parseIntParam(p.id, 'id'),
      req.query.get('as_of_date') ?? undefined,
    );
  });
  add('GET', '/api/bookings/:id/voucher', (req, p) =>
    app.bookings.generateVoucher(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/bookings/:id/share-link', (req, p) =>
    app.bookings.createShareLink(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      typeof req.body.expires_in_days === 'number' ? req.body.expires_in_days : undefined,
      Boolean(req.body.force_new),
    ),
  );
  add(
    'GET',
    '/api/public/vouchers/:token',
    (_req, p) => {
      const token = String(p.token ?? '');
      const voucher = app.bookings.getPublicVoucherByToken(token);
      const bookingId = resolveShareLink(app.db, token, 'booking').entity_id;
      const booking = app.db.prepare('SELECT package_id FROM bookings WHERE id = ?').get(bookingId);
      return { ...voucher, ...publicPackageTerms(booking?.package_id), pix: app.finance.getPublicBookingPix(bookingId) };
    },
    true,
  );
  add(
    'GET',
    '/api/public/vouchers/:token/calendar.ics',
    (_req, p) => {
      const cal = app.bookings.exportPublicVoucherIcal(String(p.token ?? ''));
      return new RawHttpResponse(cal.ics, 'text/calendar; charset=utf-8', 200, {
        'Content-Disposition': `attachment; filename="${cal.filename}"`,
      });
    },
    true,
  );
  add('GET', '/api/bookings/:id/calendar.ics', (req, p) => {
    const cal = app.bookings.exportBookingIcal(requireCtx(req), parseIntParam(p.id, 'id'));
    return new RawHttpResponse(cal.ics, 'text/calendar; charset=utf-8', 200, {
      'Content-Disposition': `attachment; filename="${cal.filename}"`,
    });
  });
  add(
    'POST',
    '/api/public/track-booking',
    (req) => {
      trackLimiter.assertAllowed(req.ip);
      try {
        const res = app.bookings.trackBookingPublic(req.body as never);
        trackLimiter.clear(req.ip);
        return res;
      } catch (err) {
        if (err instanceof AuthError) trackLimiter.recordFailure(req.ip);
        throw err;
      }
    },
    true,
  );
  add('POST', '/api/bookings/:id/insurances', (req, p) =>
    app.bookings.addBookingInsurance(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/bookings/:id/insurances', (req, p) => {
    requireCtx(req);
    return app.bookings.listBookingInsurances(parseIntParam(p.id, 'id'));
  });
  add('POST', '/api/bookings/:id/notes', (req, p) =>
    app.bookings.addBookingNote(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/bookings/:id/notes', (req, p) => {
    requireCtx(req);
    return app.bookings.listBookingNotes(
      parseIntParam(p.id, 'id'),
      req.query.get('visibility') ?? undefined,
    );
  });

  // F24-F29: Finance, Receivables, Payables, Overdue, Commissions, Cancellations, DRE
  add('POST', '/api/bookings/:id/receivables', (req, p) =>
    app.finance.createReceivablesPlan(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/receivables', (req) => {
    requireCtx(req);
    const bid = req.query.get('booking_id');
    return app.finance.listReceivables({
      booking_id: bid ? parseIntParam(bid, 'booking_id') : undefined,
      status: req.query.get('status') ?? undefined,
    });
  });
  add('GET', '/api/receivables/:id/receipt', (req, p) =>
    app.finance.getReceivableReceipt(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('GET', '/api/receivables/:id/pix', (req, p) =>
    app.finance.getReceivablePix(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/receivables/:id/pay', (req, p) =>
    app.finance.payReceivable(requireCtx(req), parseIntParam(p.id, 'id'), {
      amount_cents:
        typeof req.body.amount_cents === 'number' ? req.body.amount_cents : undefined,
      method: typeof req.body.method === 'string' ? (req.body.method as PaymentMethod) : undefined,
      fee_cents: typeof req.body.fee_cents === 'number' ? req.body.fee_cents : undefined,
      paid_at: typeof req.body.paid_at === 'string' ? req.body.paid_at : undefined,
    }),
  );
  add('POST', '/api/receivables/:id/redeem-voucher', (req, p) =>
    app.finance.redeemGiftVoucherOnReceivable(requireCtx(req), parseIntParam(p.id, 'id'), {
      voucher_code: String(req.body.voucher_code ?? ''),
      amount_cents:
        typeof req.body.amount_cents === 'number' ? req.body.amount_cents : undefined,
    }),
  );
  add('POST', '/api/gift-vouchers', (req) =>
    app.finance.createGiftVoucher(requireCtx(req), req.body as never),
  );
  add('GET', '/api/gift-vouchers', (req) => {
    requireCtx(req);
    const cid = req.query.get('customer_id');
    return app.finance.listGiftVouchers({
      status: req.query.get('status') ?? undefined,
      customer_id: cid ? parseIntParam(cid, 'customer_id') : undefined,
    });
  });
  add('GET', '/api/payables', (req) => {
    assertRole(requireCtx(req).user, FINANCIAL_ROLES);
    const bid = req.query.get('booking_id');
    return app.finance.listPayables({
      booking_id: bid ? parseIntParam(bid, 'booking_id') : undefined,
      status: req.query.get('status') ?? undefined,
    });
  });
  add('POST', '/api/payables/:id/pay', (req, p) =>
    app.finance.payPayable(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      typeof req.body.paid_at === 'string' ? req.body.paid_at : undefined,
    ),
  );
  add('POST', '/api/finance/mark-overdue', (req) =>
    app.finance.markOverdueAndCheckRisk(
      requireCtx(req),
      typeof req.body.as_of_date === 'string' ? req.body.as_of_date : undefined,
    ),
  );
  add('GET', '/api/finance/cashflow', (req) => {
    assertRole(requireCtx(req).user, FINANCIAL_ROLES);
    return app.finance.getCashflowSummary();
  });
  add('GET', '/api/finance/bank-accounts', (req) => app.banking.listAccounts(requireCtx(req)));
  add('POST', '/api/finance/bank-accounts', (req) => app.banking.createAccount(requireCtx(req), req.body as never));
  add('POST', '/api/finance/bank-statements/import', (req) => app.banking.importStatement(requireCtx(req), req.body as never));
  add('GET', '/api/finance/reconciliation', (req) => {
    const account = req.query.get('bank_account_id');
    return app.banking.listReconciliation(requireCtx(req),
      account ? parseIntParam(account, 'bank_account_id') : undefined,
      req.query.get('status') ?? undefined,
      parseIntParam(req.query.get('page') ?? '1', 'page'));
  });
  add('POST', '/api/finance/reconciliation/:txId/match', (req, p) =>
    app.banking.match(requireCtx(req), parseIntParam(p.txId, 'txId'), req.body as never),
  );
  add('GET', '/api/finance/fiscal-summary', (req) => {
    const data = app.finance.getFiscalSummary(requireCtx(req), req.query.get('month') ?? '');
    if (req.query.get('format') !== 'csv') return data;
    const decimal = (cents: number) => (cents / 100).toFixed(2).replace('.', ',');
    const row = [
      csvSafeCell(data.month, ';'), csvSafeCell(data.basis, ';'),
      decimal(data.gross_revenue_cents), decimal(data.supplier_transfers_cents), decimal(data.intermediation_base_cents),
    ];
    return new RawHttpResponse(
      '\uFEFFmês;regime;receita_bruta;repasses;base_intermediação\r\n' + row.join(';'),
      'text/csv; charset=utf-8',
    );
  });
  add('POST', '/api/bookings/:id/commissions/calculate', (req, p) =>
    app.finance.calculateCommission(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('GET', '/api/commissions', (req) => {
    requireCtx(req);
    const cid = req.query.get('consultant_id');
    return app.finance.listCommissions(cid ? parseIntParam(cid, 'consultant_id') : undefined);
  });
  add('POST', '/api/commissions/:id/pay', (req, p) =>
    app.finance.payCommission(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/bookings/:id/cancel', (req, p) =>
    app.finance.cancelBooking(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/bookings/:id/cancel-preview', (req, p) =>
    app.finance.previewCancellation(requireCtx(req), parseIntParam(p.id, 'id'), req.query.get('as_of_date') ?? undefined),
  );
  add('POST', '/api/bookings/:id/refund-requests', (req, p) =>
    app.finance.requestRefund(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/refund-requests', (req) => {
    requireCtx(req);
    const bid = req.query.get('booking_id');
    const cid = req.query.get('customer_id');
    return app.finance.listRefundRequests({
      status: req.query.get('status') ?? undefined,
      booking_id: bid ? parseIntParam(bid, 'booking_id') : undefined,
      customer_id: cid ? parseIntParam(cid, 'customer_id') : undefined,
    });
  });
  add('PATCH', '/api/refund-requests/:id', (req, p) =>
    app.finance.updateRefundRequest(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/reports/refunds', (req) => {
    requireCtx(req);
    return app.finance.getRefundAnalytics();
  });
  add('GET', '/api/bookings/:id/dre', (req, p) => {
    assertRole(requireCtx(req).user, FINANCIAL_ROLES);
    return app.finance.getBookingDre(parseIntParam(p.id, 'id'));
  });

  // F30-F36: Alerts, Incidents, NPS, Reports, Export
  add('POST', '/api/operations/alerts/scan', (req) =>
    app.operations.scanOperationalAlerts(
      requireCtx(req),
      typeof req.body.as_of_date === 'string' ? req.body.as_of_date : undefined,
    ),
  );
  add('GET', '/api/operations/alerts', (req) => {
    requireCtx(req);
    return app.operations.listAlerts(req.query.get('status') ?? undefined);
  });
  add('PATCH', '/api/operations/alerts/:id/resolve', (req, p) =>
    app.operations.resolveAlert(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      (req.body.status as 'resolvido' | 'ignorado') ?? 'resolvido',
    ),
  );
  add('POST', '/api/bookings/:id/incidents', (req, p) =>
    app.operations.createIncident(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/incidents', (req) => {
    requireCtx(req);
    return app.operations.listIncidents(req.query.get('status') ?? undefined);
  });
  add('PATCH', '/api/incidents/:id', (req, p) =>
    app.operations.updateIncident(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      req.body as {
        status?: IncidentStatus;
        resolution_notes?: string;
        compensation_cents?: number;
      },
    ),
  );
  add('POST', '/api/bookings/:id/nps', (req, p) =>
    app.operations.submitNps(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/reports/nps', (req) => {
    requireCtx(req);
    return app.operations.getNpsReport();
  });
  add('GET', '/api/reports/kpis', (req) => {
    requireCtx(req);
    return app.operations.getExecutiveKpis();
  });
  add('GET', '/api/search', (req) =>
    app.operations.globalSearch(requireCtx(req), req.query.get('q') ?? ''),
  );
  add('GET', '/api/operations/calendar', (req) =>
    app.operations.getOperationalCalendar(
      requireCtx(req),
      req.query.get('from') ?? undefined,
      req.query.get('to') ?? undefined,
    ),
  );
  add('GET', '/api/settings/agency', (req) => {
    assertRole(requireCtx(req).user, MANAGEMENT_ROLES);
    return app.operations.getAgencySettings(true);
  });
  add('PUT', '/api/settings/agency', (req) =>
    app.operations.updateAgencySettings(requireCtx(req), req.body as never),
  );
  add('GET', '/api/webhooks', (req) => app.webhooks.listWebhooks(requireCtx(req)));
  add('POST', '/api/webhooks/process-retries', (req) => app.webhooks.processRetries(requireCtx(req)));
  add('POST', '/api/webhooks', (req) => app.webhooks.createWebhook(requireCtx(req), req.body as never));
  add('PATCH', '/api/webhooks/:id', (req, p) =>
    app.webhooks.updateWebhook(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('DELETE', '/api/webhooks/:id', (req, p) =>
    app.webhooks.deleteWebhook(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('GET', '/api/webhooks/:id/deliveries', (req, p) =>
    app.webhooks.listDeliveries(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/webhooks/:id/test', (req, p) =>
    app.webhooks.testWebhook(requireCtx(req), parseIntParam(p.id, 'id')),
  );

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const corsHeaders = buildCorsHeaders(req);
    const method = (req.method ?? 'GET').toUpperCase();
    let routePattern: string | null = null;
    try {
      const rawUrl = req.url ?? '/';
      const url = new URL(rawUrl, 'http://localhost');

      if (method === 'OPTIONS') {
        res.writeHead(204, { ...SECURITY_HEADERS, ...corsHeaders });
        res.end();
        return;
      }

      if (method === 'GET' && url.pathname === '/favicon.ico') {
        res.writeHead(204, { ...SECURITY_HEADERS });
        res.end();
        return;
      }

      if (method === 'GET' && !url.pathname.startsWith('/api/')) {
        if (tryServeStatic(req, rawUrl, url.pathname, publicDir, res)) {
          return;
        }
      }

      const matched = matchRoute(routes, method, url.pathname);
      if (!matched) {
        throw new NotFoundError(`Rota ${method} ${url.pathname}`);
      }
      routePattern = matched.route.pattern;
      const ip = req.socket?.remoteAddress ?? 'local';
      if (matched.route.pattern.startsWith('/api/public/')) {
        publicLimiter.assertAllowed(ip);
        publicLimiter.recordFailure(ip);
      }

      let ctx: RequestContext | null = null;
      let tokenPayload: TokenPayload | null = null;
      if (!matched.route.public) {
        const auth = authenticate(req);
        ctx = auth.ctx;
        tokenPayload = auth.tokenPayload;
        if (
          ctx.user.must_change_password &&
          matched.route.pattern !== '/api/auth/password' &&
          matched.route.pattern !== '/api/auth/me' &&
          matched.route.pattern !== '/api/auth/logout'
        ) {
          throw new ForbiddenError('Altere sua senha temporária antes de continuar');
        }
      }

      const body =
        method === 'POST' || method === 'PUT' || method === 'PATCH'
          ? await readJsonBody(req)
          : {};

      const result = await matched.route.handler(
        {
          method,
          path: url.pathname,
          query: url.searchParams,
          body,
          ctx,
          tokenPayload,
          ip,
        },
        matched.params,
      );

      if (result instanceof RawHttpResponse) {
        sendCompressedResponse(req, res, result.statusCode, result.body, {
          'Content-Type': result.contentType,
          'Cache-Control': 'no-store',
          ...result.headers,
          ...corsHeaders,
        });
        return;
      }

      const statusCode = routeSuccessStatus(matched.route);
      let data = result;
      if (ctx && !(FINANCIAL_ROLES as readonly string[]).includes(ctx.user.role) &&
          data && typeof data === 'object' && 'payables' in data) {
        const { payables: _payables, ...operationalData } = data;
        data = operationalData;
      }
      sendJson(req, res, statusCode, { ok: true, data }, corsHeaders);
    } catch (err) {
      if (err instanceof DomainError) {
        const extra: Record<string, string | number> = { ...corsHeaders };
        if (
          err.statusCode === 429 &&
          typeof err.details === 'object' &&
          err.details !== null &&
          'retry_after_seconds' in err.details
        ) {
          extra['Retry-After'] = String((err.details as { retry_after_seconds: number }).retry_after_seconds);
        }
        sendJson(
          req,
          res,
          err.statusCode,
          {
            ok: false,
            error: { code: err.code, message: err.message, details: err.details },
          },
          extra,
        );
        return;
      }
      const requestId = randomUUID();
      console.error(JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'error',
        event: 'http_internal_error',
        status: 500,
        request_id: requestId,
        method,
        route: routePattern,
      }));
      sendJson(req, res, 500, { ok: false, error: { code: 'INTERNAL_ERROR', message: 'Erro interno inesperado' } }, {
        ...corsHeaders,
        'X-Request-Id': requestId,
        'Access-Control-Expose-Headers': 'X-Request-Id',
      });
    }
  };
}

export function createHttpServer(app: VoyageApp, publicDir?: string): http.Server {
  return http.createServer(createHttpHandler(app, publicDir));
}
