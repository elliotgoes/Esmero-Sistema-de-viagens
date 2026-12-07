import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { initializeSchema } from '../src/database.ts';
import { createHttpServer } from '../src/http.ts';
import { crc16 } from '../src/pix.ts';
import { addDaysIso, todayIso } from '../src/validators.ts';

const app = createTestApp();
const http = createHttpServer(app);
let base: string;
let admin: string;
let consultant: string;
let operator: string;
let published: number;
let unpublished: number;
let confirmedOrder: string;
let waitingOrder: string;
const sent: { eventType: string; payloadJson: string }[] = [];
const departure = addDaysIso(todayIso(), 45);
const markup = '<b data-preview-marker>Mar & Serra</b>';
const buyer = { buyer_name: 'Maria Teste', buyer_email: 'maria@example.test', buyer_phone: '(71) 98765-4321', seats_requested: 2 };

function request(method: string, path: string, body?: object, token: string | null = admin) {
  return fetch(base + path, {
    method, signal: AbortSignal.timeout(10_000),
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function ok<T>(method: string, path: string, body?: object, token: string | null = admin): Promise<T> {
  const response = await request(method, path, body, token);
  const json = await response.json() as { data: T };
  assert.ok(response.ok, method + ' ' + path + ' ' + JSON.stringify(json));
  return json.data;
}

before(async () => {
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  base = 'http://127.0.0.1:' + (http.address() as AddressInfo).port;
  const session = app.auth.login('admin@voyagecore.local', TEST_DEMO_PASSWORD);
  admin = session.token;
  for (const role of ['consultor', 'operacional'] as const) {
    const email = role + '@example.test';
    const password = 'EquipeTeste2027';
    app.auth.createUser({ user: session.user }, { email, password, name: role, role });
    const token = app.auth.login(email, password).token;
    if (role === 'consultor') consultant = token;
    else operator = token;
  }
  await ok('PUT', '/api/settings/agency', {
    trade_name: 'Agência de Teste', cadastur: 'CAD12345', pix_key: 'pix@example.test',
    pix_merchant_name: 'Agência de Teste', pix_city: 'Salvador', whatsapp: '71987650000',
  });
  const supplier = await ok<{ id: number }>('POST', '/api/suppliers', { name: 'Operador Teste', category: 'pacote' });
  const pkg = {
    title: markup, destination: 'Salvador', departure_date: departure, return_date: addDaysIso(departure, 3),
    capacity_total: 2, overbooking_buffer: 3, price_adt_cents: 100_000, cost_per_pax_cents: 65_000,
    summary: markup, highlights: [markup], inclusions: ['Traslado'], exclusions: ['Seguro'],
    installments_max: 6, discount_tiers: [{ min_pax: 2, discount_pct: 15 }], supplier_id: supplier.id,
  };
  published = (await ok<{ id: number }>('POST', '/api/packages', pkg)).id;
  unpublished = (await ok<{ id: number }>('POST', '/api/packages', { ...pkg, title: 'Reservado para a equipe', published: false })).id;
  app.webhooks.setTransport(async (delivery) => {
    sent.push(delivery);
    return { ok: true, status: 204 };
  });
  await ok('POST', '/api/webhooks', {
    name: 'Fila de pedidos', url: 'https://hooks.example.test/orders', events: ['package.order_created'],
  });
});

after(async () => {
  await app.webhooks.flush();
  await new Promise<void>((resolve) => http.close(() => resolve()));
  app.close();
});

test('a vitrine lista somente pacotes publicados e projeta vagas reais e a identidade pública', async () => {
  const { packages, agency } = await ok<{
    packages: { id: number; seats_available: number; installments_max: number }[];
    agency: { trade_name: string; cadastur: string };
  }>('GET', '/api/public/packages', undefined, null);
  assert.deepEqual(packages.map((pkg) => pkg.id), [published]);
  assert.equal(packages[0]!.seats_available, 2);
  assert.equal(packages[0]!.installments_max, 6);
  assert.equal(agency.trade_name, 'Agência de Teste');
  assert.equal(agency.cadastur, 'CAD12345');
  const details = await ok<{ summary: string; highlights: string[] }>('GET', `/api/public/packages/${published}`, undefined, null);
  assert.equal(details.summary, markup);
  assert.deepEqual(details.highlights, [markup]);
  assert.doesNotMatch(JSON.stringify({ packages, agency, details }), /overbooking|cost_per_pax|capacity_reserved|pix_key|supplier_id/);
  assert.equal((await request('GET', `/api/public/packages/${unpublished}`, undefined, null)).status, 404);
  assert.equal((await request('POST', `/api/public/packages/${unpublished}/order`, buyer, null)).status, 404);
});

test('checkout aplica o desconto, emite BR Code, protege vagas e repete o mesmo pedido com a mesma chave', async () => {
  const path = `/api/public/packages/${published}/order`;
  for (const input of [{ ...buyer, buyer_cpf: '111.111.111-11' }, { ...buyer, buyer_phone: 'x' }, { ...buyer, seats_requested: 0 }]) {
    assert.equal((await request('POST', path, input, null)).status, 400);
  }
  assert.equal((await request('POST', path, { ...buyer, expected_total_cents: 1 }, null)).status, 409);
  const fields = { ...buyer, buyer_cpf: '123.456.789-09', expected_total_cents: 170_000, request_key: 'pedido-de-teste-confirmado', notes: markup };
  const result = await ok<{
    order_code: string; status: string; unit_price_cents: number; total_cents: number; discount_pct: number;
    pix_payload: string; pix_qr_svg: string; whatsapp_url: string;
  }>('POST', path, fields, null);
  confirmedOrder = result.order_code;
  assert.match(confirmedOrder, /^PED-\d{4}-\d{4}$/);
  assert.equal(result.status, 'novo');
  assert.equal(result.unit_price_cents, 100_000);
  assert.equal(result.discount_pct, 15);
  assert.equal(result.total_cents, 170_000);
  assert.match(result.pix_payload, /br\.gov\.bcb\.pix.*1700\.00.*6304[A-F0-9]{4}$/);
  assert.equal(parseInt(result.pix_payload.slice(-4), 16), crc16(result.pix_payload.slice(0, -4)));
  assert.match(result.pix_qr_svg, /^<svg [^<>]+><path [^<>]+\/><path [^<>]+\/><\/svg>$/);
  assert.match(result.whatsapp_url, /^https:\/\/wa\.me\/5571987650000\?text=/);
  assert.ok(!JSON.stringify(result).includes(buyer.buyer_email));
  assert.deepEqual(await ok('POST', path, fields, null), result);
  assert.equal(app.db.prepare('SELECT capacity_reserved FROM package_templates WHERE id = ?').get(published)?.capacity_reserved, 0);
  const detail = await ok<{ seats_available: number }>('GET', `/api/public/packages/${published}`, undefined, null);
  assert.equal(detail.seats_available, 0);
  assert.throws(() => app.catalog.reservePackageSeats(published, 1), { statusCode: 409 });
  await app.webhooks.flush();
  assert.deepEqual(sent.map((event) => event.eventType), ['package.order_created']);
  assert.match(sent[0]!.payloadJson, new RegExp(confirmedOrder));
  assert.doesNotMatch(sent[0]!.payloadJson, /buyer_|maria@example/);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS total FROM operational_alerts WHERE alert_type = 'novo_pedido_pacote'").get()?.total, 1);
});

test('pedidos acima das vagas entram em fila pela posição real e cancelamentos removem a entrada', async () => {
  const path = `/api/public/packages/${published}/order`;
  const [first, second] = await Promise.all([
    ok<{ order_code: string; status: string; waitlist_position: number; pix_payload?: string }>('POST', path, { ...buyer, seats_requested: 1 }, null),
    ok<{ order_code: string; status: string; waitlist_position: number; pix_payload?: string }>('POST', path, { ...buyer, seats_requested: 1 }, null),
  ]);
  assert.deepEqual([first.waitlist_position, second.waitlist_position].sort(), [1, 2]);
  assert.equal(first.status, 'lista_espera');
  assert.equal(second.status, 'lista_espera');
  assert.equal(first.pix_payload, undefined);
  const head = first.waitlist_position === 1 ? first : second;
  waitingOrder = first.waitlist_position === 2 ? first.order_code : second.order_code;
  const row = app.db.prepare('SELECT id FROM package_orders WHERE order_code = ?').get(head.order_code);
  await ok('PATCH', `/api/package-orders/${row?.id}/status`, { status: 'cancelado' }, consultant);
  assert.equal(app.db.prepare('SELECT status FROM package_waitlist WHERE package_order_id = ?').get(Number(row?.id))?.status, 'cancelado');
});

test('a conversão cria cliente, reserva, item e recebível uma vez e respeita capacidade e perfis', async () => {
  const confirmed = app.db.prepare('SELECT id FROM package_orders WHERE order_code = ?').get(confirmedOrder);
  const waiting = app.db.prepare('SELECT id FROM package_orders WHERE order_code = ?').get(waitingOrder);
  const route = `/api/package-orders/${confirmed?.id}/convert`;
  assert.equal((await request('GET', '/api/package-orders', undefined, null)).status, 401);
  assert.equal((await request('GET', '/api/package-orders', undefined, operator)).status, 403);
  assert.equal((await request('POST', `/api/package-orders/${waiting?.id}/convert`, {}, consultant)).status, 409);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS total FROM customers').get()?.total, 0);
  const [converted, replay] = await Promise.all([
    ok<{ booking_id: number; status: string }>('POST', route, {}, consultant),
    ok<{ booking_id: number; status: string }>('POST', route, {}, consultant),
  ]);
  assert.deepEqual(converted, replay);
  assert.equal(converted.status, 'convertido');
  const booking = app.bookings.getBookingById(converted.booking_id);
  assert.equal(booking.total_sell_cents, 170_000);
  assert.equal((booking.items as { service_type: string }[])[0]!.service_type, 'pacote');
  assert.equal(app.crm.getCustomerById(Number(booking.customer_id)).document, '12345678909');
  const receivables = app.finance.listReceivables({ booking_id: converted.booking_id });
  assert.equal(receivables.length, 1);
  assert.equal(receivables[0]!.amount_cents, 170_000);
  assert.equal(receivables[0]!.status, 'pendente');
  assert.equal(app.db.prepare('SELECT capacity_reserved FROM package_templates WHERE id = ?').get(published)?.capacity_reserved, 2);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS total FROM audit_logs WHERE action = 'PACKAGE_ORDER_CONVERT'").get()?.total, 1);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS total FROM payables WHERE booking_id = ?').get(converted.booking_id)?.total, 1);
  assert.deepEqual(app.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('publicação, fila por pacote e conversão sem CPF mantêm os dados consistentes', async () => {
  await ok('PATCH', `/api/packages/${unpublished}`, {
    published: true, summary: 'Resumo atualizado', highlights: ['City tour'], installments_max: 3,
  });
  const path = `/api/public/packages/${unpublished}`;
  const visible = await ok<{ summary: string; installments_max: number }>('GET', path, undefined, null);
  assert.equal(visible.summary, 'Resumo atualizado');
  assert.equal(visible.installments_max, 3);
  await ok('POST', path + '/order', { ...buyer, buyer_email: 'outro@example.test' }, null);
  const orders = await ok<Array<{ id: number; order_code: string }>>('GET', `/api/package-orders?status=novo&package_id=${unpublished}`, undefined, consultant);
  assert.equal(orders.length, 1);
  await ok('PATCH', `/api/package-orders/${orders[0]!.id}/status`, { status: 'em_atendimento' }, consultant);
  const { booking_id } = await ok<{ booking_id: number }>('POST', `/api/package-orders/${orders[0]!.id}/convert`, {}, consultant);
  const booking = app.bookings.getBookingById(booking_id);
  const client = app.crm.getCustomerById(Number(booking.customer_id));
  assert.equal(client.document, 'vitrine:' + orders[0]!.order_code);
  await ok('POST', `/api/customers/${client.id}/lgpd-anonymize`, { confirm: true, reason: 'Teste sintético' });
  assert.equal(app.db.prepare('SELECT buyer_email FROM package_orders WHERE id = ?').get(orders[0]!.id)?.buyer_email, '');
});

test('migração da lista de espera legada é idempotente', () => {
  const migrated = createTestApp();
  try {
    migrated.db.exec(`DROP TABLE package_waitlist;
      CREATE TABLE package_waitlist (
        id INTEGER PRIMARY KEY AUTOINCREMENT, package_id INTEGER NOT NULL REFERENCES package_templates(id),
        customer_id INTEGER NOT NULL REFERENCES customers(id), seats_requested INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'aguardando', notes TEXT, created_at TEXT NOT NULL
      );`);
    const ctx = { user: migrated.auth.login('admin@voyagecore.local', TEST_DEMO_PASSWORD).user };
    const customer = migrated.crm.createCustomer(ctx, {
      type: 'PF', document: '12345678909', name: 'Titular legado', email: 'legado@example.test', phone: '71987654321',
    });
    const pack = migrated.catalog.createPackageTemplate(ctx, {
      title: 'Pacote legado', destination: 'Salvador', departure_date: departure, return_date: departure,
      price_adt_cents: 10_000, capacity_total: 1, cost_per_pax_cents: 5_000,
    });
    migrated.db.prepare('INSERT INTO package_waitlist VALUES (7, ?, ?, 2, ?, ?, ?)')
      .run(Number(pack.id), Number(customer.id), 'aguardando', 'Registro legado', todayIso());
    initializeSchema(migrated.db);
    initializeSchema(migrated.db);
    const preserved = migrated.db.prepare('SELECT * FROM package_waitlist WHERE id = 7').get();
    assert.equal(preserved?.notes, 'Registro legado');
    assert.equal(preserved?.package_order_id, null);
    assert.deepEqual(migrated.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { migrated.close(); }
});

test('textos comerciais são escapados pelo renderizador real da vitrine', async () => {
  const frontend = await import(new URL('../public/dist/views/storefront.js', import.meta.url).href) as {
    storefrontPackageCard: (pkg: object) => string;
  };
  const pkg = await ok<object>('GET', `/api/public/packages/${published}`, undefined, null);
  const html = frontend.storefrontPackageCard(pkg);
  assert.ok(html.includes('&lt;b data-preview-marker&gt;Mar &amp; Serra&lt;/b&gt;'));
  assert.ok(!html.includes(markup));
  assert.match(html, new RegExp('href="#/public/packages/' + published + '"'));
});

test('falha no vínculo do titular conserva o pedido e as vagas sem gravar reserva parcial', async () => {
  const pack = await ok<{ id: number }>('POST', '/api/packages', {
    title: 'Pacote para validar vínculo', destination: 'Salvador', departure_date: departure,
    return_date: departure, price_adt_cents: 10_000, capacity_total: 1, cost_per_pax_cents: 5_000,
  });
  const order = await ok<{ order_code: string }>('POST', `/api/public/packages/${pack.id}/order`, {
    ...buyer, buyer_phone: '(71) 91234-1122', buyer_email: 'contato-diferente@example.test',
    buyer_cpf: '12345678909', seats_requested: 1,
  }, null);
  const original = app.db.prepare('SELECT id FROM package_orders WHERE order_code = ?').get(order.order_code);
  const result = await request('POST', `/api/package-orders/${original?.id}/convert`, {}, consultant);
  assert.equal(result.status, 409);
  assert.equal(app.db.prepare('SELECT capacity_reserved FROM package_templates WHERE id = ?').get(pack.id)?.capacity_reserved, 0);
  assert.equal(app.db.prepare('SELECT booking_id FROM package_orders WHERE id = ?').get(Number(original?.id))?.booking_id, null);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS total FROM bookings WHERE package_id = ?').get(pack.id)?.total, 0);
});

test('OpenAPI replica as rotas e declara o contrato de checkout', async () => {
  const response = await request('GET', '/api/openapi.json', undefined, null);
  const spec = await response.json() as { paths: Record<string, Record<string, { requestBody?: object; security: unknown[] }>> };
  const code = fs.readFileSync(new URL('../src/http.ts', import.meta.url), 'utf8');
  const registered = [...code.matchAll(/\badd\(\s*'([A-Z]+)',\s*'(\/api\/[^']+)'/g)]
    .map((entry) => entry[1]!.toLowerCase() + ' ' + entry[2]!.replace(/:(\w+)/g, '{$1}')).sort();
  const documented = Object.entries(spec.paths).flatMap(([path, methods]) => Object.keys(methods).map((method) => method + ' ' + path)).sort();
  assert.deepEqual(documented, registered);
  const checkout = spec.paths['/api/public/packages/{id}/order']?.post;
  assert.ok(checkout?.requestBody);
  assert.deepEqual(checkout.security, []);
  assert.ok(spec.paths['/api/package-orders/{id}/convert']?.post?.security.length);
});
