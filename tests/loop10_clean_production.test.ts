import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { todayIso } from '../src/validators.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const release = path.join(root, 'release', 'VoyageCore-win-x64');

test('startup real, primeiro acesso atômico, rotas de operação e encerramento com entrega pendente', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'voyagecore-clean-test-'));
  const dbPath = path.join(folder, 'voyage.db');
  const env = { ...process.env, HOST: '127.0.0.1', PORT: '0', DB_PATH: dbPath };
  for (const key of ['NODE_ENV', 'NODE_OPTIONS', 'VOYAGE_ALLOW_DEMO_SEED', 'VOYAGE_DESKTOP_MODE', 'VOYAGE_DESKTOP_DEMO',
    'VOYAGE_JWT_SECRET', 'VOYAGE_ENC_KEY', 'VOYAGE_SECRETS_FILE', 'VOYAGE_BOOTSTRAP_ADMIN_NAME',
    'VOYAGE_BOOTSTRAP_ADMIN_EMAIL', 'VOYAGE_BOOTSTRAP_ADMIN_PASSWORD']) delete (env as NodeJS.ProcessEnv)[key];
  const webhooksModule = new URL('../src/modules/webhooks.service.ts', import.meta.url).href;
  const preload = `
    import { WebhooksService } from ${JSON.stringify(webhooksModule)};
    const response = Promise.withResolvers();
    const createWebhook = WebhooksService.prototype.createWebhook;
    const flush = WebhooksService.prototype.flush;
    WebhooksService.prototype.createWebhook = function (...args) {
      const hook = createWebhook.apply(this, args);
      this.setTransport(() => response.promise);
      this.triggerEvent('webhook.test', { origin: 'shutdown-test' });
      return hook;
    };
    WebhooksService.prototype.flush = function () {
      response.resolve({ ok: true, status: 202 });
      return flush.call(this);
    };
  `;
  const testTransport = 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64');
  const child = spawn(process.execPath, ['--import', testTransport, path.join(root, 'src', 'server.ts')],
    { cwd: folder, env, windowsHide: true });
  child.stdin.on('error', () => {});
  const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
  const lines: string[] = [];
  const failureLog = Promise.withResolvers<string>();
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', (line) => {
      lines.push(line);
      if (stream === child.stderr && line.includes('"event":"http_internal_error"')) failureLog.resolve(line);
    });
  }
  try {
    let ready: string | undefined;
    for (let attempt = 0; attempt < 150 && child.exitCode === null && !ready; attempt++) {
      ready = lines.find((line) => line.startsWith('VOYAGE_READY '));
      if (!ready) await sleep(40);
    }
    assert.ok(ready, lines.join('\n'));
    assert.ok(fs.existsSync(path.join(folder, '.voyage-secrets.json')));
    const { url } = JSON.parse(ready.slice('VOYAGE_READY '.length)) as { url: string };
    function request(route: string, payload?: object, token?: string): Promise<Response> {
      return fetch(url + route, {
        method: payload === undefined ? 'GET' : 'POST',
        headers: {
          ...(payload ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: AbortSignal.timeout(4000),
      });
    }
    const config = await request('/api/auth/config');
    assert.deepEqual((await config.json()).data, { needs_setup: true, demo_mode: false });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA busy_timeout=3000');
      for (const table of ['users', 'customers', 'quotes', 'bookings', 'receivables', 'package_templates']) {
        assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count, 0, table);
      }
      const neutral = (await (await request('/api/public/agency')).json()).data;
      assert.equal(neutral.trade_name, 'Minha Agência');
      for (const field of ['legal_name', 'phone', 'whatsapp', 'email', 'cadastur', 'footer_note', 'support_channel']) {
        assert.equal(neutral[field], null, field);
      }
      const credentials = { name: 'Admin Local', email: 'local@example.test', password: 'AcessoSeguro2027' };
      const agency = {
        trade_name: 'Horizonte Viagens',
        whatsapp: '(71) 98765-4321',
        pix_key: 'pagamentos@example.test',
        cadastur: 'CAD12345',
      };
      assert.equal((await request('/api/auth/setup', { ...credentials, agency: { ...agency, pix_key: 'invalida' } })).status, 400);
      db.exec(`CREATE TRIGGER test_fail_agency BEFORE UPDATE ON agency_settings
        BEGIN SELECT RAISE(ABORT, 'Falha simulada de gravação'); END`);
      try {
        const response = await request('/api/auth/setup?origem=teste', { ...credentials, agency });
        assert.equal(response.status, 500);
        assert.deepEqual(await response.json(), {
          ok: false, error: { code: 'INTERNAL_ERROR', message: 'Erro interno inesperado' },
        });
        const requestId = response.headers.get('x-request-id');
        assert.ok(requestId);
        assert.match(requestId, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
        const line = await Promise.race([failureLog.promise, sleep(2000, undefined, { ref: false })]);
        assert.ok(line, 'Evento da resposta HTTP 500 ausente no stderr');
        const { timestamp, ...event } = JSON.parse(line) as Record<string, unknown>;
        assert.ok(typeof timestamp === 'string');
        assert.equal(new Date(timestamp).toISOString(), timestamp);
        assert.deepEqual(event, {
          level: 'error',
          event: 'http_internal_error',
          status: 500,
          request_id: requestId,
          method: 'POST',
          route: '/api/auth/setup',
        });
      } finally {
        db.exec('DROP TRIGGER test_fail_agency');
      }
      assert.equal(db.prepare('SELECT COUNT(*) AS total FROM users').get()?.total, 0);
      assert.equal(db.prepare('SELECT trade_name FROM agency_settings').get()?.trade_name, neutral.trade_name);
      assert.equal(db.prepare("SELECT COUNT(*) AS total FROM audit_logs WHERE action = 'AUTH_INITIAL_SETUP'").get()?.total, 0);

      const results = await Promise.all([
        request('/api/auth/setup', { ...credentials, agency }),
        request('/api/auth/setup', { ...credentials, agency }),
      ]);
      assert.deepEqual(results.map((response) => response.status).sort(), [201, 409]);
      const { token, user } = (await results.find((response) => response.status === 201)!.json()).data;
      assert.equal(user.role, 'admin');
      assert.deepEqual((await (await request('/api/auth/config')).json()).data, { needs_setup: false, demo_mode: false });
      const stored = (await (await request('/api/settings/agency', undefined, token)).json()).data;
      assert.equal(stored.trade_name, agency.trade_name);
      assert.equal(stored.whatsapp, '71987654321');
      assert.equal(stored.cadastur, agency.cadastur);
      assert.equal(stored.pix_key, agency.pix_key);
      const storefront = (await (await request('/api/public/packages')).json()).data;
      assert.deepEqual(storefront.packages, []);
      assert.ok(!JSON.stringify(storefront).includes('pix_key'));
      for (const endpoint of [
        '/api/reports/kpis', '/api/finance/cashflow', '/api/finance/fiscal-summary?month=' + todayIso().slice(0, 7),
        '/api/operations/calendar', '/api/operations/alerts', '/api/reports/nps', '/api/reports/refunds',
        '/api/reports/export?type=bookings&format=json',
      ]) {
        const response = await request(endpoint, undefined, token);
        assert.equal(response.status, 200, endpoint);
        const content = await response.text();
        assert.doesNotMatch(content, /NaN|Infinity|undefined/, endpoint);
        assert.ok(JSON.parse(content));
      }
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

      const hook = await request('/api/webhooks', {
        name: 'Entrega pendente', url: 'https://webhook.example.test/viagens', events: ['webhook.test'],
      }, token);
      assert.equal(hook.status, 201);
      const delivery = db.prepare('SELECT status, attempt_count, http_status FROM webhook_deliveries');
      assert.equal(delivery.get()?.attempt_count, 0);
      child.stdin.end('exit\n');
      assert.equal(await Promise.race([closed, sleep(6500, 'timeout', { ref: false })]), 0);
      const saved = delivery.get();
      assert.equal(saved?.status, 'sucesso');
      assert.equal(saved?.attempt_count, 1);
      assert.equal(saved?.http_status, 202);
    } finally { db.close(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.stdin.end('exit\n');
    if (await Promise.race([closed, sleep(4000, 'timeout', { ref: false })]) === 'timeout') child.kill();
    await closed;
    if (path.dirname(folder) === path.resolve(os.tmpdir())) fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('HTML e JavaScript compilado têm marca VoyageCore e nenhum atalho com credenciais de exemplo', () => {
  const publicDir = path.join(root, 'public');
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  assert.match(html, /<title>VoyageCore<\/title>/);
  const files = fs.readdirSync(path.join(publicDir, 'dist'), { recursive: true }) as string[];
  assert.ok(files.some((name) => name.endsWith('auth.js')));
  for (const name of files.filter((candidate) => candidate.endsWith('.js'))) {
    const script = fs.readFileSync(path.join(publicDir, 'dist', name), 'utf8');
    assert.doesNotMatch(script, /Esmero System Demo|admin@voyagecore\.local|Entrar na demonstração|Admin@123/i, name);
  }
});

test('pacote Windows VoyageCore é GUI x64 e contém apenas o runtime e os arquivos de produção', {
  skip: process.platform !== 'win32',
}, () => {
  const executable = fs.readFileSync(path.join(release, 'VoyageCore.exe'));
  assert.equal(executable.toString('ascii', 0, 2), 'MZ');
  const pe = executable.readUInt32LE(0x3c);
  assert.equal(executable.toString('ascii', pe, pe + 4), 'PE\0\0');
  assert.equal(executable.readUInt16LE(pe + 4), 0x8664);
  assert.equal(executable.readUInt16LE(pe + 24 + 68), 2);
  assert.equal(fs.existsSync(path.join(release, 'data', 'voyage.db')), false);
  assert.equal(fs.existsSync(path.join(release, 'app', 'src', 'seed.ts')), false);
  assert.equal(fs.existsSync(path.join(root, 'release', 'Esmero-System-Demo-win-x64')), false);
  assert.match(fs.readFileSync(path.join(release, 'app', 'public', 'index.html'), 'utf8'), /<title>VoyageCore<\/title>/);
});
