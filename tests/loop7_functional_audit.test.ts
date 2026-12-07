import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { createHttpServer } from '../src/http.ts';
import { crc16 } from '../src/pix.ts';
import { addDaysIso, todayIso } from '../src/validators.ts';
import { signWebhookPayload } from '../src/modules/webhooks.service.ts';

const app = createTestApp();
const http = createHttpServer(app, path.resolve('public'));
let base = '';
let token = '';

async function call<T>(method: string, route: string, body?: object, authenticated = true) {
  const response = await fetch(base + route, {
    method,
    headers: {
      ...(authenticated && token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const json = await response.json() as { data: T; error?: { message: string } };
  return { status: response.status, data: json.data, error: json.error };
}

async function ok<T>(method: string, route: string, body?: object, authenticated = true): Promise<T> {
  const response = await call<T>(method, route, body, authenticated);
  assert.ok(response.status >= 200 && response.status < 300, method + ' ' + route + ' ' + JSON.stringify(response.error));
  return response.data;
}

before(async () => {
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  base = 'http://127.0.0.1:' + (http.address() as AddressInfo).port;
  token = (await ok<{ token: string }>('POST', '/api/auth/login', {
    email: 'admin@voyagecore.local', password: TEST_DEMO_PASSWORD,
  }, false)).token;
});

after(async () => {
  await app.webhooks.flush();
  await new Promise<void>((resolve) => http.close(() => resolve()));
  app.close();
});

test('CRM, proposta pública, reserva, Pix real, extrato, resumo fiscal, prévia e DRE fecham em centavos', async () => {
  const today = todayIso();
  const departure = addDaysIso(today, 45);
  const customer = await ok<{ id: number }>('POST', '/api/customers', {
    type: 'PF', name: 'Lia Viajante', document: '12345678909', email: 'lia@example.test', phone: '71900000000',
  });
  const supplier = await ok<{ id: number }>('POST', '/api/suppliers', { name: 'Hotel Esmero', category: 'hospedagem' });
  const quote = await ok<{ id: number }>('POST', '/api/quotes', {
    customer_id: customer.id, title: 'Fim de semana', destination: 'Salvador', country: 'Brasil',
    departure_date: departure, return_date: addDaysIso(departure, 2), travelers_count: 1,
  });
  await ok('POST', '/api/quotes/' + quote.id + '/items', {
    supplier_id: supplier.id, service_type: 'hospedagem', description: 'Hospedagem', quantity: 1,
    unit_cost_orig_cents: 100_000, markup_pct: 20,
  });
  await ok('POST', '/api/quotes/' + quote.id + '/submit', {});
  const link = await ok<{ token: string }>('POST', '/api/quotes/' + quote.id + '/share-link', {});
  const portal = '/api/public/proposals/' + link.token;
  const proposal = await ok<{ proposal: { total_sell_cents: number }; pix: unknown }>('GET', portal, undefined, false);
  assert.equal(proposal.proposal.total_sell_cents, 120_000);
  assert.equal(proposal.pix, null);
  assert.ok(!JSON.stringify(proposal).includes('total_cost_cents'));
  await ok('POST', portal + '/respond', { action: 'aprovar', client_name: 'Lia' }, false);
  const booking = await ok<{ id: number; status: string }>('POST', '/api/quotes/' + quote.id + '/convert', {});
  const [receipt] = await ok<Array<{ id: number }>>('POST', '/api/bookings/' + booking.id + '/receivables', {
    method: 'pix', num_installments: 1, first_due_date: today,
  });
  const [payable] = await ok<Array<{ id: number }>>('GET', '/api/payables?booking_id=' + booking.id);
  assert.ok(receipt && payable);
  assert.equal((await call('GET', '/api/receivables/' + receipt.id + '/pix')).status, 400);
  await ok('PUT', '/api/settings/agency', {
    pix_key: 'receber@example.test', pix_merchant_name: 'Esmero São José', pix_city: 'São Paulo',
  });
  const pix = await ok<{ payload: string; qr_svg: string; amount_cents: number; txid: string }>(
    'GET', '/api/receivables/' + receipt.id + '/pix',
  );
  assert.equal(crc16('123456789'), 0x29b1);
  assert.match(pix.payload, /^000201.*br\.gov\.bcb\.pix.*54071200\.00.*6304[0-9A-F]{4}$/);
  assert.equal(parseInt(pix.payload.slice(-4), 16), crc16(pix.payload.slice(0, -4)));
  assert.equal(pix.amount_cents, 120_000);
  assert.match(pix.qr_svg, /^<svg [\s\S]+<\/svg>$/);
  assert.equal((await ok<{ pix: { txid: string } }>('GET', portal, undefined, false)).pix.txid, pix.txid);
  const account = await ok<{ id: number }>('POST', '/api/finance/bank-accounts', { name: 'Banco da agência', initial_balance_cents: 25_000 });
  const ofxDate = today.replace(/-/g, '') + '120000[-3:BRT]';
  const ofx = '<OFX><CURDEF>BRL<BANKTRANLIST>' +
    '<STMTTRN><DTPOSTED>' + ofxDate + '<TRNAMT>1200.00<FITID>IN1<MEMO>Pix recebido</STMTTRN>' +
    '<STMTTRN><DTPOSTED>' + ofxDate + '<TRNAMT>-1000.00<FITID>OUT1<NAME>Hotel Esmero</STMTTRN></BANKTRANLIST></OFX>';
  const imp = '/api/finance/bank-statements/import';
  const imported = await ok<{ imported: number; suggestions: unknown[] }>('POST', imp, { bank_account_id: account.id, format: 'ofx', content: ofx });
  assert.equal(imported.imported, 2);
  assert.ok(imported.suggestions.length >= 1);
  assert.equal((await ok<{ duplicates: number }>('POST', imp, { bank_account_id: account.id, content: ofx })).duplicates, 2);
  const csv = 'data;descricao;valor\r\n' + today + ';"Tarifa; banco";-1,25\r\n';
  assert.equal((await ok<{ imported: number }>('POST', imp, { bank_account_id: account.id, content: csv })).imported, 1);
  assert.equal((await ok<{ duplicates: number }>('POST', imp, { bank_account_id: account.id, content: csv })).duplicates, 1);
  const { items } = await ok<{ items: Array<{ id: number; amount_cents: number; suggestions: Array<{ entity_id: number }> }> }>(
    'GET', '/api/finance/reconciliation?bank_account_id=' + account.id,
  );
  const incoming = items.find((row) => row.amount_cents === 120_000)!;
  const outgoing = items.find((row) => row.amount_cents === -100_000)!;
  assert.equal(incoming.suggestions[0]?.entity_id, receipt.id);
  const match = (id: number) => '/api/finance/reconciliation/' + id + '/match';
  assert.equal((await call('POST', match(incoming.id), { matched_entity_type: 'payable', matched_entity_id: payable.id })).status, 400);
  await ok('POST', match(incoming.id), { matched_entity_type: 'receivable', matched_entity_id: receipt.id });
  await ok('POST', match(outgoing.id), { matched_entity_type: 'payable', matched_entity_id: payable.id });
  assert.equal((await call('POST', match(incoming.id), { matched_entity_type: 'receivable', matched_entity_id: receipt.id })).status, 409);
  assert.equal((await ok<Array<{ balance_cents: number }>>('GET', '/api/finance/bank-accounts'))[0]?.balance_cents, 45_000);
  const dre = await ok<{ client_paid_cents: number; supplier_paid_cents: number; gross_revenue_cents: number }>(
    'GET', '/api/bookings/' + booking.id + '/dre',
  );
  assert.deepEqual([dre.client_paid_cents, dre.supplier_paid_cents, dre.gross_revenue_cents], [120_000, 100_000, 120_000]);
  const month = today.slice(0, 7);
  const fiscal = await ok('GET', '/api/finance/fiscal-summary?month=' + month);
  assert.deepEqual(fiscal, { month, basis: 'caixa', gross_revenue_cents: 120_000,
    supplier_transfers_cents: 100_000, intermediation_base_cents: 20_000 });
  const preview = await ok<{ penalty_cents: number; refundable_cents: number }>(
    'GET', '/api/bookings/' + booking.id + '/cancel-preview?as_of_date=' + today,
  );
  assert.deepEqual([preview.penalty_cents, preview.refundable_cents], [12_000, 108_000]);
  assert.equal((await ok<{ status: string }>('GET', '/api/bookings/' + booking.id)).status, booking.status);
});

test('webhook real preserva assinatura, agenda backoff e reenvia para o mesmo destino', async () => {
  const messages: Array<{ signature?: string; body: string }> = [];
  const destination = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const signature = req.headers['x-voyage-signature'];
    messages.push({ body: Buffer.concat(chunks).toString(), signature: typeof signature === 'string' ? signature : undefined });
    res.writeHead(messages.length === 1 ? 503 : 200).end();
  });
  destination.listen(0, '127.0.0.1');
  await once(destination, 'listening');
  try {
    const localFixture = 'http://127.0.0.1:' + (destination.address() as AddressInfo).port;
    app.webhooks.setTransport(async ({ url, payloadJson, signature, eventType }) => {
      assert.equal(url, 'https://delivery.example.test/');
      const response = await fetch(localFixture, {
        method: 'POST', redirect: 'error', body: payloadJson,
        headers: { 'X-Voyage-Signature': signature, 'X-Voyage-Event': eventType },
      });
      return { ok: response.ok, status: response.status };
    });
    const hook = await ok<{ id: number }>('POST', '/api/webhooks', {
      name: 'Recebedor de teste', url: 'https://delivery.example.test/',
      secret: 'segredo-de-teste', events: ['webhook.test'],
    });
    const delivery = await ok<{ id: number; next_retry_at: string; attempt_count: number }>('POST', '/api/webhooks/' + hook.id + '/test', {});
    assert.equal(delivery.attempt_count, 1);
    assert.ok(Date.parse(delivery.next_retry_at) - Date.now() > 55_000);
    assert.deepEqual(await ok('POST', '/api/webhooks/process-retries', {}), { processed: 0, succeeded: 0 });
    app.db.prepare('UPDATE webhook_deliveries SET next_retry_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', delivery.id);
    assert.deepEqual(await ok('POST', '/api/webhooks/process-retries', {}), { processed: 1, succeeded: 1 });
    assert.equal(messages.length, 2);
    assert.deepEqual(messages[0], messages[1]);
    assert.equal(messages[0]?.signature, signWebhookPayload('segredo-de-teste', messages[0]!.body));
    const [sent] = await ok<Array<{ status: string; attempt_count: number; next_retry_at: string | null }>>('GET', '/api/webhooks/' + hook.id + '/deliveries');
    assert.equal(sent?.status, 'sucesso');
    assert.equal(sent.attempt_count, 2);
    assert.equal(sent.next_retry_at, null);
  } finally { await new Promise<void>((resolve) => destination.close(() => resolve())); }
});

test('OpenAPI cobre cada método real incluindo as rotas do Loop 7', async () => {
  const response = await fetch(base + '/api/openapi.json');
  const spec = await response.json() as { paths: Record<string, Record<string, unknown>> };
  const routeFile = fs.readFileSync(new URL('../src/http.ts', import.meta.url), 'utf8');
  const registered = [...routeFile.matchAll(/\badd\(\s*'([A-Z]+)',\s*'(\/api\/[^']+)'/g)]
    .map((match) => match[1]!.toLowerCase() + ' ' + match[2]!.replace(/:(\w+)/g, '{$1}')).sort();
  const documented = Object.entries(spec.paths).flatMap(([name, methods]) => Object.keys(methods).map((method) => method + ' ' + name)).sort();
  assert.deepEqual(documented, registered);
});
