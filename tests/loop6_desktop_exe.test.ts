import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { generateIcon } from '../desktop/generate_icon.ts';
import { loadServerSecrets } from '../src/desktop_secrets.ts';
import { TEST_DEMO_PASSWORD } from './helpers/demo.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const release = path.join(root, 'release', 'VoyageCore-win-x64');

function temporaryDirectory(t: TestContext): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'voyage-desktop-test-'));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  return directory;
}

function startDesktop(directory: string, port = 0, legacyDemoFlags = false): {
  child: ChildProcessWithoutNullStreams;
  closed: Promise<number | null>;
  lines: string[];
  waitFor: (prefix: string) => Promise<string>;
} {
  const usingBundle = process.platform === 'win32';
  const runtime = usingBundle ? path.join(release, 'runtime', 'node.exe') : process.execPath;
  const entry = path.join(usingBundle ? path.join(release, 'app') : root, 'src', 'server.ts');
  const child = spawn(runtime, [entry], {
    cwd: directory,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      VOYAGE_DESKTOP_MODE: '1',
      VOYAGE_DESKTOP_DEMO: legacyDemoFlags ? '1' : '0',
      HOST: '127.0.0.1',
      PORT: String(port),
      DB_PATH: path.join(directory, 'data', 'voyage.db'),
      VOYAGE_SECRETS_FILE: path.join(directory, 'data', '.voyage-secrets.json'),
      VOYAGE_ALLOW_DEMO_SEED: legacyDemoFlags ? 'true' : 'false',
      VOYAGE_BOOTSTRAP_ADMIN_NAME: '',
      VOYAGE_BOOTSTRAP_ADMIN_EMAIL: '',
      VOYAGE_BOOTSTRAP_ADMIN_PASSWORD: '',
    },
  });
  const lines: string[] = [];
  createInterface({ input: child.stdout }).on('line', (line: string) => lines.push(line));
  createInterface({ input: child.stderr }).on('line', (line: string) => lines.push(line));
  child.on('error', (error) => lines.push(error.message));
  child.stdin.on('error', (error) => lines.push(error.message));
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  const waitFor = async (prefix: string): Promise<string> => {
    const until = Date.now() + 10000;
    while (Date.now() < until) {
      const found = lines.find((line) => line.startsWith(prefix));
      if (found) return found.slice(prefix.length);
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) break;
      await sleep(30);
    }
    throw new Error('Resposta ausente ' + prefix + '\n' + lines.slice(-12).join('\n'));
  };
  return { child, closed, lines, waitFor };
}

test('Node desktop persiste chaves, publica handshake, cria backup e aceita exit via stdin', async (t) => {
  const directory = temporaryDirectory(t);
  const file = path.join(directory, 'data', '.voyage-secrets.json');
  for (let launch = 0; launch < 2; launch++) {
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
    const run = startDesktop(directory);
    try {
      let ready: { port: number; url: string };
      try {
        ready = JSON.parse(await run.waitFor('VOYAGE_READY ')) as typeof ready;
      } catch (error) {
        if (!run.lines.some((line) => /listen (?:EACCES|EPERM)/.test(line))) throw error;
        assert.match(loadServerSecrets(file).jwt_secret, /^[a-f0-9]{64}$/);
        t.diagnostic('Sandbox bloqueou listen, chaves verificadas sem socket.');
        return;
      }
      assert.ok(ready.port >= 1 && ready.port <= 65535);
      assert.equal(ready.url, 'http://127.0.0.1:' + ready.port);
      const after = fs.readFileSync(file, 'utf8');
      const secrets = loadServerSecrets(file);
      assert.match(secrets.jwt_secret, /^[a-f0-9]{64}$/);
      assert.match(secrets.encryption_key, /^[a-f0-9]{64}$/);
      assert.notEqual(secrets.jwt_secret, secrets.encryption_key);
      if (before !== undefined) assert.equal(after, before);
      assert.ok(!run.lines.join('\n').includes(secrets.jwt_secret));

      const health = await fetch(ready.url + '/api/health', { signal: AbortSignal.timeout(1500) }).catch((error: unknown) => {
        const code = (error as { cause?: NodeJS.ErrnoException }).cause?.code;
        if (code !== 'EACCES' && code !== 'EPERM') throw error;
        t.diagnostic('Sandbox bloqueou a consulta de saúde pelo socket.');
      });
      if (health) {
        assert.equal(health.status, 200);
        const config = await fetch(ready.url + '/api/auth/config', { signal: AbortSignal.timeout(1500) });
        assert.deepEqual((await config.json()).data, { needs_setup: true, demo_mode: false });
      }

      if (launch === 0) {
        run.child.stdin.write('backup\n');
        const result = JSON.parse(await run.waitFor('VOYAGE_BACKUP ')) as { ok: boolean; file_name: string };
        assert.equal(result.ok, true);
        const snapshot = new DatabaseSync(path.join(directory, 'data', 'backups', result.file_name), { readOnly: true });
        try {
          assert.equal(snapshot.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
          assert.equal(snapshot.prepare('SELECT COUNT(*) AS total FROM users').get()?.total, 0);
        } finally { snapshot.close(); }
      }
      run.child.stdin.write('exit\n');
      const code = await Promise.race([run.closed, sleep(4000, 'timeout', { ref: false })]);
      assert.equal(code, 0, run.lines.slice(-12).join('\n'));
      assert.ok(run.lines.some((line) => line.includes('Recebido exit')));
    } finally {
      if (run.child.exitCode === null && run.child.signalCode === null && run.child.pid) run.child.kill();
      await run.closed;
    }
  }
});

test('backend desktop escolhe outra porta quando o endereço preferido está ocupado', async (t) => {
  const first = startDesktop(temporaryDirectory(t));
  let second: ReturnType<typeof startDesktop> | undefined;
  try {
    let port: number;
    try {
      ({ port } = JSON.parse(await first.waitFor('VOYAGE_READY ')) as { port: number });
    } catch (error) {
      if (!first.lines.some((line) => /listen (?:EACCES|EPERM)/.test(line))) throw error;
      t.skip('Sandbox bloqueou listen');
      return;
    }
    second = startDesktop(temporaryDirectory(t), port);
    const fallback = JSON.parse(await second.waitFor('VOYAGE_READY ')) as { port: number };
    assert.ok(fallback.port > 0);
    assert.notEqual(fallback.port, port);
  } finally {
    for (const run of second ? [first, second] : [first]) {
      if (run.child.exitCode === null && run.child.signalCode === null && run.child.pid) {
        run.child.stdin.write('exit\n');
        if (await Promise.race([run.closed, sleep(3500, 'timeout', { ref: false })]) === 'timeout') {
          run.child.kill();
        }
      }
      await run.closed;
    }
  }
});

test('desktop ignora flags antigas de demonstração e autentica o administrador criado no primeiro acesso', async (t) => {
  const run = startDesktop(temporaryDirectory(t), 0, true);
  try {
    const { url } = JSON.parse(await run.waitFor('VOYAGE_READY ')) as { url: string };
    const config = await fetch(url + '/api/auth/config', { signal: AbortSignal.timeout(1500) }).catch((error: unknown) => {
      const code = (error as { cause?: NodeJS.ErrnoException }).cause?.code;
      if (code !== 'EACCES' && code !== 'EPERM') throw error;
      t.skip('Sandbox bloqueou a consulta HTTP local.');
    });
    if (!config) return;
    assert.equal(config.status, 200);
    assert.deepEqual((await config.json()).data, { needs_setup: true, demo_mode: false });
    const rejected = await fetch(url + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@voyagecore.local', password: TEST_DEMO_PASSWORD }),
      signal: AbortSignal.timeout(1500),
    });
    assert.equal(rejected.status, 401);
    const credentials = { email: 'operacao@example.test', password: 'SenhaOperacional2027' };
    const initialSetup = await fetch(url + '/api/auth/setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...credentials, name: 'Admin Local', agency: { trade_name: 'Agência do Teste' } }),
    });
    assert.equal(initialSetup.status, 201);
    const login = await fetch(url + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(credentials), signal: AbortSignal.timeout(1500),
    });
    assert.equal(login.status, 200);
    const { token } = (await login.json()).data;
    const settings = await fetch(url + '/api/settings/agency', {
      headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(1500),
    });
    assert.equal((await settings.json()).data.trade_name, 'Agência do Teste');
    const setup = await fetch(url + '/api/auth/setup', { method: 'POST', signal: AbortSignal.timeout(1500) });
    assert.equal(setup.status, 409);
  } finally {
    run.child.stdin.write('exit\n');
    if (await Promise.race([run.closed, sleep(3500, 'timeout', { ref: false })]) === 'timeout') run.child.kill();
    await run.closed;
  }
});

test('ícone ICO contém imagens PNG de 32 e 64 pixels', (t) => {
  const output = path.join(temporaryDirectory(t), 'voyagecore.ico');
  const icon = fs.readFileSync(generateIcon(output));
  assert.deepEqual(icon.subarray(0, 4), Buffer.from([0, 0, 1, 0]));
  assert.equal(icon.readUInt16LE(4), 2);
  for (const [index, size] of [32, 64].entries()) {
    const entry = 6 + index * 16;
    assert.equal(icon[entry], size);
    assert.equal(icon[entry + 1], size);
    const offset = icon.readUInt32LE(entry + 12);
    const length = icon.readUInt32LE(entry + 8);
    assert.ok(offset + length <= icon.length);
    assert.equal(icon.toString('ascii', offset + 1, offset + 4), 'PNG');
    assert.equal(icon.readUInt32BE(offset + 16), size);
    assert.equal(icon.readUInt32BE(offset + 20), size);
  }
});

test('release Windows contém PE x64 GUI, Node portátil e a SPA compilada', {
  skip: process.platform !== 'win32',
}, () => {
  const executable = fs.readFileSync(path.join(release, 'VoyageCore.exe'));
  assert.ok(executable.length > 10240);
  assert.equal(executable.toString('ascii', 0, 2), 'MZ');
  const pe = executable.readUInt32LE(0x3c);
  assert.equal(executable.toString('ascii', pe, pe + 4), 'PE\0\0');
  assert.equal(executable.readUInt16LE(pe + 4), 0x8664);
  assert.equal(executable.readUInt16LE(pe + 24), 0x20b);
  assert.equal(executable.readUInt16LE(pe + 24 + 68), 2);
  const runtime = fs.readFileSync(path.join(release, 'runtime', 'node.exe'));
  assert.equal(runtime.toString('ascii', 0, 2), 'MZ');
  assert.equal(runtime.readUInt16LE(runtime.readUInt32LE(0x3c) + 4), 0x8664);
  assert.match(fs.readFileSync(path.join(release, 'app', 'public', 'index.html'), 'utf8'), /\/dist\/main\.js/);
  assert.ok(fs.existsSync(path.join(release, 'app', 'public', 'dist', 'main.js')));
  assert.ok(fs.existsSync(path.join(release, 'README-WINDOWS.txt')));
  assert.equal(fs.existsSync(path.join(release, 'app', 'node_modules')), false);
});
