import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { createHttpHandler } from '../src/http.ts';
import { seedIfEmpty } from '../src/seed.ts';
import { RoomTypes, ServiceTypes, TravelerCategories } from '../src/types.ts';
import { addDaysIso, todayIso } from '../src/validators.ts';

async function invokeRawHttp(
  handler: ReturnType<typeof createHttpHandler>,
  method: string,
  url: string,
  token?: string,
  rawBody?: string | object,
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: Record<string, unknown>;
}> {
  const payload =
    rawBody === undefined
      ? ''
      : typeof rawBody === 'string'
        ? rawBody
        : JSON.stringify(rawBody);
  const reqStream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (rawBody !== undefined) headers['content-type'] = 'application/json';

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
    // 204 or non-JSON asset
  }
  return { status: statusCode, headers: responseHeaders, text, json };
}

describe('Loop 2 Hardening: HTTP Limits, Corporate Hotel Cap, Workflows & Enriched Endpoints', () => {
  it('aplica headers de seguranca, favicon 204 e bloqueia JSON > 1MB com 413', async () => {
    const app = createTestApp(':memory:');
    const handler = createHttpHandler(app, path.resolve(process.cwd(), 'public'));

    try {
      const home = await invokeRawHttp(handler, 'GET', '/');
      assert.equal(home.status, 200);
      assert.equal(home.headers['X-Content-Type-Options'], 'nosniff');
      assert.equal(home.headers['X-Frame-Options'], 'SAMEORIGIN');
      assert.equal(home.headers['Referrer-Policy'], 'same-origin');

      const health = await invokeRawHttp(handler, 'GET', '/api/health');
      assert.equal(health.status, 200);
      assert.equal(health.headers['X-Content-Type-Options'], 'nosniff');
      assert.equal(health.headers['X-Frame-Options'], 'SAMEORIGIN');

      const fav = await invokeRawHttp(handler, 'GET', '/favicon.ico');
      assert.equal(fav.status, 204);

      const oversized = JSON.stringify({ data: 'a'.repeat(1_050_000) });
      const res413 = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, oversized);
      assert.equal(res413.status, 413);
      const err = res413.json.error as { code?: string };
      assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
    } finally {
      app.close();
    }
  });

  it('valida max_daily_hotel_cents, reset de aprovacao ao editar item e auto-promocao de PNR nao dispara se todos cancelados', async () => {
    const app = createApp();
    seedIfEmpty(app, TEST_DEMO_PASSWORD);

    try {
      const mgr = app.auth.login('gerente@voyagecore.local', TEST_DEMO_PASSWORD);
      const cons = app.auth.login('consultor@voyagecore.local', TEST_DEMO_PASSWORD);
      const op = app.auth.login('operacional@voyagecore.local', TEST_DEMO_PASSWORD);

      const pjList = app.crm.searchCustomers({ type: 'PJ' });
      const pj = pjList.items[0] as { id: number };
      const suppliers = app.catalog.listSuppliers(true);
      const hotelSup = suppliers.find((s) => s.category === ServiceTypes.HOSPEDAGEM) ?? suppliers[0]!;

      // Configura centro de custo com teto de diaria de hotel = R$ 400,00 (40000 cents)
      app.operations.upsertCorporatePolicy(
        { user: mgr.user },
        {
          customer_id: pj.id,
          cost_center_code: 'HOTEL-CAP',
          cost_center_name: 'Teto Hotel Diaria',
          max_total_booking_cents: 2_000_000,
          max_daily_hotel_cents: 40_000,
        },
      );

      const dep = addDaysIso(todayIso(), 20);
      const ret = addDaysIso(dep, 4); // 4 noites
      const quote = app.quotes.createQuote(
        { user: cons.user },
        {
          customer_id: pj.id,
          cost_center_code: 'HOTEL-CAP',
          title: 'Viagem Hotel Teto',
          destination: 'São Paulo',
          departure_date: dep,
          return_date: ret,
        },
      );
      const quoteId = Number(quote.id);

      // Item de hospedagem custando R$ 2.000 no total (R$ 500/noite -> supera 400/noite)
      // Coloca desconto de 10% para cair em 'aguardando_aprovacao'
      app.quotes.addQuoteItem(
        { user: cons.user },
        quoteId,
        {
          supplier_id: Number(hotelSup.id),
          service_type: ServiceTypes.HOSPEDAGEM,
          description: 'Hotel 4 noites',
          quantity: 1,
          currency_code: 'BRL',
          unit_cost_orig_cents: 160_000,
          markup_pct: 25, // sell = 200_000 cents -> 50_000/noite
        },
      );

      const submittedWait = app.quotes.submitQuote({ user: cons.user }, quoteId, 20_000); // 10% > alcada 5%
      assert.equal(submittedWait.status, 'aguardando_aprovacao');

      // Ao adicionar novo item durante 'aguardando_aprovacao', status volta para 'rascunho'
      const afterEdit = app.quotes.addQuoteItem(
        { user: cons.user },
        quoteId,
        {
          supplier_id: Number(hotelSup.id),
          service_type: ServiceTypes.TRANSPORTE,
          description: 'Transfer aeroporto',
          quantity: 1,
          currency_code: 'BRL',
          unit_cost_orig_cents: 20_000,
          markup_pct: 10,
        },
      );
      assert.equal(afterEdit.status, 'rascunho');
      assert.equal(afterEdit.discount_approved_by, null);

      // Re-submete com desconto dentro da alçada (0%) -> vai direto para 'enviada', depois cliente aprova
      const sent = app.quotes.submitQuote({ user: cons.user }, quoteId, 0);
      assert.equal(sent.status, 'enviada');
      app.quotes.approveQuoteByClient({ user: cons.user }, quoteId);

      // Consultor nao pode converter porque diaria media do hotel (50000) > cap (40000)
      assert.throws(
        () => app.quotes.convertToBooking({ user: cons.user }, quoteId),
        /Diária média de hotel/,
      );

      // Gerente pode converter usando override explicito
      const booking = app.quotes.convertToBooking(
        { user: mgr.user },
        quoteId,
        { override_corporate_policy: true },
      );
      const bkId = Number(booking.id);
      const items = booking.items as Array<{ id: number }>;
      assert.equal(items.length, 2);

      // Cancelar todos os itens NAO deve promover reserva 'pendente' para 'confirmada'
      app.bookings.updateItemPnr({ user: op.user }, bkId, items[0]!.id, { status: 'cancelado' });
      const afterAllCancelled = app.bookings.updateItemPnr(
        { user: op.user },
        bkId,
        items[1]!.id,
        { status: 'cancelado' },
      );
      assert.equal(afterAllCancelled.status, 'pendente');

      // Reativar um item para 'confirmado' enquanto outro esta 'cancelado' DEVE promover para 'confirmada'
      const afterOneConfirm = app.bookings.updateItemPnr(
        { user: op.user },
        bkId,
        items[0]!.id,
        { pnr_code: 'HTL999', status: 'confirmado' },
      );
      assert.equal(afterOneConfirm.status, 'confirmada');
    } finally {
      app.close();
    }
  });

  it('suporta PUT/PATCH CRM travelers/docs, PATCH/DELETE rooming e endpoints financeiros enriquecidos', async () => {
    const app = createApp();
    seedIfEmpty(app, TEST_DEMO_PASSWORD);
    const handler = createHttpHandler(app, path.resolve(process.cwd(), 'public'));

    try {
      const consLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'consultor@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      const consToken = (consLogin.json.data as { token: string }).token;

      const finLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'financeiro@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      const finToken = (finLogin.json.data as { token: string }).token;

      // Lista travelers seeded e edita o primeiro via PUT /api/travelers/:id
      const trRes = await invokeRawHttp(handler, 'GET', '/api/travelers', consToken);
      assert.equal(trRes.status, 200);
      const travelers = trRes.json.data as Array<{ id: number; full_name: string }>;
      assert.ok(travelers.length >= 1);
      const trId = travelers[0]!.id;

      const trUpd = await invokeRawHttp(handler, 'PUT', `/api/travelers/${trId}`, consToken, {
        seat_preference: 'janela-executiva',
        category: TravelerCategories.ADT,
      });
      assert.equal(trUpd.status, 200);
      assert.equal((trUpd.json.data as { seat_preference: string }).seat_preference, 'janela-executiva');

      // Adiciona documento ao passageiro e alterna verificacao via PATCH /api/travelers/:id/documents/:docId/verify
      const docAdd = await invokeRawHttp(
        handler,
        'POST',
        `/api/travelers/${trId}/documents`,
        consToken,
        {
          doc_type: 'passaporte',
          doc_number: 'PP998877',
          issuing_country: 'BRA',
          issue_date: '2024-01-10',
          expiry_date: '2034-01-10',
          verified: true,
        },
      );
      assert.equal(docAdd.status, 201);
      const docId = (docAdd.json.data as { id: number }).id;
      const docVerify = await invokeRawHttp(
        handler,
        'PATCH',
        `/api/travelers/${trId}/documents/${docId}/verify`,
        consToken,
        { verified: false },
      );
      assert.equal(docVerify.status, 200);
      assert.equal((docVerify.json.data as { verified: number }).verified, 0);

      // Lista reservas seeded e testa PATCH / DELETE rooming
      const bkListRes = await invokeRawHttp(handler, 'GET', '/api/bookings', consToken);
      const bookings = bkListRes.json.data as Array<{ id: number; status: string }>;
      const activeBk = bookings.find((b) => b.status !== 'cancelada' && b.status !== 'concluida')!;

      // Cria passageiro extra para testar alocacao + troca de quarto + remocao
      const newTrRes = await invokeRawHttp(handler, 'POST', '/api/travelers', consToken, {
        full_name: 'Passageiro Teste Rooming',
        birth_date: '1992-05-10',
        category: TravelerCategories.ADT,
      });
      assert.equal(newTrRes.status, 201);
      const newTrId = (newTrRes.json.data as { id: number }).id;

      const assignRes = await invokeRawHttp(
        handler,
        'POST',
        `/api/bookings/${activeBk.id}/travelers`,
        consToken,
        { traveler_id: newTrId, room_label: 'Suite 301', room_type: RoomTypes.SINGLE },
      );
      assert.equal(assignRes.status, 201);

      const patchRoom = await invokeRawHttp(
        handler,
        'PATCH',
        `/api/bookings/${activeBk.id}/travelers/${newTrId}`,
        consToken,
        { room_label: 'Suite 302', room_type: RoomTypes.DUPLO, special_notes: 'Berço extra' },
      );
      assert.equal(patchRoom.status, 200);
      const patchedTravelers = (patchRoom.json.data as { travelers: Array<Record<string, unknown>> }).travelers;
      const updatedAlloc = patchedTravelers.find((x) => Number(x.traveler_id) === newTrId);
      assert.equal(updatedAlloc?.room_label, 'Suite 302');
      assert.equal(updatedAlloc?.room_type, 'duplo');

      const delRoom = await invokeRawHttp(
        handler,
        'DELETE',
        `/api/bookings/${activeBk.id}/travelers/${newTrId}`,
        consToken,
      );
      assert.equal(delRoom.status, 200);
      const afterDelTravelers = (delRoom.json.data as { travelers: Array<Record<string, unknown>> }).travelers;
      assert.equal(afterDelTravelers.some((x) => Number(x.traveler_id) === newTrId), false);

      // Financeiro enriquecido: receivables, payables e commissions trazem booking_code e nomes
      const recRes = await invokeRawHttp(handler, 'GET', '/api/receivables', finToken);
      assert.equal(recRes.status, 200);
      const receivables = recRes.json.data as Array<Record<string, unknown>>;
      assert.ok(receivables.length >= 1);
      assert.equal(typeof receivables[0]!.booking_code, 'string');
      assert.equal(typeof receivables[0]!.customer_name, 'string');
      assert.equal(typeof receivables[0]!.customer_wallet_credit_cents, 'number');

      const payRes = await invokeRawHttp(handler, 'GET', '/api/payables', finToken);
      assert.equal(payRes.status, 200);
      const payables = payRes.json.data as Array<Record<string, unknown>>;
      assert.ok(payables.length >= 1);
      assert.equal(typeof payables[0]!.booking_code, 'string');
      assert.equal(typeof payables[0]!.supplier_name, 'string');

      const commRes = await invokeRawHttp(handler, 'GET', '/api/commissions', finToken);
      assert.equal(commRes.status, 200);
      const comms = commRes.json.data as Array<Record<string, unknown>>;
      assert.ok(comms.length >= 1);
      assert.equal(typeof comms[0]!.booking_code, 'string');
      assert.equal(typeof comms[0]!.consultant_name, 'string');
    } finally {
      app.close();
    }
  });
});
