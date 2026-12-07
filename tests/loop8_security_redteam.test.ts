import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { recordAudit } from '../src/audit.ts';
import { csvSafeCell } from '../src/csv.ts';
import { createHttpServer } from '../src/http.ts';
import { crc16, makePix } from '../src/pix.ts';
import { signAuthToken } from '../src/security.ts';
import { addDaysIso, todayIso } from '../src/validators.ts';

const app = createTestApp();
const server = createHttpServer(app);
const today = todayIso();
const departure = addDaysIso(today, 40);
const email = 'titular-sintetico@example.test';
const cpf = '12345678909';
const formula = '=1+1';
const lowerRoles: string[] = [];
let base = '', admin = '', manager = '';
let adminId: number, customerId: number, travelerId: number, bookingId: number, accountId: number;
let bookingCode: string, proposal: string, voucher: string;
let installments: { id: number }[];

function request(method: string, route: string, body?: object, token = admin): Promise<Response> {
  return fetch(base + route, {
    method, signal: AbortSignal.timeout(10_000),
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function data<T>(method: string, route: string, body?: object, token = admin): Promise<T> {
  const response = await request(method, route, body, token);
  const payload = await response.json() as { data: T };
  assert.ok(response.ok, method + ' ' + route + ' ' + JSON.stringify(payload));
  return payload.data;
}

before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const login = await data<{ token: string; user: { id: number } }>('POST', '/api/auth/login', {
    email: 'admin@voyagecore.local', password: TEST_DEMO_PASSWORD,
  });
  admin = login.token;
  adminId = login.user.id;
  for (const role of ['consultor', 'operacional', 'gerente']) {
    const email = role + '@example.test';
    const password = 'UmaSenhaSintetica2027';
    await data('POST', '/api/users', { email, password, name: role, role });
    const token = app.auth.login(email, password).token;
    if (role === 'gerente') manager = token;
    else lowerRoles.push(token);
  }
  const customer = await data<{ id: number }>('POST', '/api/customers', {
    type: 'PF', name: 'Titular Sintético', document: cpf, email, phone: '71900000000', notes: 'Nota pessoal de teste',
  });
  customerId = customer.id;
  const traveler = await data<{ id: number }>('POST', '/api/travelers', {
    customer_id: customerId, full_name: 'Viajante Sintético', birth_date: '1990-01-01', category: 'ADT', cpf, emergency_contact: email,
  });
  travelerId = traveler.id;
  await data('POST', `/api/travelers/${travelerId}/documents`, {
    doc_type: 'passaporte', doc_number: 'DOCUMENTO-CENARIO-7310', expiry_date: addDaysIso(today, 400),
  });
  await data('POST', `/api/travelers/${travelerId}/loyalty`, { program_name: 'Programa de teste', member_number: 'MEMBRO-7310' });
  await data('POST', `/api/customers/${customerId}/interactions`, { channel: 'nota', summary: 'Interação pessoal de teste' });
  const supplier = await data<{ id: number }>('POST', '/api/suppliers', { name: 'Hotel de teste', category: 'hospedagem' });
  const quote = await data<{ id: number }>('POST', '/api/quotes', {
    customer_id: customerId, title: formula, destination: 'Salvador', departure_date: departure,
    return_date: addDaysIso(departure, 2), travelers_count: 1,
  });
  const quoteRoute = '/api/quotes/' + quote.id;
  await data('POST', quoteRoute + '/items', {
    supplier_id: supplier.id, service_type: 'hospedagem', description: 'Diária', quantity: 1,
    unit_cost_orig_cents: 40_000, markup_pct: 50,
  });
  await data('POST', quoteRoute + '/submit');
  proposal = '/api/public/proposals/' + (await data<{ token: string }>('POST', quoteRoute + '/share-link')).token;
  await data('POST', proposal + '/respond', { action: 'aprovar', client_name: 'Titular Sintético' }, '');
  const booking = await data<{ id: number; code: string }>('POST', quoteRoute + '/convert');
  bookingId = booking.id;
  bookingCode = booking.code;
  const bookingRoute = '/api/bookings/' + bookingId;
  await data('POST', bookingRoute + '/travelers', { traveler_id: travelerId, special_notes: email });
  await data('PATCH', bookingRoute + '/status', { status: 'confirmada' });
  voucher = '/api/public/vouchers/' + (await data<{ token: string }>('POST', bookingRoute + '/share-link')).token;
  installments = await data('POST', bookingRoute + '/receivables', { method: 'pix', num_installments: 2, first_due_date: today });
  accountId = (await data<{ id: number }>('POST', '/api/finance/bank-accounts', { name: 'Banco de teste' })).id;
});

after(async () => {
  await app.webhooks.flush();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  app.close();
});

test('RBAC e proteção do último administrador', async () => {
  const denied = [
    ['GET', '/payables'], ['POST', '/payables/1/pay'], ['GET', '/finance/cashflow'],
    ['GET', '/finance/reconciliation'], ['POST', '/finance/reconciliation/1/match'], ['GET', '/finance/fiscal-summary'],
    ['GET', '/reports/export?type=payables'], ['GET', '/settings/agency'], ['PUT', '/settings/agency'],
    ['GET', '/admin/db/backups'], ['POST', '/admin/db/backup'], ['GET', '/admin/db/health'],
    ['GET', '/webhooks'], ['POST', '/webhooks'], ['GET', '/webhooks/1/deliveries'], ['POST', '/webhooks/1/test'],
    ['GET', '/users'], ['PATCH', `/users/${adminId}/role`], ['GET', '/audit-logs'],
    ['GET', `/bookings/${bookingId}/dre`], ['GET', `/customers/${customerId}/lgpd-export`],
    ['POST', `/customers/${customerId}/lgpd-anonymize`],
  ] as const;
  for (const token of lowerRoles) {
    for (const [method, route] of denied) {
      const response = await request(method, '/api' + route, undefined, token);
      assert.equal(response.status, 403, method + ' ' + route);
      await response.body?.cancel();
    }
    assert.ok(!Object.hasOwn(await data<object>('GET', `/api/bookings/${bookingId}`, undefined, token), 'payables'));
  }
  for (const body of [{ role: 'gerente' }, { active: false }]) {
    assert.equal((await request('PATCH', `/api/users/${adminId}/role`, body)).status, 409);
  }
});

test('higiene dos registros de auditoria, erro 500 e revogação de sessão', async () => {
  const sensitive = {
    password: 'sentinela', url: 'https://example.test/?auth=sentinela',
    source: { password_hash: 'sentinela', secret: 'sentinela', access_token: 'sentinela', kept: 7 },
  };
  recordAudit(app.db, { actorId: adminId, action: 'TEST_REDACTION', entityType: 'test', entityId: 1, after: sensitive });
  assert.equal(app.db.prepare("SELECT after_json FROM audit_logs WHERE action = 'TEST_REDACTION'").get()?.after_json, '{"source":{"kept":7}}');
  app.db.prepare(
    "INSERT INTO audit_logs (action, entity_type, entity_id, after_json, created_at) VALUES ('TEST_REDACTION', 'test', '2', ?, ?)",
  ).run(JSON.stringify(sensitive), today);
  const logs = await data<Array<{ after_json: string }>>('GET', '/api/audit-logs?action=TEST_REDACTION');
  assert.deepEqual(logs.map((log) => JSON.parse(log.after_json)), [{ source: { kept: 7 } }, { source: { kept: 7 } }]);
  const kpis = app.operations.getExecutiveKpis;
  app.operations.getExecutiveKpis = () => { throw new Error('detalhes internos de teste'); };
  try {
    const response = await request('GET', '/api/reports/kpis');
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { ok: false, error: { code: 'INTERNAL_ERROR', message: 'Erro interno inesperado' } });
  } finally { app.operations.getExecutiveKpis = kpis; }
  app.db.prepare('INSERT INTO revoked_tokens (jti, expires_at, revoked_at) VALUES (?, 1, ?)').run('sessao-expirada', today);
  const session = signAuthToken(app.auth.getUserById(adminId));
  assert.equal((await request('POST', '/api/auth/logout', {}, session)).status, 200);
  assert.equal((await request('GET', '/api/auth/me', undefined, session)).status, 401);
  assert.equal(app.db.prepare('SELECT 1 FROM revoked_tokens WHERE jti = ?').get('sessao-expirada'), undefined);
});

test('respostas públicas não contêm dados internos e falhas de rastreio são uniformes', async () => {
  const track = (booking_code: string, verification: string) =>
    request('POST', '/api/public/track-booking', { booking_code, verification }, '');
  for (const response of await Promise.all([
    request('GET', proposal, undefined, ''), request('GET', voucher, undefined, ''),
    request('GET', voucher + '/calendar.ics', undefined, ''), track(bookingCode, email),
  ])) {
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /net_cost_cents|total_cost_cents|cost_brl_cents|markup|margin|password_hash|secret|enc:v1:|titular-sintetico@example\.test/i);
  }
  const bad = await track(bookingCode, 'invalido');
  const unknown = await track('RESERVA-INEXISTENTE', 'invalido');
  assert.equal(bad.status, 401);
  assert.equal(unknown.status, bad.status);
  assert.deepEqual(await unknown.json(), await bad.json());
});

test('CSV neutraliza textos de fórmula e mantém a exportação fiscal', async () => {
  for (const value of [formula, '+teste', '-teste', '@teste', '\tteste', '\rteste', '  =1+1']) {
    assert.ok(csvSafeCell(value).replace(/^"/, '').startsWith("'"), value);
  }
  assert.equal(csvSafeCell(-20), '-20');
  assert.equal(csvSafeCell('texto,"entre aspas"'), '"texto,""entre aspas"""');
  const response = await request('GET', '/api/reports/export?type=bookings&format=csv');
  assert.equal(response.status, 200);
  assert.ok((await response.text()).includes("'" + formula));
  const fiscal = await request('GET', '/api/finance/fiscal-summary?format=csv&month=' + today.slice(0, 7));
  assert.equal(fiscal.status, 200);
  assert.match(fiscal.headers.get('content-type') ?? '', /^text\/csv/);
  assert.match(await fiscal.text(), /caixa;0,00;0,00;0,00/);
});

test('extratos inválidos retornam 400 e Pix valida limites, acentos e CRC', async () => {
  const cases = [
    ['ofx', ''], ['ofx', '<OFX><BANKTRANLIST></BANKTRANLIST></OFX>'],
    ['ofx', '<OFX><BANKTRANLIST><STMTTRN><DTPOSTED>20261120<TRNAMT>1.10</BANKTRANLIST></OFX>'],
    ['ofx', '<OFX><BANKTRANLIST><STMTTRN><DTPOSTED>20260231<TRNAMT>1.10</STMTTRN></BANKTRANLIST></OFX>'],
    ['csv', 'data;descrição;valor\n2026-11-20;"texto sem fechar;1,00'],
    ['csv', 'data;descrição;valor\n2026-11-20;Teste;NaN'],
    ['csv', 'data;descrição;valor\n2026-11-20;Teste;Infinity'],
    ['csv', 'data;descrição;valor\n' + '2026-11-20;Teste;1,00\n'.repeat(5_001)],
  ];
  for (const [format, content] of cases) {
    const response = await request('POST', '/api/finance/bank-statements/import', { bank_account_id: accountId, content, format });
    assert.equal(response.status, 400);
    await response.body?.cancel();
  }
  assert.equal(app.db.prepare('SELECT COUNT(*) AS count FROM bank_transactions').get()?.count, 0);
  const settings = { pix_key: 'pix@example.test', pix_merchant_name: 'Esmerô 😃 São José', pix_city: 'São Luís ツ' };
  assert.equal((await request('GET', `/api/receivables/${installments[0]!.id}/pix`)).status, 400);
  assert.equal((await request('PUT', '/api/settings/agency', { ...settings, pix_key: 'chave inválida' })).status, 400);
  const { payload, qr_svg } = makePix(settings, 999_999_999, 'ESMERO7310');
  assert.match(payload, /5916ESMERO {2}SAO JOSE6008SAO LUIS/);
  assert.equal(crc16('123456789'), 0x29b1);
  assert.equal(parseInt(payload.slice(-4), 16), crc16(payload.slice(0, -4)));
  assert.doesNotMatch(qr_svg, /<script|\son\w+=/i);
  for (const value of [0, -1, Infinity, NaN, 1_000_000_000]) {
    assert.throws(() => makePix(settings, value, 'ESMERO7310'), { statusCode: 400 });
  }
});

test('webhook recusa endereços não públicos e credenciais antes da entrega', async () => {
  for (const url of ['http://127.0.0.1', 'http://169.254.169.254', 'http://10.0.0.1', 'http://172.16.0.1',
    'http://192.168.0.1', 'http://[::1]:3333', 'http://[fc00::1]', 'http://[fe80::1]', 'http://localhost',
    'https://example.local', 'https://user:example@example.test']) {
    const response = await request('POST', '/api/webhooks', { name: 'Destino de validação', url, events: ['webhook.test'] });
    assert.equal(response.status, 400);
    await response.body?.cancel();
  }
  assert.equal(app.db.prepare('SELECT COUNT(*) AS count FROM webhooks').get()?.count, 0);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS count FROM webhook_deliveries').get()?.count, 0);
});

test('disputas pelo mesmo saldo preservam voucher, carteira e capacidade', async () => {
  const gift = await data<{ id: number; code: string }>('POST', '/api/gift-vouchers', { customer_id: customerId, initial_amount_cents: 5_000 });
  const redeemed = await Promise.all(installments.map(({ id }) =>
    request('POST', `/api/receivables/${id}/redeem-voucher`, { voucher_code: gift.code, amount_cents: 5_000 })));
  assert.deepEqual(redeemed.map((res) => res.status).sort(), [201, 409]);
  assert.equal(app.db.prepare('SELECT remaining_amount_cents FROM gift_vouchers WHERE id = ?').get(gift.id)?.remaining_amount_cents, 0);
  app.db.prepare('UPDATE customers SET wallet_credit_cents = 5000 WHERE id = ?').run(customerId);
  const wallets = await Promise.all(installments.map(({ id }) =>
    request('POST', `/api/receivables/${id}/pay`, { method: 'credito_carteira', amount_cents: 5_000 })));
  assert.deepEqual(wallets.map((res) => res.ok).sort(), [false, true]);
  assert.equal(app.db.prepare('SELECT wallet_credit_cents FROM customers WHERE id = ?').get(customerId)?.wallet_credit_cents, 0);
  assert.equal(app.db.prepare('SELECT SUM(paid_cents) AS total FROM receivables WHERE booking_id = ?').get(bookingId)?.total, 10_000);
  const pkg = await data<{ id: number }>('POST', '/api/packages', {
    title: 'Uma vaga', destination: 'Salvador', departure_date: departure, return_date: addDaysIso(departure, 2),
    capacity_total: 1, price_adt_cents: 60_000, cost_per_pax_cents: 40_000,
  });
  app.catalog.reservePackageSeats(pkg.id, 1);
  assert.throws(() => app.catalog.reservePackageSeats(pkg.id, 1), { statusCode: 409 });
  assert.equal(app.catalog.getPackageById(pkg.id).capacity_reserved, 1);
});

test('LGPD exporta dados mascarados e anonimiza preservando o DRE e as chaves estrangeiras', async () => {
  const route = `/api/customers/${customerId}/lgpd-`;
  const exported = await request('GET', route + 'export', undefined, manager);
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-disposition') ?? '', /attachment/);
  const text = await exported.text();
  for (const expected of [email, '***7310', 'Interação pessoal de teste', bookingCode]) assert.ok(text.includes(expected), expected);
  assert.doesNotMatch(text, /DOCUMENTO-CENARIO|MEMBRO-7310|enc:v1:|token|password_hash/);
  const authorization = { confirm: true, reason: 'Solicitação sintética' };
  assert.equal((await request('POST', route + 'anonymize', authorization, manager)).status, 403);
  assert.equal((await request('POST', route + 'anonymize', { confirm: 'true', reason: 'Motivo' })).status, 400);
  assert.equal((await request('POST', route + 'anonymize', { confirm: true, reason: ' abc ' })).status, 400);
  const dreRoute = `/api/bookings/${bookingId}/dre`;
  const dre = await data('GET', dreRoute);
  assert.equal((await request('POST', route + 'anonymize', authorization)).status, 200);
  assert.equal((await request('POST', route + 'anonymize', authorization)).status, 409);
  assert.equal((await request('POST', `/api/bookings/${bookingId}/share-link`)).status, 409);
  const customer = app.crm.getCustomerById(customerId);
  assert.equal(customer.name, `Titular Anonimizado #${customerId}`);
  assert.equal(customer.document, `anonimizado:${customerId}`);
  assert.equal(customer.email, '');
  assert.equal(customer.phone, '');
  assert.equal(customer.notes, null);
  assert.equal(app.crm.getTravelerById(travelerId).cpf, null);
  assert.equal(app.crm.listTravelDocuments(travelerId).length, 0);
  assert.equal(app.crm.listTravelerLoyalty(travelerId).length, 0);
  assert.equal(app.crm.listInteractions(customerId).length, 0);
  assert.equal((await request('GET', proposal, undefined, '')).status, 410);
  assert.equal((await request('GET', voucher, undefined, '')).status, 410);
  assert.deepEqual(await data('GET', dreRoute), dre);
  assert.deepEqual(app.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('paridade OpenAPI e autenticação em toda rota privada', async () => {
  const api = await request('GET', '/api/openapi.json', undefined, '');
  assert.equal(api.status, 200);
  const spec = await api.json() as { paths: Record<string, Record<string, { security: unknown[] }>> };
  const routeFile = fs.readFileSync(new URL('../src/http.ts', import.meta.url), 'utf8');
  const routes = [...routeFile.matchAll(/\badd\(\s*'([A-Z]+)',\s*'(\/api\/[^']+)'/g)]
    .map((m) => m[1]!.toLowerCase() + ' ' + m[2]!.replace(/:(\w+)/g, '{$1}')).sort();
  const operations = Object.entries(spec.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, doc]) => ({ path, method, doc })));
  assert.deepEqual(operations.map(({ path, method }) => method + ' ' + path).sort(), routes);
  assert.ok(spec.paths['/api/customers/{id}/lgpd-export']?.get);
  assert.ok(spec.paths['/api/customers/{id}/lgpd-anonymize']?.post);
  const publicPaths = new Set(['/api/health', '/api/openapi.json', '/api/auth/login', '/api/auth/config', '/api/auth/setup']);
  for (const { path, method, doc } of operations) {
    if (publicPaths.has(path) || path.startsWith('/api/public/')) assert.deepEqual(doc.security, []);
    else {
      assert.ok(doc.security.length, path);
      const response = await request(method.toUpperCase(), path.replace(/\{\w+\}/g, '1'), undefined, '');
      assert.equal(response.status, 401, method + ' ' + path);
      await response.body?.cancel();
    }
  }
});

test('o limite público é compartilhado entre endpoints do portal', async () => {
  for (let i = 0; i < 125; i++) {
    const response = await request('GET', '/api/public/agency', undefined, '');
    await response.body?.cancel();
    if (response.status === 429) break;
    assert.equal(response.status, 200);
  }
  for (const endpoint of [proposal, voucher, voucher + '/calendar.ics']) {
    const response = await request('GET', endpoint, undefined, '');
    assert.equal(response.status, 429, endpoint);
    assert.ok(Number(response.headers.get('retry-after')) > 0);
    await response.body?.cancel();
  }
});
