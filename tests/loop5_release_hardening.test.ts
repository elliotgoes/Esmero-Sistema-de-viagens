import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { createHttpHandler } from '../src/http.ts';
import { initializeServerApp } from '../src/seed.ts';

async function request(
  handler: RequestListener,
  method: string,
  url: string,
  body?: object,
  token?: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Os testes conferem respostas de rotas com formatos distintos.
): Promise<{ status: number; json: any }> {
  const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
    method,
    url,
    headers: token ? { authorization: 'Bearer ' + token } : {},
  });
  return new Promise((resolve, reject) => {
    let status = 0;
    const response = {
      writeHead(code: number) { status = code; return this; },
      end(payload: string | Buffer) {
        try { resolve({ status, json: JSON.parse(payload.toString()) }); }
        catch (error) { reject(error); }
        return this;
      },
    };
    void Promise.resolve(handler(req as unknown as IncomingMessage, response as unknown as ServerResponse)).catch(reject);
  });
}

function withEnv(t: TestContext, values: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test('produção sem opt-in inicia vazia e permite exatamente uma configuração inicial', async (t) => {
  withEnv(t, {
    NODE_ENV: 'production',
    VOYAGE_JWT_SECRET: 'test-release-key-with-at-least-24-characters',
    VOYAGE_ALLOW_DEMO_SEED: undefined,
    VOYAGE_BOOTSTRAP_ADMIN_EMAIL: undefined,
    VOYAGE_BOOTSTRAP_ADMIN_PASSWORD: undefined,
    VOYAGE_BOOTSTRAP_ADMIN_NAME: undefined,
  });
  const { app, seeded } = initializeServerApp(':memory:');
  t.after(app.close);
  assert.equal(seeded, false);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS total FROM users').get()?.total, 0);
  const handler = createHttpHandler(app);
  const config = await request(handler, 'GET', '/api/auth/config');
  assert.deepEqual(config.json.data, { needs_setup: true, demo_mode: false });
  const payload = { name: 'Primeiro administrador', email: 'admin@example.test', password: 'SenhaForte2027' };
  assert.equal((await request(handler, 'POST', '/api/auth/setup', { ...payload, password: 'fraca' })).status, 400);
  const results = await Promise.all([
    request(handler, 'POST', '/api/auth/setup', payload),
    request(handler, 'POST', '/api/auth/setup', { ...payload, email: 'outra@example.test' }),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
  const created = results.find((result) => result.status === 201);
  assert.equal(created?.json.data.user.role, 'admin');
  assert.equal((await request(handler, 'GET', '/api/auth/me', undefined, created?.json.data.token)).status, 200);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS total FROM audit_logs WHERE action = 'AUTH_INITIAL_SETUP'").get()?.total, 1);
  assert.deepEqual((await request(handler, 'GET', '/api/auth/config')).json.data, { needs_setup: false, demo_mode: false });
});

test('variáveis de bootstrap têm prioridade sobre o seed explícito em produção', (t) => {
  withEnv(t, {
    NODE_ENV: 'production',
    VOYAGE_JWT_SECRET: 'test-release-key-with-at-least-24-characters',
    VOYAGE_ALLOW_DEMO_SEED: 'true',
    VOYAGE_DEMO_PASSWORD: undefined,
    VOYAGE_BOOTSTRAP_ADMIN_EMAIL: 'deploy@example.test',
    VOYAGE_BOOTSTRAP_ADMIN_PASSWORD: 'SenhaDeDeploy2027',
    VOYAGE_BOOTSTRAP_ADMIN_NAME: 'Administrador de deploy',
  });
  const { app, seeded } = initializeServerApp(':memory:');
  t.after(app.close);
  assert.equal(seeded, false);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS total FROM users').get()?.total, 1);
  assert.equal(app.auth.login('deploy@example.test', 'SenhaDeDeploy2027').user.name, 'Administrador de deploy');
  delete process.env.VOYAGE_BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.VOYAGE_BOOTSTRAP_ADMIN_PASSWORD;
  delete process.env.VOYAGE_BOOTSTRAP_ADMIN_NAME;
  process.env.VOYAGE_DEMO_PASSWORD = TEST_DEMO_PASSWORD;
  const demo = initializeServerApp(':memory:');
  t.after(demo.app.close);
  assert.equal(demo.seeded, true);
  assert.equal(demo.app.auth.getAuthConfig().demo_mode, true);
});

test('demo exige senha na primeira carga, reverte falhas e preserva a base ao reabrir', (t) => {
  withEnv(t, {
    NODE_ENV: 'production',
    VOYAGE_JWT_SECRET: 'test-release-key-with-at-least-24-characters',
    VOYAGE_ALLOW_DEMO_SEED: 'true',
    VOYAGE_DEMO_PASSWORD: undefined,
    VOYAGE_DESKTOP_MODE: undefined,
    VOYAGE_BOOTSTRAP_ADMIN_EMAIL: undefined,
    VOYAGE_BOOTSTRAP_ADMIN_PASSWORD: undefined,
    VOYAGE_BOOTSTRAP_ADMIN_NAME: undefined,
  });
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'voyage-demo-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const dbPath = path.join(folder, 'demo.db');

  assert.throws(() => initializeServerApp(dbPath), /VOYAGE_DEMO_PASSWORD/);
  process.env.VOYAGE_DEMO_PASSWORD = TEST_DEMO_PASSWORD;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TRIGGER test_fail_customer BEFORE INSERT ON customers
      BEGIN SELECT RAISE(ABORT, 'Falha simulada durante o seed'); END`);
    assert.throws(() => initializeServerApp(dbPath), /Falha simulada durante o seed/);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM users').get()?.total, 0);
    db.exec('DROP TRIGGER test_fail_customer');
  } finally {
    db.close();
  }

  const demo = initializeServerApp(dbPath);
  try {
    assert.equal(demo.seeded, true);
    assert.equal(demo.app.db.prepare('SELECT COUNT(*) AS total FROM users').get()?.total, 5);
    assert.equal(demo.app.auth.login('financeiro@voyagecore.local', TEST_DEMO_PASSWORD).user.role, 'financeiro');
  } finally {
    demo.app.close();
  }

  delete process.env.VOYAGE_DEMO_PASSWORD;
  const reopened = initializeServerApp(dbPath);
  try {
    assert.equal(reopened.seeded, false);
    assert.equal(reopened.app.db.prepare('SELECT COUNT(*) AS total FROM users').get()?.total, 5);
    assert.equal(reopened.app.auth.login('admin@voyagecore.local', TEST_DEMO_PASSWORD).user.role, 'admin');
  } finally {
    reopened.app.close();
  }
});

test('API bloqueia operações com senha temporária até a troca de senha', async (t) => {
  const app = createTestApp();
  t.after(app.close);
  const handler = createHttpHandler(app);
  const admin = app.auth.login('admin@voyagecore.local', TEST_DEMO_PASSWORD);
  const input = {
    name: 'Nova consultora', email: 'equipe@example.test', role: 'consultor',
    password: 'Temporaria2027', must_change_password: true,
  };
  const created = await request(handler, 'POST', '/api/users', input, admin.token);
  assert.equal(created.status, 201);
  assert.equal(created.json.data.must_change_password, true);
  const { token, user } = app.auth.login(input.email, input.password);
  assert.equal(user.must_change_password, true);
  assert.equal((await request(handler, 'GET', '/api/customers', undefined, token)).status, 403);
  assert.equal((await request(handler, 'GET', '/api/reports/export', undefined, token)).status, 403);
  const changed = await request(handler, 'PATCH', '/api/auth/password', {
    current_password: input.password, new_password: 'NovaSenha2027',
  }, token);
  assert.equal(changed.status, 200);
  assert.equal((await request(handler, 'GET', '/api/auth/me', undefined, token)).status, 401);
  const nextToken = changed.json.data.token;
  assert.equal(typeof nextToken, 'string');
  assert.equal((await request(handler, 'GET', '/api/auth/me', undefined, nextToken)).json.data.must_change_password, false);
  assert.equal(app.db.prepare('SELECT must_change_password FROM users WHERE id = ?').get(user.id)?.must_change_password, 0);
  assert.equal((await request(handler, 'GET', '/api/customers', undefined, nextToken)).status, 200);
});

test('OpenAPI documenta com paridade todos os métodos e caminhos do roteador', async (t) => {
  const app = createTestApp();
  t.after(app.close);
  const { status, json } = await request(createHttpHandler(app), 'GET', '/api/openapi.json');
  assert.equal(status, 200);
  assert.equal(json.openapi, '3.1.0');
  assert.equal(json.components.securitySchemes.bearerAuth.scheme, 'bearer');
  const source = fs.readFileSync(new URL('../src/http.ts', import.meta.url), 'utf8');
  const expected = [...source.matchAll(/\badd\(\s*'([A-Z]+)',\s*'(\/api\/[^']+)'/g)].map(([, method, route]) =>
    (method?.toLowerCase() ?? '') + ' ' + route?.replace(/:(\w+)/g, '{$1}'),
  );
  const documented = Object.entries(json.paths as Record<string, object>).flatMap(([route, methods]) =>
    Object.keys(methods).map((method) => method + ' ' + route),
  );
  assert.ok(expected.length > 80);
  assert.deepEqual(documented.sort(), expected.sort());
  assert.deepEqual(json.paths['/api/auth/setup'].post.security, []);
  assert.ok(json.paths['/api/auth/setup'].post.responses['201']);
  assert.deepEqual(json.paths['/api/admin/db/backups'].get.security, [{ bearerAuth: [] }]);
  assert.ok(json.paths['/api/bookings/{id}/items/{itemId}/pnr'].patch.parameters.every(
    (p: { in: string; required: boolean }) => p.in === 'path' && p.required,
  ));
});

test('admin verifica integridade, reabre snapshot e mantém somente os backups mais recentes', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voyage-release-test-'));
  withEnv(t, { MAX_BACKUPS: '2' });
  const app = createTestApp(path.join(tmp, 'voyage.db'), {
    backupDirectory: path.join(tmp, 'backups'),
  });
  t.after(() => {
    app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const handler = createHttpHandler(app);
  const admin = app.auth.login('admin@voyagecore.local', TEST_DEMO_PASSWORD);
  const user = app.auth.createUser({ user: admin.user }, {
    name: 'Financeiro', email: 'finance@example.test', role: 'financeiro', password: 'Finance2027',
  });
  const finance = app.auth.login(user.email, 'Finance2027');
  assert.equal((await request(handler, 'GET', '/api/admin/db/backups', undefined, finance.token)).status, 403);
  assert.equal((await request(handler, 'GET', '/api/admin/db/health', undefined, admin.token)).json.data.foreign_key_violations, 0);
  const created: string[] = [];
  for (let i = 0; i < 3; i++) {
    const backup = await request(handler, 'POST', '/api/admin/db/backup', {}, admin.token);
    assert.equal(backup.status, 201);
    const db = new DatabaseSync(backup.json.data.file_path, { readOnly: true });
    try { assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok'); }
    finally { db.close(); }
    created.push(backup.json.data.file_name);
  }
  const list = await request(handler, 'GET', '/api/admin/db/backups', undefined, admin.token);
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.data.map((backup: { file_name: string }) => backup.file_name), created.slice(1).reverse());
  assert.equal((await request(handler, 'GET', '/api/admin/db/health', undefined, admin.token)).json.data.backup_count, 2);
});
