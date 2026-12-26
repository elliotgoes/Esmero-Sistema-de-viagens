import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createHttpServer } from '../src/http.ts';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';

const app = createTestApp();
const server = createHttpServer(app, path.resolve(process.cwd(), 'public'));
let base = '';
let adminToken = '';

function api(method: string, route: string, body?: unknown, token = adminToken): Promise<Response> {
  return fetch(base + route, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
}

async function jsonData<T>(method: string, route: string, body?: unknown, token = adminToken): Promise<T> {
  const res = await api(method, route, body, token);
  const payload = (await res.json()) as { ok: boolean; data: T };
  assert.ok(res.ok && payload.ok, `${method} ${route} -> ${res.status} ${JSON.stringify(payload)}`);
  return payload.data;
}

describe('Melhorias operacionais e financeiras integradas (Reservas avulsas, Rooming CSV, Seguros, Vitrine e Reembolso)', () => {
  before(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const login = await jsonData<{ token: string }>('POST', '/api/auth/login', {
      email: 'admin@agencia.local',
      password: TEST_DEMO_PASSWORD,
    }, '');
    adminToken = login.token;
  });

  after(async () => {
    await app.webhooks.flush();
    app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('cria reserva avulsa, exporta rooming CSV seguro, edita/cancela seguro e exige override_reason ao embarcar com bloqueios', async () => {
    const customer = await jsonData<{ id: number }>('POST', '/api/customers', {
      type: 'PF',
      name: 'Cliente Avulso Teste',
      document: '52998224725',
      email: 'avulso@example.test',
      phone: '11988887777',
    });
    const traveler = await jsonData<{ id: number }>('POST', '/api/travelers', {
      customer_id: customer.id,
      full_name: '=SUM(1,2) Viajante',
      birth_date: '1992-05-10',
      category: 'ADT',
    });

    const booking = await jsonData<{ id: number; code: string; status: string }>('POST', '/api/bookings', {
      customer_id: customer.id,
      title: 'Roteiro Internacional Avulso',
      destination: 'Lisboa',
      country: 'Portugal',
      is_international: true,
      departure_date: '2028-04-10',
      return_date: '2028-04-18',
      total_sell_cents: 850_000,
    });
    assert.equal(booking.status, 'pendente');

    await jsonData('POST', `/api/bookings/${booking.id}/travelers`, {
      traveler_id: traveler.id,
      room_label: 'Quarto 101',
      room_type: 'duplo',
      special_notes: '+CMD|teste',
    });

    const csvRes = await api('GET', `/api/bookings/${booking.id}/rooms.csv`);
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get('content-type') ?? '', /text\/csv/);
    const csvText = await csvRes.text();
    assert.match(csvText, /Quarto 101/);
    assert.match(csvText, /'=SUM\(1,2\) Viajante/);
    assert.match(csvText, /'\+CMD\|teste/);

    // Seguro: criar, atualizar e cancelar
    const insurance = await jsonData<{ id: number; policy_number: string }>('POST', `/api/bookings/${booking.id}/insurances`, {
      insurer_name: 'Assist Seguros',
      plan_name: 'Europa 60k',
      policy_number: 'POL-001',
      coverage_start: '2028-04-10',
      coverage_end: '2028-04-18',
      medical_coverage_usd: 60000,
    });
    const updatedIns = await jsonData<{ policy_number: string; medical_coverage_usd: number }>(
      'PATCH', `/api/bookings/${booking.id}/insurances/${insurance.id}`, {
        insurer_name: 'Assist Seguros',
        plan_name: 'Europa 100k',
        policy_number: 'POL-002',
        coverage_start: '2028-04-10',
        coverage_end: '2028-04-18',
        medical_coverage_usd: 100000,
      },
    );
    assert.equal(updatedIns.policy_number, 'POL-002');
    assert.equal(updatedIns.medical_coverage_usd, 100000);

    const canceledIns = await jsonData<{ status: string }>(
      'DELETE', `/api/bookings/${booking.id}/insurances/${insurance.id}`,
    );
    assert.equal(canceledIns.status, 'cancelada');

    // Embarque com bloqueio documental (sem passaporte em viagem internacional)
    await jsonData('PATCH', `/api/bookings/${booking.id}/status`, { status: 'confirmada' });
    await jsonData('PATCH', `/api/bookings/${booking.id}/status`, { status: 'emitida' });

    const blockedEmbark = await api('PATCH', `/api/bookings/${booking.id}/status`, { status: 'em_viagem' });
    assert.equal(blockedEmbark.status, 422);

    const overridden = await jsonData<{ status: string }>('PATCH', `/api/bookings/${booking.id}/status`, {
      status: 'em_viagem',
      override_reason: 'Documentação conferida presencialmente no balcão.',
    });
    assert.equal(overridden.status, 'em_viagem');
  });

  it('permite cadastro rápido de fornecedor na cotação, vitrine com crianças/parcelas e protege saldo de reembolso', async () => {
    const customer = await jsonData<{ id: number }>('POST', '/api/customers', {
      type: 'PF',
      name: 'Cliente Vitrine & Cotação',
      document: '39053344705',
      email: 'vitrine.teste@example.test',
      phone: '11977776666',
    });
    const quote = await jsonData<{ id: number }>('POST', '/api/quotes', {
      customer_id: customer.id,
      title: 'Cotação com Fornecedor Rápido',
      destination: 'Gramado',
      country: 'Brasil',
      is_international: false,
      departure_date: '2028-06-10',
      return_date: '2028-06-15',
      valid_until: '2028-05-01',
    });

    const quickSupplier = await jsonData<{ id: number; name: string }>('POST', `/api/quotes/${quote.id}/suppliers`, {
      name: 'Hotel Serra Gaúcha Express',
      category: 'hospedagem',
    });
    assert.equal(quickSupplier.name, 'Hotel Serra Gaúcha Express');

    // Pacote publicado com tarifa infantil -> pedido público com adultos, crianças e 3 parcelas
    const pkg = await jsonData<{ id: number }>('POST', '/api/packages', {
      title: 'Família em Gramado 2028',
      destination: 'Gramado',
      country: 'Brasil',
      is_international: false,
      departure_date: '2028-07-10',
      return_date: '2028-07-15',
      capacity_total: 10,
      price_adt_cents: 200_000,
      price_chd_cents: 100_000,
      cost_per_pax_cents: 90_000,
      published: true,
      installments_max: 6,
    });

    const confirmation = await jsonData<{
      order_code: string;
      seats_requested: number;
      children_count: number;
      installments_count: number;
      total_cents: number;
      expires_at: string;
    }>('POST', `/api/public/packages/${pkg.id}/order`, {
      buyer_name: 'Família Silva',
      buyer_email: 'familia.silva@example.test',
      buyer_phone: '11966665555',
      seats_requested: 3,
      children_count: 1,
      installments_count: 3,
      request_key: 'fam-gramado-2028-order-0001',
    }, '');
    assert.equal(confirmation.seats_requested, 3);
    assert.equal(confirmation.children_count, 1);
    assert.equal(confirmation.installments_count, 3);
    assert.equal(confirmation.total_cents, 500_000);
    assert.ok(confirmation.expires_at);

    const orders = await jsonData<Array<{ id: number; order_code: string }>>(
      'GET', `/api/package-orders?package_id=${pkg.id}`,
    );
    const savedOrder = orders.find((o) => o.order_code === confirmation.order_code)!;
    assert.ok(savedOrder);

    const converted = await jsonData<{ order_code: string; status: string; booking_id: number }>(
      'POST', `/api/package-orders/${savedOrder.id}/convert`, {},
    );
    assert.equal(converted.status, 'convertido');

    const receivables = await jsonData<Array<{ id: number; amount_cents: number }>>(
      'GET', `/api/receivables?booking_id=${converted.booking_id}`,
    );
    assert.equal(receivables.length, 3);
    const firstRec = receivables[0]!;
    await jsonData('POST', `/api/receivables/${firstRec.id}/pay`, {
      amount_cents: firstRec.amount_cents,
      method: 'pix',
    });

    // Reembolso acima do valor efetivamente pago deve ser bloqueado (400)
    const overRefund = await api('POST', `/api/bookings/${converted.booking_id}/refund-requests`, {
      amount_cents: firstRec.amount_cents + 50_000,
      reason: 'Tentativa acima do pago',
      refund_mode: 'reembolso',
    });
    assert.equal(overRefund.status, 400);
    const overBody = (await overRefund.json()) as { error: { message: string } };
    assert.match(overBody.error.message, /excede saldo reembolsável/i);

    const okRefund = await jsonData<{ id: number; amount_cents: number }>(
      'POST', `/api/bookings/${converted.booking_id}/refund-requests`, {
        amount_cents: firstRec.amount_cents,
        reason: 'Devolução integral da 1ª parcela',
        refund_mode: 'reembolso',
      },
    );
    assert.equal(okRefund.amount_cents, firstRec.amount_cents);

    // Segundo reembolso com saldo já comprometido também deve ser bloqueado
    const secondRefund = await api('POST', `/api/bookings/${converted.booking_id}/refund-requests`, {
      amount_cents: 100,
      reason: 'Duplicidade de reembolso',
      refund_mode: 'reembolso',
    });
    assert.equal(secondRefund.status, 400);
  });
});
