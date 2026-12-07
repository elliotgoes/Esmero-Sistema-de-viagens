import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { createHttpHandler } from '../src/http.ts';
import { assertProductionSecurityConfig } from '../src/security.ts';
import { seedIfEmpty } from '../src/seed.ts';
import { ServiceTypes } from '../src/types.ts';
import { addDaysIso, todayIso } from '../src/validators.ts';

async function invokeRawHttp(
  handler: ReturnType<typeof createHttpHandler>,
  method: string,
  url: string,
  token?: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: Record<string, unknown>;
}> {
  const payload = body !== undefined ? JSON.stringify(body) : '';
  const reqStream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  const headers: Record<string, string> = { ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';

  const req = Object.assign(reqStream, { method, url, headers }) as unknown as IncomingMessage;

  let statusCode = 200;
  let responseHeaders: Record<string, string | string[] | undefined> = {};
  const chunks: Buffer[] = [];

  await new Promise<void>((resolve, reject) => {
    const res = {
      writeHead(code: number, hdrs?: Record<string, string | string[] | undefined>) {
        statusCode = code;
        if (hdrs) responseHeaders = hdrs;
        return this;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        }
        resolve();
        return this;
      },
    } as unknown as ServerResponse;

    Promise.resolve(handler(req, res)).catch(reject);
  });

  const text = Buffer.concat(chunks).toString('utf8');
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // 204 or non-JSON
  }
  return { status: statusCode, headers: responseHeaders, text, json };
}

describe('Loop 3 Production Hardening, Public Portal, Global Search & Calendar', () => {
  it('aplica rate-limit 429 no login, revoga token no logout, altera senha e valida segredo em prod', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevJwtSecret = process.env.VOYAGE_JWT_SECRET;
    const prevOrigins = process.env.ALLOWED_ORIGINS;

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.VOYAGE_JWT_SECRET;
      assert.throws(() => assertProductionSecurityConfig(), /VOYAGE_JWT_SECRET/);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevJwtSecret === undefined) delete process.env.VOYAGE_JWT_SECRET;
      else process.env.VOYAGE_JWT_SECRET = prevJwtSecret;
    }

    const app = createApp();
    seedIfEmpty(app, TEST_DEMO_PASSWORD);
    const handler = createHttpHandler(app, path.resolve(process.cwd(), 'public'));

    try {
      // CORS preflight
      process.env.ALLOWED_ORIGINS = 'https://app.voyagecore.local';
      const corsOpt = await invokeRawHttp(handler, 'OPTIONS', '/api/health', undefined, undefined, {
        origin: 'https://app.voyagecore.local',
      });
      assert.equal(corsOpt.status, 204);
      assert.equal(corsOpt.headers['Access-Control-Allow-Origin'], 'https://app.voyagecore.local');

      // 1) Rate-limit 429 apos 10 falhas seguidas no login
      for (let i = 0; i < 10; i++) {
        const failRes = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
          email: 'consultor@voyagecore.local',
          password: 'SenhaErrada123',
        });
        assert.equal(failRes.status, 401);
      }
      const blocked = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'consultor@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers['Retry-After']) >= 1);
      assert.equal((blocked.json.error as { code?: string }).code, 'RATE_LIMITED');

      // 2) Login + Logout revoga token imediatamente (401 no /api/auth/me)
      const adminLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'admin@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      assert.equal(adminLogin.status, 200);
      const adminToken = (adminLogin.json.data as { token: string }).token;

      const meBefore = await invokeRawHttp(handler, 'GET', '/api/auth/me', adminToken);
      assert.equal(meBefore.status, 200);

      const logoutRes = await invokeRawHttp(handler, 'POST', '/api/auth/logout', adminToken, {});
      assert.equal(logoutRes.status, 200);

      const meAfter = await invokeRawHttp(handler, 'GET', '/api/auth/me', adminToken);
      assert.equal(meAfter.status, 401);

      // 3) Alterar propria senha e logar com nova senha
      const opLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'operacional@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      const opToken = (opLogin.json.data as { token: string }).token;

      const passRes = await invokeRawHttp(handler, 'PATCH', '/api/auth/password', opToken, {
        current_password: TEST_DEMO_PASSWORD,
        new_password: 'NovaSenha@2026',
      });
      assert.equal(passRes.status, 200);

      const oldLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'operacional@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      assert.equal(oldLogin.status, 401);

      const newLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'operacional@voyagecore.local',
        password: 'NovaSenha@2026',
      });
      assert.equal(newLogin.status, 200);
    } finally {
      if (prevOrigins === undefined) delete process.env.ALLOWED_ORIGINS;
      else process.env.ALLOWED_ORIGINS = prevOrigins;
      app.close();
    }
  });

  it('portal publico de proposta e voucher opera sem auth, bloqueia vazamento de custos e respeita revogacao', async () => {
    const app = createApp();
    seedIfEmpty(app, TEST_DEMO_PASSWORD);
    const handler = createHttpHandler(app, path.resolve(process.cwd(), 'public'));

    try {
      const consLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'consultor@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      const consToken = (consLogin.json.data as { token: string }).token;

      const customersRes = await invokeRawHttp(handler, 'GET', '/api/customers', consToken);
      const custId = ((customersRes.json.data as { items: Array<{ id: number }> }).items[0])!.id;
      const suppliersRes = await invokeRawHttp(handler, 'GET', '/api/suppliers?active_only=true', consToken);
      const supId = (suppliersRes.json.data as Array<{ id: number }>)[0]!.id;

      const dep = addDaysIso(todayIso(), 25);
      const ret = addDaysIso(dep, 5);
      const qCreate = await invokeRawHttp(handler, 'POST', '/api/quotes', consToken, {
        customer_id: custId,
        title: 'Escapada Lisboa Portal',
        destination: 'Lisboa',
        country: 'Portugal',
        is_international: true,
        departure_date: dep,
        return_date: ret,
        travelers_count: 2,
      });
      assert.equal(qCreate.status, 201);
      const quoteId = (qCreate.json.data as { id: number }).id;

      await invokeRawHttp(handler, 'POST', `/api/quotes/${quoteId}/items`, consToken, {
        supplier_id: supId,
        service_type: ServiceTypes.AEREO,
        description: 'Voo GRU-LIS Executivo',
        quantity: 2,
        currency_code: 'BRL',
        unit_cost_orig_cents: 450_000,
        markup_pct: 20,
      });
      await invokeRawHttp(handler, 'POST', `/api/quotes/${quoteId}/itinerary`, consToken, {
        days: [{ day_number: 1, title: 'Chegada a Lisboa', description: 'Transfer privativo', location: 'Lisboa' }],
      });
      await invokeRawHttp(handler, 'POST', `/api/quotes/${quoteId}/submit`, consToken, {});

      // Gera link publico da proposta
      const shareQtRes = await invokeRawHttp(handler, 'POST', `/api/quotes/${quoteId}/share-link`, consToken, {});
      assert.equal(shareQtRes.status, 201);
      const propToken = (shareQtRes.json.data as { token: string }).token;

      // Acessa SEM token de autenticacao e verifica ausencia total de custos/margem/markup/fornecedor interno
      const pubPropRes = await invokeRawHttp(handler, 'GET', `/api/public/proposals/${propToken}`);
      assert.equal(pubPropRes.status, 200);
      assert.equal(/net_cost|cost_brl_cents|unit_cost_orig|subtotal_cost|markup|margin|supplier_id|fx_rate_used|iof_pct/i.test(pubPropRes.text), false);
      const propData = pubPropRes.json.data as { proposal: { code: string; status: string }; items: unknown[]; itinerary: unknown[] };
      assert.equal(propData.items.length, 1);
      assert.equal(propData.itinerary.length, 1);

      // Cliente solicita ajuste e depois aprova pelo portal publico
      const adjRes = await invokeRawHttp(
        handler,
        'POST',
        `/api/public/proposals/${propToken}/respond`,
        undefined,
        { action: 'solicitar_ajuste', client_name: 'Camila', comment: 'Incluir seguro viagem' },
      );
      assert.equal(adjRes.status, 201);

      const appRes = await invokeRawHttp(
        handler,
        'POST',
        `/api/public/proposals/${propToken}/respond`,
        undefined,
        { action: 'aprovar', client_name: 'Camila', comment: 'De acordo!' },
      );
      assert.equal(appRes.status, 201);
      assert.equal(
        ((appRes.json.data as { proposal: { proposal: { status: string } } }).proposal.proposal.status),
        'aprovada',
      );

      // Verifica alerta automatico gerado para equipe interna
      const alertsRes = await invokeRawHttp(handler, 'GET', '/api/operations/alerts?status=aberto', consToken);
      const alerts = alertsRes.json.data as Array<{ alert_type: string; quote_id: number | null }>;
      assert.ok(alerts.some((a) => a.quote_id === quoteId && a.alert_type === 'PROPOSTA_AJUSTE_SOLICITADO'));
      assert.ok(alerts.some((a) => a.quote_id === quoteId && a.alert_type === 'PROPOSTA_APROVADA_CLIENTE'));

      // Revoga link -> GET publico retorna 410 (ou 404/410)
      const revRes = await invokeRawHttp(handler, 'DELETE', `/api/share-links/${propToken}`, consToken);
      assert.equal(revRes.status, 200);
      const afterRev = await invokeRawHttp(handler, 'GET', `/api/public/proposals/${propToken}`);
      assert.ok([404, 410].includes(afterRev.status));

      // Voucher publico sem auth e sem dados financeiros internos
      const bkList = await invokeRawHttp(handler, 'GET', '/api/bookings', consToken);
      const confirmedBk = (bkList.json.data as Array<{ id: number; status: string }>).find((b) =>
        ['confirmada', 'emitida', 'em_viagem', 'concluida'].includes(b.status),
      )!;
      const shareBk = await invokeRawHttp(
        handler,
        'POST',
        `/api/bookings/${confirmedBk.id}/share-link`,
        consToken,
        {},
      );
      assert.equal(shareBk.status, 201);
      const vchToken = (shareBk.json.data as { token: string }).token;

      const pubVch = await invokeRawHttp(handler, 'GET', `/api/public/vouchers/${vchToken}`);
      assert.equal(pubVch.status, 200);
      assert.equal(/cost_brl|sell_brl|margin_brl|total_sell|total_cost|receivables|payables/i.test(pubVch.text), false);
      const vchData = pubVch.json.data as { voucher_number: string; services: unknown[]; rooming: Record<string, unknown> };
      assert.ok(vchData.voucher_number.startsWith('VCH-'));
      assert.ok(vchData.services.length >= 1);
      assert.ok(Array.isArray(vchData.rooming.rooms));
    } finally {
      app.close();
    }
  });

  it('busca global, agenda operacional, recibo de recebivel e admin db health/backup', async () => {
    const app = createApp();
    seedIfEmpty(app, TEST_DEMO_PASSWORD);
    const handler = createHttpHandler(app, path.resolve(process.cwd(), 'public'));

    try {
      const adminLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'admin@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      const adminToken = (adminLogin.json.data as { token: string }).token;

      const finLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'financeiro@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      const finToken = (finLogin.json.data as { token: string }).token;

      // Global Search
      const searchRes = await invokeRawHttp(handler, 'GET', '/api/search?q=Camila', adminToken);
      assert.equal(searchRes.status, 200);
      const sData = searchRes.json.data as { customers: unknown[]; travelers: unknown[] };
      assert.ok(sData.customers.length >= 1);

      // Financeiro NAO enxerga cotacoes na busca global (RBAC)
      const searchFin = await invokeRawHttp(handler, 'GET', '/api/search?q=VYQ', finToken);
      assert.equal((searchFin.json.data as { quotes: unknown[] }).quotes.length, 0);

      // Agenda operacional em intervalo amplo
      const calFrom = todayIso();
      const calTo = addDaysIso(calFrom, 120);
      const calRes = await invokeRawHttp(
        handler,
        'GET',
        `/api/operations/calendar?from=${calFrom}&to=${calTo}`,
        adminToken,
      );
      assert.equal(calRes.status, 200);
      const calData = calRes.json.data as { count: number; events: Array<{ event_type: string }> };
      assert.ok(calData.count >= 1);

      // Recibo de recebivel pago/parcial
      const recRes = await invokeRawHttp(handler, 'GET', '/api/receivables', finToken);
      const receivables = recRes.json.data as Array<{ id: number; status: string; paid_cents: number }>;
      const paidRec = receivables.find((r) => r.paid_cents > 0 && (r.status === 'pago' || r.status === 'parcial'))!;
      const receiptRes = await invokeRawHttp(
        handler,
        'GET',
        `/api/receivables/${paidRec.id}/receipt`,
        finToken,
      );
      assert.equal(receiptRes.status, 200);
      assert.ok(String((receiptRes.json.data as { receipt_number: string }).receipt_number).startsWith('REC-'));

      // Admin DB Health (admin ok, financeiro 403) + Backup em :memory: retorna erro claro 400
      const healthRes = await invokeRawHttp(handler, 'GET', '/api/admin/db/health', adminToken);
      assert.equal(healthRes.status, 200);
      const hData = healthRes.json.data as { ok: boolean; integrity: string; table_count: number };
      assert.equal(hData.ok, true);
      assert.equal(hData.integrity, 'ok');
      assert.ok(hData.table_count >= 25);

      const healthDenied = await invokeRawHttp(handler, 'GET', '/api/admin/db/health', finToken);
      assert.equal(healthDenied.status, 403);

      const backupMem = await invokeRawHttp(handler, 'POST', '/api/admin/db/backup', adminToken, {});
      assert.equal(backupMem.status, 400);
    } finally {
      app.close();
    }
  });
});
