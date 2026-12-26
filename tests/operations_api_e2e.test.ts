import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { createHttpHandler } from '../src/http.ts';
import {
  BookingItemStatuses,
  BookingStatuses,
  CustomerTypes,
  IncidentStatuses,
  PaymentMethods,
  ServiceTypes,
  TravelerCategories,
} from '../src/types.ts';

async function invokeHttp(
  handler: ReturnType<typeof createHttpHandler>,
  method: string,
  url: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: Record<string, unknown>; text: string }> {
  const payload = body !== undefined ? JSON.stringify(body) : '';
  const reqStream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';

  const req = Object.assign(reqStream, {
    method,
    url,
    headers,
  }) as unknown as IncomingMessage;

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
    // CSV ou texto
  }
  return { status: statusCode, headers: responseHeaders, json, text };
}

describe('Operações, Alertas, Ocorrências, NPS, Lista de Espera e API REST E2E (F30–F36)', () => {
  it('gera alertas automatizados, registra ocorrências, calcula NPS e promove waitlist de pacote', () => {
    const app = createTestApp(':memory:');
    try {
      const admin = app.auth.login('admin@agencia.local', TEST_DEMO_PASSWORD);
      const ctx = { user: admin.user };

      const c1 = app.crm.createCustomer(ctx, {
        type: CustomerTypes.PF,
        name: 'Cliente Grupo 1',
        document: '52998224725',
        email: 'g1@exemplo.com',
        phone: '71990001111',
      });
      const c2 = app.crm.createCustomer(ctx, {
        type: CustomerTypes.PF,
        name: 'Cliente Espera 2',
        document: '11144477735',
        email: 'g2@exemplo.com',
        phone: '71990002222',
      });

      const sup = app.catalog.createSupplier(ctx, {
        name: 'Cruzeiros Sul',
        category: ServiceTypes.CRUZEIRO,
      });
      const pkg = app.catalog.createPackageTemplate(ctx, {
        supplier_id: Number(sup.id),
        title: 'Cruzeiro Nordeste',
        destination: 'Maceió',
        country: 'Argentina',
        is_international: true,
        departure_date: '2027-02-10',
        return_date: '2027-02-15',
        capacity_total: 2,
        price_adt_cents: 300_000,
        cost_per_pax_cents: 220_000,
      });

      const q1 = app.quotes.createQuote(ctx, {
        customer_id: Number(c1.id),
        package_id: Number(pkg.id),
        title: 'Cruzeiro 2 pax',
        destination: 'Maceió',
        country: 'Argentina',
        is_international: true,
        departure_date: '2027-02-10',
        return_date: '2027-02-15',
        travelers_count: 2,
        valid_until: '2027-02-10',
      });
      app.quotes.addQuoteItem(ctx, Number(q1.id), {
        supplier_id: Number(sup.id),
        service_type: ServiceTypes.CRUZEIRO,
        description: 'Cabine dupla',
        quantity: 2,
        unit_cost_orig_cents: 220_000,
        markup_pct: 20,
      });
      app.quotes.submitQuote(ctx, Number(q1.id));
      app.quotes.approveQuoteByClient(ctx, Number(q1.id));
      const booking = app.quotes.convertToBooking(ctx, Number(q1.id), { as_of_date: '2027-01-10' });

      const t1 = app.crm.createTraveler(ctx, {
        customer_id: Number(c1.id),
        full_name: 'Viajante Sem Passaporte',
        birth_date: '1991-01-01',
        category: TravelerCategories.ADT,
      });
      app.bookings.assignTraveler(ctx, Number(booking.id), { traveler_id: Number(t1.id) });

      // Pacote lotado -> c2 entra na waitlist
      const waitEntry = app.operations.addToPackageWaitlist(ctx, Number(pkg.id), {
        customer_id: Number(c2.id),
        seats_requested: 2,
      });
      assert.equal(waitEntry.status, 'aguardando');

      // Scan em 2027-02-09 (1 dia antes do embarque): dispara CHECKIN_JANELA, PNR_PENDENTE, PASSAPORTE_VENCENDO
      const scan = app.operations.scanOperationalAlerts(ctx, '2027-02-09');
      assert.ok(Number(scan.new_alerts_created) >= 3);

      // Deduplicação: novo scan não cria duplicatas
      const scan2 = app.operations.scanOperationalAlerts(ctx, '2027-02-09');
      assert.equal(scan2.new_alerts_created, 0);

      const firstAlert = (scan.open_alerts as Record<string, unknown>[])[0];
      const resolved = app.operations.resolveAlert(ctx, Number(firstAlert?.id));
      assert.equal(resolved.status, 'resolvido');

      // Ocorrência e resolução
      const inc = app.operations.createIncident(ctx, Number(booking.id), {
        category: 'Alteração de embarque',
        severity: 'alta',
        description: 'Porto mudou horário de check-in',
      });
      const incResolved = app.operations.updateIncident(ctx, Number(inc.id), {
        status: IncidentStatuses.RESOLVIDA,
        resolution_notes: 'Passageiro avisado e transfer reajustado',
        compensation_cents: 15_000,
      });
      assert.equal(incResolved.status, IncidentStatuses.RESOLVIDA);

      // Avança reserva até concluida para testar NPS
      const items = booking.items as Record<string, unknown>[];
      app.bookings.updateItemPnr(ctx, Number(booking.id), Number(items[0]?.id), {
        pnr_code: 'CRZ100',
        status: BookingItemStatuses.EMITIDO,
      });
      app.bookings.updateBookingStatus(ctx, Number(booking.id), BookingStatuses.EMITIDA);
      app.bookings.updateBookingStatus(
        ctx,
        Number(booking.id),
        BookingStatuses.EM_VIAGEM,
        'Conferência documental registrada pelo gerente do grupo.',
      );
      app.bookings.updateBookingStatus(ctx, Number(booking.id), BookingStatuses.CONCLUIDA);

      app.operations.submitNps(ctx, Number(booking.id), {
        score: 10,
        comment: 'Excelente atendimento!',
      });
      const nps = app.operations.getNpsReport();
      assert.equal(nps.nps_score, 100);

      // Liberação de vagas promove waitlist FIFO
      app.catalog.releasePackageSeats(Number(pkg.id), 2);
      const promoted = app.operations.promoteNextWaitlist(ctx, Number(pkg.id));
      assert.equal((promoted.promoted_entry as Record<string, unknown>).status, 'promovido');
      assert.equal((promoted.package as Record<string, unknown>).capacity_reserved, 2);
    } finally {
      app.close();
    }
  });

  it('executa fluxo completo pela API REST HTTP + Exportação CSV + KPIs', async () => {
    const app = createTestApp(':memory:');
    const handler = createHttpHandler(app);

    try {
      const health = await invokeHttp(handler, 'GET', '/api/health');
      assert.equal(health.status, 200);

      const unauth = await invokeHttp(handler, 'GET', '/api/customers');
      assert.equal(unauth.status, 401);

      const login = await invokeHttp(handler, 'POST', '/api/auth/login', undefined, {
        email: 'admin@agencia.local',
        password: TEST_DEMO_PASSWORD,
      });
      assert.equal(login.status, 200);
      const token = String((login.json.data as Record<string, unknown>).token);

      const cust = await invokeHttp(handler, 'POST', '/api/customers', token, {
        type: 'PF',
        name: 'Fernanda HTTP',
        document: '52998224725',
        email: 'fernanda@http.com',
        phone: '71988887777',
      });
      assert.equal(cust.status, 201);
      const customerId = Number((cust.json.data as Record<string, unknown>).id);

      const sup = await invokeHttp(handler, 'POST', '/api/suppliers', token, {
        name: 'Azul Linhas Aéreas',
        category: 'aereo',
      });
      assert.equal(sup.status, 201);
      const supplierId = Number((sup.json.data as Record<string, unknown>).id);

      const fx = await invokeHttp(handler, 'POST', '/api/fx-rates', token, {
        currency_code: 'USD',
        rate_to_brl: 5.0,
        spread_pct: 2,
        iof_pct: 3.5,
      });
      assert.equal(fx.status, 201);

      const fxConv = await invokeHttp(handler, 'POST', '/api/fx-rates/convert', token, {
        currency_code: 'USD',
        amount_orig_cents: 10_000,
      });
      assert.equal(fxConv.status, 201);
      assert.equal((fxConv.json.data as Record<string, unknown>).base_brl_cents, 51_000);

      const quote = await invokeHttp(handler, 'POST', '/api/quotes', token, {
        customer_id: customerId,
        title: 'Rio Fim de Semana',
        destination: 'Rio de Janeiro',
        departure_date: '2027-05-01',
        return_date: '2027-05-04',
        valid_until: '2027-04-01',
      });
      assert.equal(quote.status, 201);
      const quoteId = Number((quote.json.data as Record<string, unknown>).id);

      await invokeHttp(handler, 'POST', `/api/quotes/${quoteId}/items`, token, {
        supplier_id: supplierId,
        service_type: 'aereo',
        description: 'SSA-SDU',
        unit_cost_orig_cents: 90_000,
        markup_pct: 20,
      });
      await invokeHttp(handler, 'POST', `/api/quotes/${quoteId}/submit`, token, {});
      await invokeHttp(handler, 'POST', `/api/quotes/${quoteId}/approve`, token, {});
      const conv = await invokeHttp(handler, 'POST', `/api/quotes/${quoteId}/convert`, token, {
        as_of_date: '2026-12-05',
      });
      assert.equal(conv.status, 201);
      const bookingData = conv.json.data as Record<string, unknown>;
      const bookingId = Number(bookingData.id);
      const itemId = Number(((bookingData.items as Record<string, unknown>[])[0])?.id);

      const pnrRes = await invokeHttp(
        handler,
        'PATCH',
        `/api/bookings/${bookingId}/items/${itemId}/pnr`,
        token,
        { pnr_code: 'AZL123', status: 'emitido' },
      );
      assert.equal(pnrRes.status, 200);

      const recPlan = await invokeHttp(handler, 'POST', `/api/bookings/${bookingId}/receivables`, token, {
        num_installments: 1,
        method: PaymentMethods.PIX,
        first_due_date: '2026-12-10',
      });
      assert.equal(recPlan.status, 201);
      const recId = Number(((recPlan.json.data as Record<string, unknown>[])[0])?.id);

      const paid = await invokeHttp(handler, 'POST', `/api/receivables/${recId}/pay`, token, {});
      assert.equal(paid.status, 201);

      const dre = await invokeHttp(handler, 'GET', `/api/bookings/${bookingId}/dre`, token);
      assert.equal(dre.status, 200);
      assert.equal((dre.json.data as Record<string, unknown>).net_profit_cents, 18_000);

      const kpis = await invokeHttp(handler, 'GET', '/api/reports/kpis', token);
      assert.equal(kpis.status, 200);
      assert.equal(
        ((kpis.json.data as Record<string, unknown>).bookings as Record<string, number>)
          .gross_revenue_cents,
        108_000,
      );

      const overview = await invokeHttp(handler, 'GET', `/api/customers/${customerId}/overview`, token);
      assert.equal(overview.status, 200);
      assert.equal(
        ((overview.json.data as Record<string, unknown>).kpis as Record<string, number>).ltv_cents,
        108_000,
      );

      const csvRes = await invokeHttp(
        handler,
        'GET',
        '/api/reports/export?type=bookings&format=csv',
        token,
      );
      assert.equal(csvRes.status, 200);
      assert.ok(String(csvRes.headers['Content-Type']).includes('text/csv'));
      assert.ok(csvRes.text.includes('Rio de Janeiro'));
      assert.ok(csvRes.text.includes('RES-'));
    } finally {
      app.close();
    }
  });
});
