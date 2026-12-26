import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { AgencyApp } from './app.ts';
import {
  AuthError,
  DomainError,
  ForbiddenError,
  NotFoundError,
} from './errors.ts';
import {
  buildCorsHeaders,
  MAX_PDF_UPLOAD_BYTES,
  RawHttpResponse,
  readJsonBody,
  readRawBody,
  SECURITY_HEADERS,
  sendCompressedResponse,
  sendJson,
  SseStreamResponse,
  tryServeStatic,
} from './http_transport.ts';
import { registerBookingRoutes } from './http_routes/bookings.ts';
import { registerCatalogRoutes } from './http_routes/catalog.ts';
import { registerCrmRoutes } from './http_routes/crm.ts';
import { registerFinanceRoutes } from './http_routes/finance.ts';
import { registerOperationsRoutes } from './http_routes/operations.ts';
import { registerQuoteRoutes } from './http_routes/quotes.ts';
import { registerTeamTalkRoutes } from './http_routes/teamtalk.ts';
import {
  createWindowRateLimiter,
  FINANCIAL_ROLES,
  parseIntParam,
  requireCtx,
  type AddRoute,
  type RouteDef,
  type RouteParams,
} from './http_routes/shared.ts';
import { buildOpenApiSpec, routeSuccessStatus } from './openapi.ts';
import { assertRole, verifyAuthToken, type TokenPayload } from './security.ts';
import type { RequestContext } from './types.ts';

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
  app: AgencyApp,
  publicDir = path.resolve(process.cwd(), 'public'),
): http.RequestListener {
  const routes: RouteDef[] = [];
  const loginLimiter = createWindowRateLimiter(10, 15 * 60 * 1000, 'Muitas tentativas de login falhas');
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

  const add: AddRoute = (method, pattern, handler, isPublic = false) => {
    routes.push({
      method,
      pattern,
      segments: pattern.split('/').filter(Boolean),
      public: isPublic,
      handler,
    });
  };

  // F36: Health check
  add('GET', '/api/health', () => ({ status: 'ok', service: 'agencia-viagens' }), true);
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
  add('POST', '/api/users/:id/reset-password', (req, p) =>
    app.auth.resetUserPassword(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/audit-logs', (req) =>
    app.auth.queryAuditLogs(requireCtx(req), {
      entityType: req.query.get('entity_type') ?? undefined,
      entityId: req.query.get('entity_id') ?? undefined,
      action: req.query.get('action') ?? undefined,
      limit: req.query.get('limit') ? Number(req.query.get('limit')) : undefined,
    }),
  );

  registerCrmRoutes(app, add);
  registerCatalogRoutes(app, add);
  registerQuoteRoutes(app, add);
  registerBookingRoutes(app, add);
  registerFinanceRoutes(app, add);
  registerOperationsRoutes(app, add);
  registerTeamTalkRoutes(app, add);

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

      let body: Record<string, unknown> = {};
      let rawBody: Buffer | undefined;
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        const ct = String(req.headers['content-type'] ?? '').toLowerCase();
        if (
          matched.route.pattern === '/api/teamtalk/conversations/:id/attachments' &&
          !ct.includes('application/json')
        ) {
          rawBody = await readRawBody(req, MAX_PDF_UPLOAD_BYTES);
        } else {
          body = await readJsonBody(req);
        }
      }

      const result = await matched.route.handler(
        {
          method,
          path: url.pathname,
          query: url.searchParams,
          body,
          rawBody,
          headers: req.headers,
          ctx,
          tokenPayload,
          ip,
        },
        matched.params,
      );

      if (result instanceof SseStreamResponse) {
        result.connect(req, res, { ...SECURITY_HEADERS, ...corsHeaders });
        return;
      }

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

export function createHttpServer(app: AgencyApp, publicDir?: string): http.Server {
  return http.createServer(createHttpHandler(app, publicDir));
}
