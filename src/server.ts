import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { recordAudit } from './audit.ts';
import { createDatabaseBackup } from './db_admin.ts';
import { loadServerSecrets } from './desktop_secrets.ts';
import { createHttpServer } from './http.ts';
import { openServerApp } from './startup.ts';

const desktopMode = process.env.VOYAGE_DESKTOP_MODE === '1';
const host = desktopMode ? '127.0.0.1' : process.env.HOST ?? '127.0.0.1';
process.env.NODE_ENV ??= 'production';
if (desktopMode) process.env.VOYAGE_ALLOW_DEMO_SEED = 'false';
const port = Number(process.env.PORT ?? 3333);
const dbPath = process.env.DB_PATH ?? path.resolve(process.cwd(), 'data', 'voyage.db');
const localKeys = desktopMode || (!process.env.VOYAGE_JWT_SECRET && ['127.0.0.1', '::1', 'localhost'].includes(host));
const secretsFile = process.env.VOYAGE_SECRETS_FILE ||
  (localKeys && dbPath !== ':memory:' ? path.resolve(path.dirname(dbPath), '.voyage-secrets.json') : undefined);
if (secretsFile) {
  const secrets = loadServerSecrets(secretsFile);
  process.env.VOYAGE_JWT_SECRET = secrets.jwt_secret;
  if (desktopMode || !process.env.VOYAGE_ENC_KEY) process.env.VOYAGE_ENC_KEY = secrets.encryption_key;
} else if (localKeys && dbPath === ':memory:') {
  process.env.VOYAGE_JWT_SECRET = randomBytes(32).toString('hex');
}

const app = process.env.VOYAGE_ALLOW_DEMO_SEED === 'true'
  ? (await import('./seed.ts')).initializeServerApp(dbPath).app
  : openServerApp(dbPath);
const server = createHttpServer(app, desktopMode ? fileURLToPath(new URL('../public/', import.meta.url)) : undefined);
let shuttingDown = false;
let triedFallback = false;
const retryTimer = process.env.VOYAGE_DISABLE_WEBHOOK_RETRIES === '1'
  ? undefined
  : setInterval(() => {
      if (!shuttingDown) void app.webhooks.processRetries().catch((error: unknown) => {
        console.error('Fila de webhooks:', error instanceof Error ? error.message : error);
      });
    }, 30_000);
retryTimer?.unref();

server.once('listening', () => {
  const address = server.address();
  if (!address || typeof address === 'string') return;
  const visibleHost = host === '0.0.0.0' ? 'localhost' : host === '::' ? '::1' : host;
  const url = `http://${visibleHost.includes(':') ? '[' + visibleHost + ']' : visibleHost}:${address.port}`;
  console.log(`VOYAGE_READY ${JSON.stringify({ url, port: address.port })}`);
  console.log(`VoyageCore rodando em ${url}`);
});

server.on('error', (error: NodeJS.ErrnoException) => {
  if (desktopMode && error.code === 'EADDRINUSE' && !triedFallback && !shuttingDown) {
    triedFallback = true;
    server.listen(0, host);
    return;
  }
  console.error(`Falha ao iniciar servidor: ${error.message}`);
  gracefulShutdown('erro', 1);
});

function gracefulShutdown(signal: string, exitCode = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(retryTimer);
  input.close();
  process.stdin.pause();
  console.log(`Recebido ${signal}, encerrando VoyageCore...`);
  const deadline = Promise.withResolvers<void>();
  const forceTimer = setTimeout(() => {
    server.closeAllConnections();
    deadline.resolve();
  }, desktopMode ? 2000 : 5000);

  server.close(async () => {
    await Promise.race([app.webhooks.flush(), deadline.promise]);
    clearTimeout(forceTimer);
    app.close();
    process.exit(exitCode);
  });
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

const input = createInterface({ input: process.stdin, terminal: false });
input.on('line', (line) => {
  const command = line.trim();
  if (command === 'exit') {
    gracefulShutdown('exit');
  } else if (desktopMode && command === 'backup' && !shuttingDown) {
    try {
      const backup = createDatabaseBackup(app.db, app.dbPath);
      recordAudit(app.db, {
        actorId: null, action: 'ADMIN_DB_BACKUP', entityType: 'database', entityId: backup.file_name,
        after: { file_name: backup.file_name, size_bytes: backup.size_bytes },
      });
      console.log(`VOYAGE_BACKUP ${JSON.stringify({ ok: true, file_name: backup.file_name })}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Falha ao gerar backup';
      console.log(`VOYAGE_BACKUP ${JSON.stringify({ ok: false, message })}`);
    }
  }
});
if (desktopMode) input.on('close', () => gracefulShutdown('stdin'));

server.listen(port, host);
