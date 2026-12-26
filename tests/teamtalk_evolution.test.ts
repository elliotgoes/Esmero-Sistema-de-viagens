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
let gerenteToken = '';
let consultorToken = '';
let financeiroToken = '';
let adminId = 0;
let gerenteId = 0;
let consultorId = 0;
let financeiroId = 0;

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

describe('TeamTalk Evolution (Chat, Inbox Linear, PDF, Enquetes, Grupos, Reset, SSE & PWA)', () => {
  before(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const a = await jsonData<{ token: string; user: { id: number } }>('POST', '/api/auth/login', {
      email: 'admin@agencia.local',
      password: TEST_DEMO_PASSWORD,
    }, '');
    adminToken = a.token; adminId = a.user.id;

    for (const [name, email, role] of [
      ['Gerente Operacional', 'gerente@example.test', 'gerente'],
      ['Consultor Viagens', 'consultor@example.test', 'consultor'],
      ['Analista Financeiro', 'financeiro@example.test', 'financeiro'],
    ] as const) {
      await jsonData('POST', '/api/users', { name, email, role, password: TEST_DEMO_PASSWORD }, adminToken);
    }

    const g = await jsonData<{ token: string; user: { id: number } }>('POST', '/api/auth/login', {
      email: 'gerente@example.test',
      password: TEST_DEMO_PASSWORD,
    }, '');
    const c = await jsonData<{ token: string; user: { id: number } }>('POST', '/api/auth/login', {
      email: 'consultor@example.test',
      password: TEST_DEMO_PASSWORD,
    }, '');
    const f = await jsonData<{ token: string; user: { id: number } }>('POST', '/api/auth/login', {
      email: 'financeiro@example.test',
      password: TEST_DEMO_PASSWORD,
    }, '');

    gerenteToken = g.token; gerenteId = g.user.id;
    consultorToken = c.token; consultorId = c.user.id;
    financeiroToken = f.token; financeiroId = f.user.id;
  });

  after(async () => {
    await app.webhooks.flush();
    app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('garante participação estrita (até Admin fora recebe 403), Inbox privada estilo Linear e leitura efetiva', async () => {
    // Conversa direta entre consultor e gerente (Admin NÃO participa)
    const conv = await jsonData<{ id: number; kind: string }>('POST', '/api/teamtalk/conversations', {
      kind: 'direct',
      participant_ids: [gerenteId],
    }, consultorToken);
    assert.equal(conv.kind, 'direct');

    // Deduplicação de conversa direta 1:1
    const sameConv = await jsonData<{ id: number }>('POST', '/api/teamtalk/conversations', {
      kind: 'direct',
      participant_ids: [consultorId],
    }, gerenteToken);
    assert.equal(sameConv.id, conv.id);

    // Consultor envia mensagem
    const msg = await jsonData<{ id: number; body: string }>('POST', `/api/teamtalk/conversations/${conv.id}/messages`, {
      body: 'Confirmar hotel VIP do cliente antes das 18h.',
    }, consultorToken);
    assert.equal(msg.body, 'Confirmar hotel VIP do cliente antes das 18h.');

    // Admin NÃO participa -> 403 ao tentar ler mensagens ou atualizar inbox
    const adminRead = await api('GET', `/api/teamtalk/conversations/${conv.id}/messages`, undefined, adminToken);
    assert.equal(adminRead.status, 403);
    const adminInbox = await api('PATCH', `/api/teamtalk/conversations/${conv.id}/inbox`, { inbox_priority: 'alta' }, adminToken);
    assert.equal(adminInbox.status, 403);

    // Inbox Linear privada: gerente muda prioridade/status/favorito sem afetar consultor
    await jsonData('PATCH', `/api/teamtalk/conversations/${conv.id}/inbox`, {
      inbox_status: 'em_andamento',
      inbox_priority: 'urgente',
      is_favorite: true,
    }, gerenteToken);

    const gerenteConvs = await jsonData<Array<{ id: number; inbox_status: string; inbox_priority: string; is_favorite: boolean; unread_count: number }>>(
      'GET', '/api/teamtalk/conversations', undefined, gerenteToken,
    );
    const consultorConvs = await jsonData<Array<{ id: number; inbox_status: string; inbox_priority: string; is_favorite: boolean }>>(
      'GET', '/api/teamtalk/conversations', undefined, consultorToken,
    );

    const gEntry = gerenteConvs.find((x) => x.id === conv.id)!;
    const cEntry = consultorConvs.find((x) => x.id === conv.id)!;
    assert.equal(gEntry.inbox_status, 'em_andamento');
    assert.equal(gEntry.inbox_priority, 'urgente');
    assert.equal(gEntry.is_favorite, true);
    assert.equal(gEntry.unread_count, 1);
    assert.equal(cEntry.inbox_status, 'aberta');
    assert.equal(cEntry.inbox_priority, 'normal');
    assert.equal(cEntry.is_favorite, false);

    // Gerente marca como lida -> leitura efetiva aparece para consultor
    const readRes = await jsonData<{ marked_count: number }>('POST', `/api/teamtalk/conversations/${conv.id}/read`, {}, gerenteToken);
    assert.ok(readRes.marked_count >= 1);

    const msgsAfterRead = await jsonData<Array<{ id: number; read_by: Array<{ user_id: number }> }>>(
      'GET', `/api/teamtalk/conversations/${conv.id}/messages`, undefined, consultorToken,
    );
    const targetMsg = msgsAfterRead.find((m) => m.id === msg.id)!;
    assert.ok(targetMsg.read_by.some((r) => r.user_id === gerenteId));
  });

  it('valida conteúdo real %PDF- no upload, rejeita não-PDF e protege download por participação', async () => {
    const conv = await jsonData<{ id: number }>('POST', '/api/teamtalk/conversations', {
      kind: 'group',
      title: 'Documentação de Embarque',
      participant_ids: [consultorId, gerenteId],
    }, consultorToken);

    // Tentativa com PNG falsificado como .pdf -> rejeitada com mensagem padrão TeamTalk
    const fakePdf = Buffer.from('\x89PNG\r\n\x1a\nconteudo-falso', 'latin1');
    const badRes = await fetch(`${base}/api/teamtalk/conversations/${conv.id}/attachments?filename=voucher.pdf`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${consultorToken}`, 'Content-Type': 'application/pdf' },
      body: fakePdf,
    });
    assert.equal(badRes.status, 400);
    const badJson = (await badRes.json()) as { error: { message: string } };
    assert.match(badJson.error.message, /somente documentos PDF/i);

    // Tentativa com extensão .txt -> rejeitada
    const txtRes = await fetch(`${base}/api/teamtalk/conversations/${conv.id}/attachments?filename=nota.txt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${consultorToken}`, 'Content-Type': 'text/plain' },
      body: Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF'),
    });
    assert.equal(txtRes.status, 400);

    // PDF válido -> aceito e auditado
    const realPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
    const okRes = await fetch(`${base}/api/teamtalk/conversations/${conv.id}/attachments?filename=voucher-final.pdf`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${consultorToken}`, 'Content-Type': 'application/pdf' },
      body: realPdf,
    });
    assert.equal(okRes.status, 201);
    const uploaded = ((await okRes.json()) as { data: { attachment: { id: number; file_name: string } } }).data;
    assert.equal(uploaded.attachment.file_name, 'voucher-final.pdf');

    // Admin fora da conversa recebe 403 ao tentar baixar o PDF
    const blockedDl = await api('GET', `/api/teamtalk/attachments/${uploaded.attachment.id}`, undefined, adminToken);
    assert.equal(blockedDl.status, 403);

    // Participante baixa o PDF autenticado com conteúdo idêntico
    const okDl = await api('GET', `/api/teamtalk/attachments/${uploaded.attachment.id}`, undefined, gerenteToken);
    assert.equal(okDl.status, 200);
    assert.equal(okDl.headers.get('content-type'), 'application/pdf');
    assert.deepEqual(Buffer.from(await okDl.arrayBuffer()), realPdf);

    // Auditoria registrou upload e download
    const auditLogs = await jsonData<Array<{ action: string }>>('GET', '/api/audit-logs?entity_type=chat_attachment', undefined, adminToken);
    assert.ok(auditLogs.some((l) => l.action === 'CHAT_PDF_UPLOAD'));
    assert.ok(auditLogs.some((l) => l.action === 'CHAT_PDF_DOWNLOAD'));
  });

  it('suporta enquetes interativas, cartões de contato, grupos de liberação e SSE em tempo real', async () => {
    // Grupo de liberação -> canal comunitário
    const group = await jsonData<{ id: number; members: Array<{ id: number }> }>('POST', '/api/access-groups', {
      name: 'Plantão Operacional',
      description: 'Equipe de plantão 24h',
      member_ids: [consultorId, gerenteId],
    }, adminToken);
    assert.equal(group.members.length, 2);

    const community = await jsonData<{ id: number; participants: Array<{ id: number }> }>('POST', '/api/teamtalk/conversations', {
      kind: 'community',
      title: 'Canal Plantão',
      access_group_id: group.id,
    }, adminToken);
    assert.ok(community.participants.some((p) => p.id === consultorId));
    assert.ok(community.participants.some((p) => p.id === gerenteId));

    // Enquete: criar, votar, trocar voto e encerrar
    const pollMsg = await jsonData<{ poll: { id: number; options: Array<{ id: number }> } }>(
      'POST', `/api/teamtalk/conversations/${community.id}/polls`, {
        question: 'Qual companhia aérea priorizar?',
        options: ['LATAM', 'Azul', 'GOL'],
        allow_multiple: false,
      }, adminToken,
    );
    const pollId = pollMsg.poll.id;
    const opt1 = pollMsg.poll.options[0]!.id;
    const opt2 = pollMsg.poll.options[1]!.id;

    const afterVote1 = await jsonData<{ poll: { total_votes: number; options: Array<{ id: number; votes_count: number }> } }>(
      'POST', `/api/teamtalk/polls/${pollId}/vote`, { option_id: opt1 }, consultorToken,
    );
    assert.equal(afterVote1.poll.total_votes, 1);

    const afterSwap = await jsonData<{ poll: { total_votes: number; options: Array<{ id: number; votes_count: number }> } }>(
      'POST', `/api/teamtalk/polls/${pollId}/vote`, { option_id: opt2 }, consultorToken,
    );
    assert.equal(afterSwap.poll.total_votes, 1);
    assert.equal(afterSwap.poll.options.find((o) => o.id === opt2)?.votes_count, 1);

    await jsonData('POST', `/api/teamtalk/polls/${pollId}/close`, {}, adminToken);
    const closedVote = await api('POST', `/api/teamtalk/polls/${pollId}/vote`, { option_id: opt1 }, gerenteToken);
    assert.equal(closedVote.status, 400);

    // Cartão de contato
    const contactMsg = await jsonData<{ contact: { title: string; entity_type: string } }>(
      'POST', `/api/teamtalk/conversations/${community.id}/messages`, {
        contact: { entity_type: 'user', entity_id: consultorId },
      }, adminToken,
    );
    assert.equal(contactMsg.contact.entity_type, 'user');

    // SSE tempo real autenticado
    const unauthStream = await api('GET', '/api/teamtalk/stream', undefined, '');
    assert.equal(unauthStream.status, 401);

    const ctrl = new AbortController();
    const streamRes = await fetch(`${base}/api/teamtalk/stream`, {
      headers: { Authorization: `Bearer ${consultorToken}` },
      signal: ctrl.signal,
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') ?? '', /text\/event-stream/);

    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = decoder.decode((await reader.read()).value);
    assert.match(firstChunk, /event: connected/);

    // Admin envia mensagem e consultor recebe imediatamente no stream SSE
    const sendPromise = jsonData('POST', `/api/teamtalk/conversations/${community.id}/messages`, {
      body: 'Evento em tempo real SSE!',
    }, adminToken);
    let collected = '';
    while (!collected.includes('Evento em tempo real SSE!')) {
      const part = await reader.read();
      if (part.done) break;
      collected += decoder.decode(part.value, { stream: true });
    }
    await sendPromise;
    assert.match(collected, /event: message\.created/);
    ctrl.abort();
    await reader.cancel().catch(() => {});

    // Notificações e Push Subscription
    const notifs = await jsonData<{ unread_count: number; items: Array<{ id: number }> }>(
      'GET', '/api/notifications', undefined, consultorToken,
    );
    assert.ok(notifs.unread_count >= 1);
    await jsonData('POST', '/api/notifications/read', {}, consultorToken);
    const afterRead = await jsonData<{ unread_count: number }>('GET', '/api/notifications', undefined, consultorToken);
    assert.equal(afterRead.unread_count, 0);

    const sub = await jsonData<{ subscribed: boolean }>('POST', '/api/notifications/push-subscribe', {
      endpoint: 'https://push.example.test/sub/12345',
    }, consultorToken);
    assert.equal(sub.subscribed, true);
  });

  it('permite reset administrativo de senha com troca obrigatória e serve assets PWA com segurança', async () => {
    // Admin reseta senha do financeiro -> obriga troca antes de operar
    const reset = await jsonData<{ must_change_password: boolean }>('POST', `/api/users/${financeiroId}/reset-password`, {
      temporary_password: 'TempReset2027',
    }, adminToken);
    assert.equal(reset.must_change_password, true);

    const tempLogin = await jsonData<{ token: string; user: { must_change_password: boolean } }>('POST', '/api/auth/login', {
      email: 'financeiro@example.test',
      password: 'TempReset2027',
    }, '');
    assert.equal(tempLogin.user.must_change_password, true);
    const blockedOp = await api('GET', '/api/teamtalk/conversations', undefined, tempLogin.token);
    assert.equal(blockedOp.status, 403);

    const changed = await jsonData<{ changed: boolean; token: string }>('PATCH', '/api/auth/password', {
      current_password: 'TempReset2027',
      new_password: TEST_DEMO_PASSWORD,
    }, tempLogin.token);
    assert.equal(changed.changed, true);
    const unlockedOp = await api('GET', '/api/teamtalk/conversations', undefined, changed.token);
    assert.equal(unlockedOp.status, 200);

    // Assets PWA e design tokens
    const manifest = await fetch(`${base}/manifest.webmanifest`);
    assert.equal(manifest.status, 200);
    assert.match(manifest.headers.get('content-type') ?? '', /manifest\+json/);
    const manifestJson = (await manifest.json()) as { short_name: string; theme_color: string };
    assert.equal(manifestJson.short_name, 'Agência');
    assert.equal(manifestJson.theme_color, '#161d26');

    const sw = await fetch(`${base}/sw.js`);
    assert.equal(sw.status, 200);
    assert.equal(sw.headers.get('service-worker-allowed'), '/');

    const tokens = await fetch(`${base}/design-tokens.json`);
    assert.equal(tokens.status, 200);

    const icon192 = await fetch(`${base}/icons/icon-192.png`);
    assert.equal(icon192.status, 200);
    assert.equal(icon192.headers.get('content-type'), 'image/png');

    const trav = await fetch(`${base}/icons/..%2fpackage.json`);
    assert.equal(trav.status, 403);

    void adminId;
    void financeiroToken;
  });
});
