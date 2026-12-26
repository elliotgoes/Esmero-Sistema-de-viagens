import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { createTestApp, TEST_DEMO_PASSWORD } from './helpers/demo.ts';
import { createHttpHandler } from '../src/http.ts';
import { seedIfEmpty } from '../src/seed.ts';

async function invokeRaw(
  handler: ReturnType<typeof createHttpHandler>,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  const payload = body !== undefined ? JSON.stringify(body) : '';
  const reqStream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  const headers: Record<string, string> = {};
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

  return {
    status: statusCode,
    headers: responseHeaders,
    text: Buffer.concat(chunks).toString('utf8'),
  };
}

describe('Web SPA Static Server, Path Traversal Security & Seed Idempotente (F0–F7)', () => {
  it('serve index.html, assets compilados em /dist e /styles com MIME correto e bloqueia path traversal', async () => {
    const app = createTestApp(':memory:');
    const publicDir = path.resolve(process.cwd(), 'public');
    const handler = createHttpHandler(app, publicDir);

    try {
      const home = await invokeRaw(handler, 'GET', '/');
      assert.equal(home.status, 200);
      assert.ok(String(home.headers['Content-Type']).includes('text/html'));
      assert.ok(home.text.includes('<title>Esmero — Agências de Viagens</title>'));
      assert.ok(home.text.includes('/dist/main.js'));

      const mainJs = await invokeRaw(handler, 'GET', '/dist/main.js');
      assert.equal(mainJs.status, 200);
      assert.ok(String(mainJs.headers['Content-Type']).includes('application/javascript'));

      const appCss = await invokeRaw(handler, 'GET', '/styles/app.css');
      assert.equal(appCss.status, 200);
      assert.ok(String(appCss.headers['Content-Type']).includes('text/css'));

      const missing = await invokeRaw(handler, 'GET', '/dist/arquivo-que-nao-existe.js');
      assert.equal(missing.status, 404);

      const trav1 = await invokeRaw(handler, 'GET', '/../package.json');
      assert.ok([400, 403, 404].includes(trav1.status));
      assert.equal(trav1.status, 403);

      const trav2 = await invokeRaw(handler, 'GET', '/styles/../../package.json');
      assert.equal(trav2.status, 403);

      const trav3 = await invokeRaw(handler, 'GET', '/dist/%2e%2e/package.json');
      assert.equal(trav3.status, 403);
    } finally {
      app.close();
    }
  });

  it('executa seed idempotente e autentica usuários das 5 roles via POST /api/auth/login', async () => {
    const app = createApp();
    const handler = createHttpHandler(app, path.resolve(process.cwd(), 'public'));

    try {
      const firstRun = seedIfEmpty(app, TEST_DEMO_PASSWORD);
      const secondRun = seedIfEmpty(app, TEST_DEMO_PASSWORD);
      assert.equal(firstRun, true);
      assert.equal(secondRun, false);

      const accounts = [
        { email: 'admin@agencia.local', pass: TEST_DEMO_PASSWORD, role: 'admin' },
        { email: 'gerente@agencia.local', pass: TEST_DEMO_PASSWORD, role: 'gerente' },
        { email: 'consultor@agencia.local', pass: TEST_DEMO_PASSWORD, role: 'consultor' },
        { email: 'financeiro@agencia.local', pass: TEST_DEMO_PASSWORD, role: 'financeiro' },
        { email: 'operacional@agencia.local', pass: TEST_DEMO_PASSWORD, role: 'operacional' },
      ];

      for (const acc of accounts) {
        const res = await invokeRaw(handler, 'POST', '/api/auth/login', {
          email: acc.email,
          password: acc.pass,
        });
        assert.equal(res.status, 200);
        const body = JSON.parse(res.text) as {
          ok: boolean;
          data: { token: string; user: { role: string } };
        };
        assert.equal(body.ok, true);
        assert.ok(body.data.token.length > 20);
        assert.equal(body.data.user.role, acc.role);
      }
    } finally {
      app.close();
    }
  });
});
