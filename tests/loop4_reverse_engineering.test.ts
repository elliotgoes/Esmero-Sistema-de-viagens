import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { createApp } from '../src/app.ts';
import { TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { createHttpHandler } from '../src/http.ts';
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

  const raw = Buffer.concat(chunks);
  const decodedBuf =
    responseHeaders['Content-Encoding'] === 'gzip' ? zlib.gunzipSync(raw) : raw;
  const text = decodedBuf.toString('utf8');
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // non-json response (e.g. text/calendar)
  }
  return { status: statusCode, headers: responseHeaders, text, json };
}

describe('Reverse Engineering Loop R0-R6 (Criptografia, Pricing, Reembolsos, Fidelidade, Seguro, Track & iCal)', () => {
  it('criptografa documentos e fidelidade com AES-256-GCM, mascara por padrao e aplica RBAC no unmask', async () => {
    const app = createApp();
    seedIfEmpty(app, TEST_DEMO_PASSWORD);
    const handler = createHttpHandler(app, path.resolve(process.cwd(), 'public'));

    try {
      const admLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'admin@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      const admToken = (admLogin.json.data as { token: string }).token;

      const finLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'financeiro@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      const finToken = (finLogin.json.data as { token: string }).token;

      const travelerRes = await invokeRawHttp(handler, 'POST', '/api/travelers', admToken, {
        full_name: 'Ana Paula Segurança',
        birth_date: '1991-03-14',
        category: 'ADT',
      });
      assert.equal(travelerRes.status, 201);
      const travelerId = (travelerRes.json.data as { id: number }).id;

      const docRes = await invokeRawHttp(
        handler,
        'POST',
        `/api/travelers/${travelerId}/documents`,
        admToken,
        {
          doc_type: 'passaporte',
          doc_number: 'AB987654',
          issuing_country: 'BRA',
          expiry_date: addDaysIso(todayIso(), 400),
          verified: true,
        },
      );
      assert.equal(docRes.status, 201);
      const docData = docRes.json.data as { id: number; doc_number?: string; doc_number_masked: string };
      assert.equal(docData.doc_number, '***7654');
      assert.equal(docData.doc_number_masked, '***7654');
      assert.ok(!JSON.stringify(docData).includes('AB987654'));

      // Storage em repouso usa enc:v1:... (nunca plaintext)
      const rawDbDoc = app.db
        .prepare('SELECT doc_number FROM travel_documents WHERE id = ?')
        .get(docData.id) as { doc_number: string };
      assert.ok(rawDbDoc.doc_number.startsWith('enc:v1:'));
      assert.ok(!rawDbDoc.doc_number.includes('AB987654'));

      // Unmask autorizado para admin via :docId, proibido (403) para financeiro
      const finUnmask = await invokeRawHttp(
        handler,
        'GET',
        `/api/travelers/${travelerId}/documents/${docData.id}`,
        finToken,
      );
      assert.equal(finUnmask.status, 403);

      const admUnmask = await invokeRawHttp(
        handler,
        'GET',
        `/api/travelers/${travelerId}/documents/${docData.id}`,
        admToken,
      );
      assert.equal(admUnmask.status, 200);
      assert.equal((admUnmask.json.data as { doc_number: string }).doc_number, 'AB987654');

      // Programa de fidelidade/milhas criptografado + mascarado + delete
      const loyAdd = await invokeRawHttp(
        handler,
        'POST',
        `/api/travelers/${travelerId}/loyalty`,
        admToken,
        {
          program_name: 'LATAM Pass',
          member_number: '9988776655',
          tier_status: 'Black',
        },
      );
      assert.equal(loyAdd.status, 201);
      const loyId = (loyAdd.json.data as { id: number }).id;

      const rawDbLoy = app.db
        .prepare('SELECT member_number_enc FROM traveler_loyalty_programs WHERE id = ?')
        .get(loyId) as { member_number_enc: string };
      assert.ok(rawDbLoy.member_number_enc.startsWith('enc:v1:'));
      assert.ok(!rawDbLoy.member_number_enc.includes('9988776655'));

      const loyMasked = await invokeRawHttp(
        handler,
        'GET',
        `/api/travelers/${travelerId}/loyalty`,
        finToken,
      );
      assert.equal(loyMasked.status, 200);
      const maskedRow = (loyMasked.json.data as Array<{ member_number_masked: string; member_number?: string }>)[0];
      assert.equal(maskedRow?.member_number, undefined);
      assert.equal(maskedRow?.member_number_masked, '***6655');

      const loyFinUnmask = await invokeRawHttp(
        handler,
        'GET',
        `/api/travelers/${travelerId}/loyalty?unmask=true`,
        finToken,
      );
      assert.equal(loyFinUnmask.status, 403);

      const loyAdmUnmask = await invokeRawHttp(
        handler,
        'GET',
        `/api/travelers/${travelerId}/loyalty?unmask=true`,
        admToken,
      );
      assert.equal(
        (loyAdmUnmask.json.data as Array<{ member_number: string }>)[0]?.member_number,
        '9988776655',
      );

      const loyDel = await invokeRawHttp(
        handler,
        'DELETE',
        `/api/travelers/${travelerId}/loyalty/${loyId}`,
        admToken,
      );
      assert.equal(loyDel.status, 200);
    } finally {
      app.close();
    }
  });

  it('suporta overbooking_buffer, discount_tiers, promo_codes e gift_vouchers em parcelas', async () => {
    const app = createApp();
    seedIfEmpty(app, TEST_DEMO_PASSWORD);
    const handler = createHttpHandler(app, path.resolve(process.cwd(), 'public'));

    try {
      const admLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'admin@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      const admToken = (admLogin.json.data as { token: string }).token;

      const supRes = await invokeRawHttp(handler, 'POST', '/api/suppliers', admToken, {
        name: 'Operadora Grupo R2',
        category: ServiceTypes.PACOTE,
      });
      assert.equal(supRes.status, 201);
      const supId = (supRes.json.data as { id: number }).id;

      const dep = addDaysIso(todayIso(), 60);
      const ret = addDaysIso(todayIso(), 67);
      const pkgRes = await invokeRawHttp(handler, 'POST', '/api/packages', admToken, {
        supplier_id: supId,
        title: 'Bariloche Neve VIP',
        destination: 'Bariloche',
        country: 'Argentina',
        is_international: true,
        departure_date: dep,
        return_date: ret,
        capacity_total: 4,
        overbooking_buffer: 2,
        price_adt_cents: 500_000,
        cost_per_pax_cents: 350_000,
        inclusions: ['Aereo ida e volta', 'Transfer in/out'],
        exclusions: ['Passeios opcionais'],
        discount_tiers: [{ min_pax: 4, discount_pct: 10 }],
      });
      assert.equal(pkgRes.status, 201);
      const pkgId = (pkgRes.json.data as { id: number }).id;

      // Reservar vagas testando overbooking buffer (4 + 2 = 6 max)
      const r1 = app.catalog.reservePackageSeats(pkgId, 3);
      assert.equal(r1.status, 'aberto');
      const r2 = app.catalog.reservePackageSeats(pkgId, 2);
      assert.equal(r2.status, 'overbooking');
      const r3 = app.catalog.reservePackageSeats(pkgId, 1);
      assert.equal(r3.status, 'lotado');
      assert.throws(() => app.catalog.reservePackageSeats(pkgId, 1));
      const rel = app.catalog.releasePackageSeats(pkgId, 3);
      assert.equal(rel.status, 'aberto');
      app.catalog.releasePackageSeats(pkgId, 3); // zera vagas reservadas antes da cotacao de 4 pax

      // Patch pacote via HTTP
      const patched = await invokeRawHttp(handler, 'PATCH', `/api/packages/${pkgId}`, admToken, {
        inclusions: ['Aereo', 'Hotel Ski', 'Seguro Neve'],
      });
      assert.equal(patched.status, 200);
      assert.equal((patched.json.data as { inclusions: string[] }).inclusions.length, 3);

      // Promo code + Discount Tiers na Cotacao
      const custRes = await invokeRawHttp(handler, 'POST', '/api/customers', admToken, {
        type: 'PF',
        name: 'Carlos Promo R2',
        document: '98765432100',
        email: 'carlos.r2@test.local',
        phone: '11999990000',
      });
      assert.equal(custRes.status, 201);
      const customerId = (custRes.json.data as { id: number }).id;

      const qtRes = await invokeRawHttp(handler, 'POST', '/api/quotes', admToken, {
        customer_id: customerId,
        package_id: pkgId,
        title: 'Grupo 4 Amigos Bariloche',
        destination: 'Bariloche',
        departure_date: dep,
        return_date: ret,
        travelers_count: 4,
      });
      const quoteId = (qtRes.json.data as { id: number }).id;

      await invokeRawHttp(handler, 'POST', `/api/quotes/${quoteId}/items`, admToken, {
        supplier_id: supId,
        service_type: ServiceTypes.PACOTE,
        description: 'Pacote Base',
        quantity: 1,
        unit_cost_orig_cents: 800_000,
        markup_pct: 25, // venda bruta 1_000_000 -> 10% discount_tier = 100_000
      });

      const promoCreate = await invokeRawHttp(handler, 'POST', '/api/promo-codes', admToken, {
        code: 'NEVE500',
        description: 'R$ 500 OFF',
        discount_type: 'fixed',
        discount_value: 50_000,
        min_total_cents: 500_000,
        max_uses: 2,
      });
      assert.equal(promoCreate.status, 201);

      const applied = await invokeRawHttp(
        handler,
        'POST',
        `/api/quotes/${quoteId}/apply-promo`,
        admToken,
        { code: 'NEVE500' },
      );
      assert.equal(applied.status, 201);
      const qData = applied.json.data as {
        promo_code: string;
        discount_cents: number;
        total_sell_cents: number;
      };
      assert.equal(qData.promo_code, 'NEVE500');
      assert.equal(qData.discount_cents, 150_000); // 100k tier + 50k promo
      assert.equal(qData.total_sell_cents, 850_000);

      // Aprova, converte em reserva, cria parcela e resgata Gift Voucher
      await invokeRawHttp(handler, 'POST', `/api/quotes/${quoteId}/submit`, admToken, {});
      await invokeRawHttp(handler, 'POST', `/api/quotes/${quoteId}/approve`, admToken, {});
      const conv = await invokeRawHttp(handler, 'POST', `/api/quotes/${quoteId}/convert`, admToken, {});
      assert.equal(conv.status, 201);
      const bookingId = (conv.json.data as { id: number }).id;

      await invokeRawHttp(handler, 'POST', `/api/bookings/${bookingId}/receivables`, admToken, {
        num_installments: 1,
        method: 'pix',
      });
      const recs = (
        await invokeRawHttp(handler, 'GET', `/api/receivables?booking_id=${bookingId}`, admToken)
      ).json.data as Array<{ id: number }>;
      const recId = recs[0]!.id;

      const gvCreate = await invokeRawHttp(handler, 'POST', '/api/gift-vouchers', admToken, {
        code: 'GV-NEVE-VIP',
        customer_id: customerId,
        initial_amount_cents: 300_000,
      });
      assert.equal(gvCreate.status, 201);

      const redeem = await invokeRawHttp(
        handler,
        'POST',
        `/api/receivables/${recId}/redeem-voucher`,
        admToken,
        { voucher_code: 'GV-NEVE-VIP' },
      );
      assert.equal(redeem.status, 201);
      const redeemData = redeem.json.data as {
        redeemed_cents: number;
        voucher: { status: string; remaining_amount_cents: number };
        receivable: { paid_cents: number; status: string };
      };
      assert.equal(redeemData.redeemed_cents, 300_000);
      assert.equal(redeemData.voucher.status, 'esgotado');
      assert.equal(redeemData.voucher.remaining_amount_cents, 0);
      assert.equal(redeemData.receivable.paid_cents, 300_000);
      assert.equal(redeemData.receivable.status, 'parcial');
    } finally {
      app.close();
    }
  });

  it('executa fluxo de reembolsos + analytics, seguros, notas, rastreio publico rate-limited e .ics RFC 5545', async () => {
    const app = createApp();
    seedIfEmpty(app, TEST_DEMO_PASSWORD);
    const handler = createHttpHandler(app, path.resolve(process.cwd(), 'public'));

    try {
      const admLogin = await invokeRawHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'admin@voyagecore.local',
        password: TEST_DEMO_PASSWORD,
      });
      const admToken = (admLogin.json.data as { token: string }).token;

      const supRes = await invokeRawHttp(handler, 'POST', '/api/suppliers', admToken, {
        name: 'Cia Aerea Europa',
        category: ServiceTypes.AEREO,
      });
      assert.equal(supRes.status, 201);
      const supId = supRes.json.data as { id: number };

      const custRes = await invokeRawHttp(handler, 'POST', '/api/customers', admToken, {
        type: 'PF',
        name: 'Marina Viajante Track',
        document: '12345678909',
        email: 'marina.track@test.local',
        phone: '11988881234',
      });
      assert.equal(custRes.status, 201);
      const customerId = (custRes.json.data as { id: number }).id;

      const trRes = await invokeRawHttp(handler, 'POST', '/api/travelers', admToken, {
        customer_id: customerId,
        full_name: 'Marina Viajante Track',
        birth_date: '1988-09-20',
        category: 'ADT',
      });
      const travelerId = (trRes.json.data as { id: number }).id;

      const dep = addDaysIso(todayIso(), 45);
      const ret = addDaysIso(todayIso(), 52);

      const qt = await invokeRawHttp(handler, 'POST', '/api/quotes', admToken, {
        customer_id: customerId,
        title: 'Lisboa Cultural',
        destination: 'Lisboa',
        country: 'Portugal',
        is_international: true,
        departure_date: dep,
        return_date: ret,
        travelers_count: 1,
      });
      const quoteId = (qt.json.data as { id: number }).id;

      await invokeRawHttp(handler, 'POST', `/api/quotes/${quoteId}/items`, admToken, {
        supplier_id: supId.id,
        service_type: ServiceTypes.AEREO,
        description: 'Voo GRU -> LIS Direto',
        quantity: 1,
        unit_cost_orig_cents: 400_000,
        markup_pct: 20, // sell 480_000
      });
      const itineraryDescription = 'Transfer ao hotel em Chiado. Atenção à Praça São Luís 𠮷. '.repeat(4).trim();
      await invokeRawHttp(handler, 'POST', `/api/quotes/${quoteId}/itinerary`, admToken, {
        days: [
          {
            day_number: 1,
            day_date: dep,
            title: 'Chegada a Lisboa',
            description: itineraryDescription,
            location: 'Lisboa',
          },
        ],
      });
      await invokeRawHttp(handler, 'POST', `/api/quotes/${quoteId}/submit`, admToken, {});
      await invokeRawHttp(handler, 'POST', `/api/quotes/${quoteId}/approve`, admToken, {});
      const conv = await invokeRawHttp(handler, 'POST', `/api/quotes/${quoteId}/convert`, admToken, {});
      assert.equal(conv.status, 201);
      const booking = conv.json.data as { id: number; code: string };

      // Alocar passageiro, PNR, confirmar reserva, pagar parcela
      await invokeRawHttp(handler, 'POST', `/api/bookings/${booking.id}/travelers`, admToken, {
        traveler_id: travelerId,
        room_label: 'Apto 101',
        room_type: 'single',
      });
      const fullBk = (
        await invokeRawHttp(handler, 'GET', `/api/bookings/${booking.id}`, admToken)
      ).json.data as { items: Array<{ id: number }> };
      await invokeRawHttp(
        handler,
        'PATCH',
        `/api/bookings/${booking.id}/items/${fullBk.items[0]!.id}/pnr`,
        admToken,
        { pnr_code: 'LIS99Z', ticket_number: '04721999900', status: 'emitido' },
      );

      await invokeRawHttp(handler, 'POST', `/api/bookings/${booking.id}/receivables`, admToken, {
        num_installments: 1,
        method: 'pix',
      });
      const recs = (
        await invokeRawHttp(handler, 'GET', `/api/receivables?booking_id=${booking.id}`, admToken)
      ).json.data as Array<{ id: number }>;
      await invokeRawHttp(handler, 'POST', `/api/receivables/${recs[0]!.id}/pay`, admToken, {
        method: 'pix',
      });

      // Readiness internacional antes do seguro tem warning; depois de booking_insurances some
      const readyBefore = (
        await invokeRawHttp(handler, 'GET', `/api/bookings/${booking.id}/readiness`, admToken)
      ).json.data as { warnings: string[] };
      assert.ok(readyBefore.warnings.some((w) => w.includes('seguro')));

      const shortPolicy = await invokeRawHttp(
        handler,
        'POST',
        `/api/bookings/${booking.id}/insurances`,
        admToken,
        {
          insurer_name: 'Assist Card',
          plan_name: 'Cobertura parcial',
          policy_number: 'POL-PARCIAL',
          coverage_start: dep,
          coverage_end: addDaysIso(ret, -1),
        },
      );
      assert.equal(shortPolicy.status, 201);
      const readyWithShortPolicy = (
        await invokeRawHttp(handler, 'GET', `/api/bookings/${booking.id}/readiness`, admToken)
      ).json.data as { warnings: string[] };
      assert.ok(readyWithShortPolicy.warnings.some((w) => w.includes('seguro')));

      const insRes = await invokeRawHttp(
        handler,
        'POST',
        `/api/bookings/${booking.id}/insurances`,
        admToken,
        {
          insurer_name: 'Assist Card',
          plan_name: 'AC 150 Europa',
          policy_number: 'POL-2026-EUR-88',
          coverage_start: dep,
          coverage_end: ret,
          medical_coverage_usd: 150_000,
          emergency_phone: '+55 11 4000-1234',
        },
      );
      assert.equal(insRes.status, 201);

      const readyAfter = (
        await invokeRawHttp(handler, 'GET', `/api/bookings/${booking.id}/readiness`, admToken)
      ).json.data as { warnings: string[] };
      assert.ok(!readyAfter.warnings.some((w) => w.includes('seguro')));

      // Notas interna vs cliente
      await invokeRawHttp(handler, 'POST', `/api/bookings/${booking.id}/notes`, admToken, {
        visibility: 'interna',
        content: 'SEGREDO_INTERNO_NEGOCIACAO',
      });
      await invokeRawHttp(handler, 'POST', `/api/bookings/${booking.id}/notes`, admToken, {
        visibility: 'cliente',
        content: 'Chegar ao portao 3h antes do embarque.',
      });

      // Share link de voucher publico + feed .ics publico e autenticado
      const shareRes = await invokeRawHttp(
        handler,
        'POST',
        `/api/bookings/${booking.id}/share-link`,
        admToken,
        {},
      );
      const shareToken = (shareRes.json.data as { token: string }).token;

      // Rastreio publico valido via last4 do CPF -> 200, sem custos/margens/notas internas
      const trackOk = await invokeRawHttp(handler, 'POST', '/api/public/track-booking', undefined, {
        booking_code: booking.code,
        verification: '8909',
      });
      assert.equal(trackOk.status, 200);
      const tracked = trackOk.json.data as { checklist: Record<string, unknown> };
      assert.deepEqual(tracked.checklist, { ready: false, pending_count: 1, warning_count: 0 });
      assert.ok(trackOk.text.includes('LIS99Z'));
      assert.ok(trackOk.text.includes('POL-2026-EUR-88'));
      assert.ok(trackOk.text.includes('Chegar ao portao 3h antes'));
      assert.ok(!trackOk.text.includes('SEGREDO_INTERNO_NEGOCIACAO'));
      assert.ok(!trackOk.text.includes('total_cost_cents'));
      assert.ok(!trackOk.text.includes('estimated_margin'));

      // Rate limit no track-booking apos 10 tentativas invalidas
      for (let i = 0; i < 10; i++) {
        const fail = await invokeRawHttp(handler, 'POST', '/api/public/track-booking', undefined, {
          booking_code: booking.code,
          verification: '0000',
        });
        assert.equal(fail.status, 401);
      }
      const blocked = await invokeRawHttp(handler, 'POST', '/api/public/track-booking', undefined, {
        booking_code: booking.code,
        verification: '0000',
      });
      assert.equal(blocked.status, 429);

      // Feed iCalendar autenticado e publico (RFC 5545)
      const icsAuth = await invokeRawHttp(
        handler,
        'GET',
        `/api/bookings/${booking.id}/calendar.ics`,
        admToken,
      );
      assert.equal(icsAuth.status, 200);
      assert.equal(icsAuth.headers['Content-Type'], 'text/calendar; charset=utf-8');
      assert.ok(icsAuth.text.includes('BEGIN:VCALENDAR'));
      assert.ok(icsAuth.text.includes('VERSION:2.0'));
      assert.ok(icsAuth.text.includes('BEGIN:VEVENT'));
      assert.ok(icsAuth.text.includes('\r\n'));
      assert.ok(icsAuth.text.split('\r\n').every((line) => Buffer.byteLength(line) <= 75));
      const unfoldedIcs = icsAuth.text.replace(/\r\n /g, '');
      assert.ok(unfoldedIcs.includes('LIS99Z'));
      assert.ok(unfoldedIcs.includes('Chegada a Lisboa'));
      assert.ok(unfoldedIcs.includes(`DESCRIPTION:${itineraryDescription}\r\n`));

      const icsPub = await invokeRawHttp(
        handler,
        'GET',
        `/api/public/vouchers/${shareToken}/calendar.ics`,
      );
      assert.equal(icsPub.status, 200);
      assert.equal(icsPub.headers['Content-Type'], 'text/calendar; charset=utf-8');
      assert.ok(icsPub.text.includes('END:VCALENDAR'));

      // Fluxo completo de Reembolso + Analytics
      const rfReq = await invokeRawHttp(
        handler,
        'POST',
        `/api/bookings/${booking.id}/refund-requests`,
        admToken,
        {
          amount_cents: 120_000,
          refund_mode: 'credito',
          reason: 'Downgrade de tarifa',
        },
      );
      assert.equal(rfReq.status, 201);
      const rfId = (rfReq.json.data as { id: number }).id;

      const rfApprove = await invokeRawHttp(
        handler,
        'PATCH',
        `/api/refund-requests/${rfId}`,
        admToken,
        { status: 'aprovado', resolution_notes: 'OK gerencia' },
      );
      assert.equal(rfApprove.status, 200);

      const rfProcess = await invokeRawHttp(
        handler,
        'PATCH',
        `/api/refund-requests/${rfId}`,
        admToken,
        { status: 'processado' },
      );
      assert.equal(rfProcess.status, 200);

      const custUpdated = app.crm.getCustomerById(customerId);
      assert.equal(custUpdated.wallet_credit_cents, 120_000);

      const analytics = await invokeRawHttp(handler, 'GET', '/api/reports/refunds', admToken);
      assert.equal(analytics.status, 200);
      const analyticsData = analytics.json.data as {
        totals: { processed_count: number; total_wallet_credit_cents: number };
        top_reasons: Array<{ reason: string; count: number }>;
      };
      assert.equal(analyticsData.totals.processed_count, 1);
      assert.equal(analyticsData.totals.total_wallet_credit_cents, 120_000);
      assert.equal(analyticsData.top_reasons[0]?.reason, 'Downgrade de tarifa');
    } finally {
      app.close();
    }
  });
});
