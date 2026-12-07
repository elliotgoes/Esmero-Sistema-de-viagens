import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { createApp } from '../src/app.ts';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { createHttpHandler } from '../src/http.ts';
import { signWebhookPayload } from '../src/modules/webhooks.service.ts';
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
  raw: Buffer;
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

  const raw = Buffer.concat(chunks);
  const decodedBuf =
    responseHeaders['Content-Encoding'] === 'gzip' ? zlib.gunzipSync(raw) : raw;
  const text = decodedBuf.toString('utf8');
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // non-json asset or 204
  }
  return { status: statusCode, headers: responseHeaders, raw, text, json };
}

describe('Loop 4 White-Label, Quote Clone, CRM Follow-ups, Webhooks, Gzip & OpenAPI', () => {
  it('configura White-Label com validacao de CNPJ/hex e reflete em proposta publica, voucher publico e recibo', async () => {
    const app = createApp();
    seedIfEmpty(app, TEST_DEMO_PASSWORD);
    const handler = createHttpHandler(app, path.resolve(process.cwd(), 'public'));

    try {
      const admLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'admin@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      const admToken = (admLogin.json.data as { token: string }).token;

      // CNPJ invalido -> 400
      const badCnpj = await invokeRawHttp(handler, 'PUT', '/api/settings/agency', admToken, {
        trade_name: 'Destino Mar',
        cnpj: '11111111111111',
        brand_color: '#1e3a8a',
      });
      assert.equal(badCnpj.status, 400);

      // Cor invalida -> 400
      const badColor = await invokeRawHttp(handler, 'PUT', '/api/settings/agency', admToken, {
        trade_name: 'Destino Mar',
        brand_color: 'azul',
      });
      assert.equal(badColor.status, 400);

      // Configura White-Label valido
      const okSave = await invokeRawHttp(handler, 'PUT', '/api/settings/agency', admToken, {
        trade_name: 'Bahia Luxe Turismo',
        legal_name: 'Bahia Luxe Operadora Ltda',
        cnpj: '11222333000181',
        cadastur: '29.111222.10.0001-5',
        email: 'concierge@bahialuxe.com.br',
        whatsapp: '5571988887777',
        brand_color: '#14532d',
        footer_note: 'Atendimento VIP Bahia Luxe 24h',
      });
      assert.equal(okSave.status, 200);

      const getSet = await invokeRawHttp(handler, 'GET', '/api/settings/agency', admToken);
      assert.equal(getSet.status, 200);
      assert.equal((getSet.json.data as { trade_name: string }).trade_name, 'Bahia Luxe Turismo');

      // Reflete na Proposta Publica
      const qtList = await invokeRawHttp(handler, 'GET', '/api/quotes', admToken);
      const quote = (qtList.json.data as Array<{ id: number; status: string }>).find(
        (q) => q.status !== 'substituida',
      )!;
      const qtShare = await invokeRawHttp(
        handler,
        'POST',
        `/api/quotes/${quote.id}/share-link`,
        admToken,
        {},
      );
      const propRes = await invokeRawHttp(
        handler,
        'GET',
        `/api/public/proposals/${(qtShare.json.data as { token: string }).token}`,
      );
      assert.equal(propRes.status, 200);
      const propAg = (propRes.json.data as { agency: Record<string, unknown> }).agency;
      assert.equal(propAg.trade_name, 'Bahia Luxe Turismo');
      assert.equal(propAg.cadastur, '29.111222.10.0001-5');
      assert.equal(propAg.brand_color, '#14532d');

      // Reflete no Voucher Publico
      const bkList = await invokeRawHttp(handler, 'GET', '/api/bookings', admToken);
      const bk = (bkList.json.data as Array<{ id: number; status: string }>).find((b) =>
        ['confirmada', 'emitida', 'em_viagem', 'concluida'].includes(b.status),
      )!;
      const bkShare = await invokeRawHttp(
        handler,
        'POST',
        `/api/bookings/${bk.id}/share-link`,
        admToken,
        {},
      );
      const vchRes = await invokeRawHttp(
        handler,
        'GET',
        `/api/public/vouchers/${(bkShare.json.data as { token: string }).token}`,
      );
      assert.equal(vchRes.status, 200);
      const vchAg = (vchRes.json.data as { agency: Record<string, unknown> }).agency;
      assert.equal(vchAg.trade_name, 'Bahia Luxe Turismo');
      assert.equal(vchAg.whatsapp, '5571988887777');

      // Reflete no Recibo Financeiro
      const recList = await invokeRawHttp(handler, 'GET', '/api/receivables', admToken);
      const paidRec = (recList.json.data as Array<{ id: number; status: string; paid_cents: number }>).find(
        (r) => r.paid_cents > 0 && (r.status === 'pago' || r.status === 'parcial'),
      )!;
      const receiptRes = await invokeRawHttp(
        handler,
        'GET',
        `/api/receivables/${paidRec.id}/receipt`,
        admToken,
      );
      assert.equal(receiptRes.status, 200);
      const recAg = (receiptRes.json.data as { agency: Record<string, unknown> }).agency;
      assert.equal(recAg.trade_name, 'Bahia Luxe Turismo');
      assert.equal(recAg.cnpj, '11222333000181');
    } finally {
      app.close();
    }
  });

  it('duplica cotacao com itens/roteiro, registra CRM follow-up na agenda e dispara webhooks HMAC', async () => {
    const app = createApp();
    seedIfEmpty(app, TEST_DEMO_PASSWORD);
    const handler = createHttpHandler(app, path.resolve(process.cwd(), 'public'));

    const capturedRequests: Array<{ url: string; eventType: string; signature: string; payloadJson: string }> = [];
    app.webhooks.setTransport(async (input) => {
      capturedRequests.push(input);
      return { ok: true, status: 202, body: '{"received":true}' };
    });

    try {
      const mgrLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'gerente@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      const mgrToken = (mgrLogin.json.data as { token: string }).token;

      // 1) Duplicar cotacao com novo cliente e datas
      const custsRes = await invokeRawHttp(handler, 'GET', '/api/customers', mgrToken);
      const customers = (custsRes.json.data as { items: Array<{ id: number }> }).items;
      const suppliersRes = await invokeRawHttp(handler, 'GET', '/api/suppliers?active_only=true', mgrToken);
      const supId = (suppliersRes.json.data as Array<{ id: number }>)[0]!.id;

      const dep = addDaysIso(todayIso(), 15);
      const ret = addDaysIso(dep, 4);
      const origQRes = await invokeRawHttp(handler, 'POST', '/api/quotes', mgrToken, {
        customer_id: customers[0]!.id,
        title: 'Pacote Base Serra Gaucha',
        destination: 'Gramado',
        departure_date: dep,
        return_date: ret,
      });
      const origId = (origQRes.json.data as { id: number }).id;

      await invokeRawHttp(handler, 'POST', `/api/quotes/${origId}/items`, mgrToken, {
        supplier_id: supId,
        service_type: ServiceTypes.HOSPEDAGEM,
        description: 'Hotel Bavaria 4 noites',
        quantity: 1,
        currency_code: 'BRL',
        unit_cost_orig_cents: 120_000,
        markup_pct: 20,
      });
      await invokeRawHttp(handler, 'POST', `/api/quotes/${origId}/itinerary`, mgrToken, {
        days: [{ day_number: 1, title: 'Lago Negro', description: 'Passeio livre' }],
      });

      const dupDep = addDaysIso(todayIso(), 40);
      const dupRet = addDaysIso(dupDep, 4);
      const dupRes = await invokeRawHttp(handler, 'POST', `/api/quotes/${origId}/duplicate`, mgrToken, {
        customer_id: customers[1]?.id ?? customers[0]!.id,
        title: 'Gramado Personalizada Cliente B',
        departure_date: dupDep,
        return_date: dupRet,
      });
      assert.equal(dupRes.status, 201);
      const dupData = dupRes.json.data as {
        id: number;
        status: string;
        title: string;
        items: unknown[];
        itinerary: unknown[];
      };
      assert.notEqual(dupData.id, origId);
      assert.equal(dupData.status, 'rascunho');
      assert.equal(dupData.title, 'Gramado Personalizada Cliente B');
      assert.equal(dupData.items.length, 1);
      assert.equal(dupData.itinerary.length, 1);

      // 2) CRM Interactions + Follow-up aparecendo na Agenda Operacional
      const followDate = addDaysIso(todayIso(), 3);
      const intCreate = await invokeRawHttp(
        handler,
        'POST',
        `/api/customers/${customers[0]!.id}/interactions`,
        mgrToken,
        {
          channel: 'whatsapp',
          summary: 'Retornar sobre aéreos executivos',
          next_followup_at: followDate,
        },
      );
      assert.equal(intCreate.status, 201);
      const intId = (intCreate.json.data as { id: number }).id;

      const intList = await invokeRawHttp(
        handler,
        'GET',
        `/api/customers/${customers[0]!.id}/interactions`,
        mgrToken,
      );
      assert.equal(intList.status, 200);
      assert.ok((intList.json.data as Array<{ id: number }>).some((x) => x.id === intId));

      const calRes = await invokeRawHttp(
        handler,
        'GET',
        `/api/operations/calendar?from=${todayIso()}&to=${addDaysIso(todayIso(), 10)}`,
        mgrToken,
      );
      const calEvents = (calRes.json.data as { events: Array<{ event_type: string; entity_id: number }> }).events;
      assert.ok(calEvents.some((e) => e.event_type === 'followup_crm' && e.entity_id === customers[0]!.id));

      const intDone = await invokeRawHttp(handler, 'PATCH', `/api/interactions/${intId}/complete`, mgrToken, {});
      assert.equal(intDone.status, 200);
      assert.equal((intDone.json.data as { status: string }).status, 'concluida');

      // 3) Webhooks CRUD + assinatura HMAC + deliveries
      const hookSecret = 'whsec_test_loop4_hmac_secret_12345';
      const hookCreate = await invokeRawHttp(handler, 'POST', '/api/webhooks', mgrToken, {
        name: 'ERP Teste Loop 4',
        url: 'https://hooks.example.test/voyage',
        secret: hookSecret,
        events: ['booking.created', 'webhook.test'],
      });
      assert.equal(hookCreate.status, 201);
      const hookId = (hookCreate.json.data as { id: number }).id;

      const hookTest = await invokeRawHttp(handler, 'POST', `/api/webhooks/${hookId}/test`, mgrToken, {});
      assert.equal(hookTest.status, 201);
      const delivery = hookTest.json.data as { status: string; http_status: number; signature: string; payload_json: string };
      assert.equal(delivery.status, 'sucesso');
      assert.equal(delivery.http_status, 202);
      assert.equal(delivery.signature, signWebhookPayload(hookSecret, delivery.payload_json));

      // Dispara booking.created real ao converter cotacao aprovada
      await invokeRawHttp(handler, 'POST', `/api/quotes/${origId}/submit`, mgrToken, {});
      await invokeRawHttp(handler, 'POST', `/api/quotes/${origId}/approve`, mgrToken, {});
      await invokeRawHttp(handler, 'POST', `/api/quotes/${origId}/convert`, mgrToken, { override_corporate_policy: true });
      await app.webhooks.flush();

      const delivsRes = await invokeRawHttp(handler, 'GET', `/api/webhooks/${hookId}/deliveries`, mgrToken);
      const deliveries = delivsRes.json.data as Array<{ event_type: string; signature: string; payload_json: string }>;
      assert.ok(deliveries.some((d) => d.event_type === 'booking.created'));
      const createdDelivery = deliveries.find((d) => d.event_type === 'booking.created')!;
      assert.equal(createdDelivery.signature, signWebhookPayload(hookSecret, createdDelivery.payload_json));
      assert.ok(capturedRequests.some((r) => r.eventType === 'booking.created'));
    } finally {
      app.close();
    }
  });

  it('envia headers CSP e Cache-Control, comprime gzip > 1KB e expoe /api/openapi.json', async () => {
    const app = createTestApp(':memory:');
    const handler = createHttpHandler(app, path.resolve(process.cwd(), 'public'));

    try {
      const openapiRes = await invokeRawHttp(
        handler,
        'GET',
        '/api/openapi.json',
        undefined,
        undefined,
        { 'accept-encoding': 'gzip' },
      );
      assert.equal(openapiRes.status, 200);
      assert.equal(openapiRes.headers['Content-Encoding'], 'gzip');
      assert.equal(openapiRes.headers['Cache-Control'], 'no-store');
      assert.ok(String(openapiRes.headers['Content-Security-Policy']).includes("object-src 'none'"));
      assert.ok(String(openapiRes.headers['Content-Security-Policy']).includes("frame-ancestors 'none'"));
      assert.equal(openapiRes.json.openapi, '3.1.0');
      const paths = openapiRes.json.paths as Record<string, unknown>;
      assert.ok(paths['/api/settings/agency']);
      assert.ok(paths['/api/webhooks']);
      assert.ok(paths['/api/public/proposals/{token}']);

      const staticJs = await invokeRawHttp(
        handler,
        'GET',
        '/dist/main.js',
        undefined,
        undefined,
        { 'accept-encoding': 'gzip' },
      );
      assert.equal(staticJs.status, 200);
      assert.equal(staticJs.headers['Cache-Control'], 'public, max-age=300');
      assert.equal(staticJs.headers['Content-Encoding'], 'gzip');
    } finally {
      app.close();
    }
  });
});
