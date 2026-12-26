import crypto from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from '../audit.ts';
import { NotFoundError, ValidationError } from '../errors.ts';
import { assertRole } from '../security.ts';
import type { RequestContext } from '../types.ts';
import { Roles } from '../types.ts';
import { assertNonEmpty, nowIso } from '../validators.ts';

export type WebhookTransport = (input: {
  url: string;
  payloadJson: string;
  signature: string;
  eventType: string;
}) => Promise<{ ok: boolean; status: number; body?: string }>;

export interface CreateWebhookInput {
  name: string;
  url: string;
  secret?: string;
  events: string[];
  active?: boolean;
}

export const SUPPORTED_WEBHOOK_EVENTS = [
  'package.order_created',
  'quote.client_approved',
  'quote.client_adjustment',
  'booking.created',
  'booking.cancelled',
  'receivable.paid',
  'refund.requested',
  'refund.updated',
  'webhook.test',
] as const;

const blockedIps = new BlockList();
for (const [network, size] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blockedIps.addSubnet(network, size, 'ipv4');
for (const [network, size] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) blockedIps.addSubnet(network, size, 'ipv6');
const globallyRoutedIpv6 = new BlockList();
globallyRoutedIpv6.addSubnet('2000::', 3, 'ipv6');

function isPublicIp(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedIps.check(address, 'ipv4');
  if (family === 6) return globallyRoutedIpv6.check(address, 'ipv6') && !blockedIps.check(address, 'ipv6');
  return false;
}

function assertValidWebhookUrl(rawUrl: string): URL {
  const invalid = () => new ValidationError('Informe uma URL HTTP ou HTTPS pública, sem credenciais, para o webhook.');
  let parsed: URL;
  try {
    parsed = new URL(assertNonEmpty(rawUrl, 'url'));
  } catch {
    throw invalid();
  }
  const host = parsed.hostname.replace(/^\[|\]$|\.$/g, '');
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.hash ||
      (isIP(host) ? !isPublicIp(host) : !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(host))) {
    throw invalid();
  }
  return parsed;
}

async function resolvePublicAddress(hostname: string): Promise<string> {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return host;
  const resolver = new Resolver({ timeout: 1250, tries: 1 });
  const responses = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
  const addresses = responses.flatMap((response) => {
    if (response.status === 'fulfilled') return response.value;
    const code = (response.reason as NodeJS.ErrnoException).code;
    if (code === 'ENODATA' || code === 'ENOTFOUND') return [];
    throw new Error('Não foi possível validar o endereço DNS do webhook.');
  });
  if (!addresses.length || addresses.some((address) => !isPublicIp(address))) {
    throw new ValidationError('O DNS do webhook precisa resolver exclusivamente para endereços públicos.');
  }
  return addresses[0]!;
}

const defaultTransport: WebhookTransport = async ({ url, payloadJson, signature, eventType }) => {
  const target = assertValidWebhookUrl(url);
  const address = await resolvePublicAddress(target.hostname);
  const family = isIP(address);
  return new Promise((resolve, reject) => {
    const transport = target.protocol === 'https:' ? https : http;
    // Mantém Host e validação TLS da URL original, com a conexão presa ao IP validado.
    const request = transport.request(target, {
      method: 'POST',
      agent: false,
      family,
      lookup: (_hostname, _options, callback) => callback(null, address, family),
      signal: AbortSignal.timeout(3000),
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payloadJson),
        'X-Agency-Signature': signature,
        'X-Agency-Event': eventType,
      },
    }, (response) => {
      const status = response.statusCode ?? 0;
      resolve({ ok: status >= 200 && status < 300, status, body: `HTTP ${status}` });
      // Nenhum redirecionamento é seguido e o conteúdo remoto não é armazenado.
      response.destroy();
    });
    request.on('error', reject);
    request.end(payloadJson);
  });
};

export function signWebhookPayload(secret: string, payloadJson: string): string {
  const hex = crypto.createHmac('sha256', secret).update(payloadJson).digest('hex');
  return `sha256=${hex}`;
}

export class WebhooksService {
  private readonly db: DatabaseSync;
  private transport: WebhookTransport;
  private readonly pending = new Set<Promise<unknown>>();

  constructor(db: DatabaseSync, transport: WebhookTransport = defaultTransport) {
    this.db = db;
    this.transport = transport;
  }

  setTransport(transport: WebhookTransport): void {
    this.transport = transport;
  }

  async flush(): Promise<void> {
    if (this.pending.size === 0) return;
    await Promise.allSettled(Array.from(this.pending));
  }

  createWebhook(ctx: RequestContext, input: CreateWebhookInput): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    const name = assertNonEmpty(input.name, 'name');
    const url = assertValidWebhookUrl(input.url).toString();
    if (!Array.isArray(input.events) || input.events.length === 0) {
      throw new ValidationError('Webhook precisa assinar ao menos 1 evento');
    }
    const events = input.events.map((e) => String(e).trim()).filter(Boolean);
    if (events.length === 0) {
      throw new ValidationError('Lista de eventos inválida');
    }
    const secret =
      input.secret?.trim() || `whsec_${crypto.randomBytes(16).toString('hex')}`;
    const active = input.active === false ? 0 : 1;

    const res = this.db
      .prepare(
        `INSERT INTO webhooks (name, url, secret, events_json, active, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(name, url, secret, JSON.stringify(events), active, ctx.user.id, nowIso());

    const created = this.getWebhookById(Number(res.lastInsertRowid), true);
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'WEBHOOK_CREATE',
      entityType: 'webhook',
      entityId: Number(created.id),
      after: { id: created.id, name, destination_origin: new URL(url).origin, events, active },
    });
    return created;
  }

  getWebhookById(id: number, includeSecret = false): Record<string, unknown> {
    const row = this.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new NotFoundError('Webhook', id);
    const secret = String(row.secret);
    const out: Record<string, unknown> = {
      id: Number(row.id),
      name: String(row.name),
      url: String(row.url),
      events: JSON.parse(String(row.events_json)) as string[],
      active: Number(row.active),
      secret_preview: `${secret.slice(0, 8)}...${secret.slice(-4)}`,
      created_by: Number(row.created_by),
      created_at: String(row.created_at),
    };
    if (includeSecret) {
      out.secret = secret;
    }
    return out;
  }

  listWebhooks(ctx: RequestContext): Record<string, unknown>[] {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    const rows = this.db.prepare('SELECT id FROM webhooks ORDER BY id DESC').all() as { id: number }[];
    return rows.map((r) => this.getWebhookById(r.id, false));
  }

  updateWebhook(
    ctx: RequestContext,
    id: number,
    updates: Partial<CreateWebhookInput>,
  ): Record<string, unknown> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    const row = this.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new NotFoundError('Webhook', id);

    const name = updates.name !== undefined ? assertNonEmpty(updates.name, 'name') : String(row.name);
    const url = updates.url !== undefined ? assertValidWebhookUrl(updates.url).toString() : String(row.url);
    const eventsJson =
      updates.events !== undefined
        ? JSON.stringify(updates.events.map((e) => String(e).trim()).filter(Boolean))
        : String(row.events_json);
    const active = updates.active !== undefined ? (updates.active ? 1 : 0) : Number(row.active);

    this.db
      .prepare('UPDATE webhooks SET name = ?, url = ?, events_json = ?, active = ? WHERE id = ?')
      .run(name, url, eventsJson, active, id);

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'WEBHOOK_UPDATE',
      entityType: 'webhook',
      entityId: id,
      after: { name, active },
    });
    return this.getWebhookById(id, false);
  }

  deleteWebhook(ctx: RequestContext, id: number): { deleted: boolean; id: number } {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    const res = this.db.prepare('DELETE FROM webhooks WHERE id = ?').run(id);
    if (res.changes === 0) throw new NotFoundError('Webhook', id);
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'WEBHOOK_DELETE',
      entityType: 'webhook',
      entityId: id,
    });
    return { deleted: true, id };
  }

  listDeliveries(ctx: RequestContext, webhookId: number): Record<string, unknown>[] {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    this.getWebhookById(webhookId);
    return this.db
      .prepare('SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id DESC LIMIT 50')
      .all(webhookId) as Record<string, unknown>[];
  }

  private enqueue(
    hook: { id: number; secret: string },
    eventType: string,
    payloadJson: string,
  ): number {
    const signature = signWebhookPayload(hook.secret, payloadJson);
    const now = nowIso();
    return Number(this.db.prepare(
      `INSERT INTO webhook_deliveries
       (webhook_id, event_type, payload_json, signature, status, attempt_count, max_attempts, next_retry_at, created_at)
       VALUES (?, ?, ?, ?, 'falha', 0, 4, ?, ?)`,
    ).run(hook.id, eventType, payloadJson, signature, now, now).lastInsertRowid);
  }

  private async attempt(id: number, test = false): Promise<Record<string, unknown> | undefined> {
    const now = nowIso();
    const lease = new Date(Date.now() + 60_000).toISOString();
    const claimed = this.db.prepare(
      `UPDATE webhook_deliveries SET next_retry_at = ?
       WHERE id = ? AND status = 'falha' AND next_retry_at <= ? AND attempt_count < max_attempts
         AND (? = 1 OR EXISTS(SELECT 1 FROM webhooks w WHERE w.id = webhook_id AND w.active = 1))`,
    ).run(lease, id, now, test ? 1 : 0);
    if (!claimed.changes) return undefined;
    const delivery = this.db.prepare(
      `SELECT d.*, w.url FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE d.id = ?`,
    ).get(id);
    if (!delivery) return undefined;
    let status: 'sucesso' | 'falha' = 'falha';
    let httpStatus: number | null = null;
    let snippet: string;

    try {
      const resp = await this.transport({
        url: assertValidWebhookUrl(String(delivery.url)).toString(),
        payloadJson: String(delivery.payload_json),
        signature: String(delivery.signature),
        eventType: String(delivery.event_type),
      });
      httpStatus = resp.status;
      status = resp.ok ? 'sucesso' : 'falha';
      snippet = (resp.body ?? '').slice(0, 500);
    } catch (err) {
      snippet = err instanceof ValidationError ? err.message : 'Falha de rede ou timeout no webhook.';
    }

    const attemptCount = Number(delivery.attempt_count) + 1;
    const backoff = [60_000, 300_000, 900_000];
    const delay = backoff[attemptCount - 1] ?? backoff[2]!;
    const next = status === 'falha' && attemptCount < Number(delivery.max_attempts)
      ? new Date(Date.now() + delay).toISOString() : null;
    this.db.prepare(
      `UPDATE webhook_deliveries
       SET status = ?, http_status = ?, response_snippet = ?, attempt_count = ?, next_retry_at = ?
       WHERE id = ? AND next_retry_at = ?`,
    ).run(status, httpStatus, snippet || null, attemptCount, next, id, lease);
    return this.db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(id);
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    const tracked = promise.finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
    return tracked;
  }

  async processRetries(ctx?: RequestContext): Promise<{ processed: number; succeeded: number }> {
    if (ctx) assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    const rows = this.db.prepare(
      `SELECT d.id FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
       WHERE w.active = 1 AND d.status = 'falha' AND d.next_retry_at <= ? AND d.attempt_count < d.max_attempts
       ORDER BY d.next_retry_at, d.id LIMIT 20`,
    ).all(nowIso());
    const results = await Promise.all(rows.map((row) => this.track(this.attempt(Number(row.id)))));
    return { processed: results.filter(Boolean).length, succeeded: results.filter((result) => result?.status === 'sucesso').length };
  }

  triggerEvent(eventType: string, data: Record<string, unknown>): void {
    const hooks = this.db
      .prepare('SELECT id, url, secret, events_json FROM webhooks WHERE active = 1')
      .all() as Array<{ id: number; url: string; secret: string; events_json: string }>;

    const matched = hooks.filter((h) => {
      try {
        const list = JSON.parse(h.events_json) as string[];
        return list.includes(eventType) || list.includes('*');
      } catch {
        return false;
      }
    });
    if (matched.length === 0) return;

    const payloadJson = JSON.stringify({
      id: crypto.randomUUID(),
      event: eventType,
      timestamp: nowIso(),
      data,
    });

    for (const hook of matched) {
      const id = this.enqueue(hook, eventType, payloadJson);
      // Chamadas síncronas de domínio podem enfileirar dentro da transação do negócio.
      void this.track(Promise.resolve().then(() => this.attempt(id))).catch(() => {});
    }
  }

  async testWebhook(ctx: RequestContext, webhookId: number): Promise<Record<string, unknown>> {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    const row = this.db
      .prepare('SELECT id, url, secret FROM webhooks WHERE id = ?')
      .get(webhookId) as { id: number; url: string; secret: string } | undefined;
    if (!row) throw new NotFoundError('Webhook', webhookId);

    const payloadJson = JSON.stringify({
      id: crypto.randomUUID(),
      event: 'webhook.test',
      timestamp: nowIso(),
      data: { webhook_id: webhookId, triggered_by: ctx.user.email },
    });
    const id = this.enqueue(row, 'webhook.test', payloadJson);
    return (await this.track(this.attempt(id, true))) ?? { id };
  }
}
