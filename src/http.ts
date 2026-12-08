import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { VoyageApp } from './app.ts';
import { csvSafeCell } from './csv.ts';
import {
  AuthError,
  DomainError,
  ForbiddenError,
  NotFoundError,
} from './errors.ts';
import {
  buildCorsHeaders,
  RawHttpResponse,
  readJsonBody,
  SECURITY_HEADERS,
  sendCompressedResponse,
  sendJson,
  tryServeStatic,
} from './http_transport.ts';
import { registerCatalogRoutes } from './http_routes/catalog.ts';
import { registerCrmRoutes } from './http_routes/crm.ts';
import { registerQuoteRoutes } from './http_routes/quotes.ts';
import {
  parseIntParam,
  publicPackageTerms,
  requireCtx,
  type AddRoute,
  type RouteDef,
  type RouteParams,
} from './http_routes/shared.ts';
import { buildOpenApiSpec, routeSuccessStatus } from './openapi.ts';
import { assertRole, verifyAuthToken, type TokenPayload } from './security.ts';
import { resolveShareLink } from './share_links.ts';
import type {
  BookingItemStatus,
  BookingStatus,
  IncidentStatus,
  PaymentMethod,
  RequestContext,
  RoomType,
} from './types.ts';
import { Roles } from './types.ts';

const FINANCIAL_ROLES = [Roles.ADMIN, Roles.GERENTE, Roles.FINANCEIRO] as const;
const MANAGEMENT_ROLES = [Roles.ADMIN, Roles.GERENTE] as const;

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

  registerCrmRoutes(app, add);
  registerCatalogRoutes(app, add);
  registerQuoteRoutes(app, add);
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
      return { ...voucher, ...publicPackageTerms(app, booking?.package_id), pix: app.finance.getPublicBookingPix(bookingId) };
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
