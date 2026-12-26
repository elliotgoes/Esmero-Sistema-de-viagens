import type { AgencyApp } from '../app.ts';
import { ValidationError } from '../errors.ts';
import { RawHttpResponse, SseStreamResponse } from '../http_transport.ts';
import { parseIntParam, requireCtx, type AddRoute } from './shared.ts';

export function registerTeamTalkRoutes(app: AgencyApp, add: AddRoute): void {
  // Diretório de colegas ativos (disponível para qualquer usuário autenticado iniciar conversas)
  add('GET', '/api/teamtalk/directory', (req) => app.teamtalk.listDirectory(requireCtx(req)));

  // Conversas & Inbox estilo Linear
  add('GET', '/api/teamtalk/conversations', (req) =>
    app.teamtalk.listConversations(requireCtx(req), {
      kind: req.query.get('kind') ?? undefined,
      status: req.query.get('status') ?? undefined,
      priority: req.query.get('priority') ?? undefined,
      favorite: req.query.get('favorite') === 'true' || req.query.get('favorite') === '1',
      q: req.query.get('q') ?? undefined,
    }),
  );
  add('POST', '/api/teamtalk/conversations', (req) =>
    app.teamtalk.createConversation(requireCtx(req), req.body as never),
  );
  add('POST', '/api/teamtalk/conversations/:id/participants', (req, p) =>
    app.teamtalk.addParticipant(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      Number(req.body.user_id),
    ),
  );
  add('PATCH', '/api/teamtalk/conversations/:id/inbox', (req, p) =>
    app.teamtalk.updateInboxPreferences(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      req.body as never,
    ),
  );
  add('POST', '/api/teamtalk/conversations/:id/read', (req, p) =>
    app.teamtalk.markConversationRead(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      req.body.up_to_message_id ? Number(req.body.up_to_message_id) : undefined,
    ),
  );

  // Mensagens (texto, citação e cartão de contato)
  add('GET', '/api/teamtalk/conversations/:id/messages', (req, p) =>
    app.teamtalk.listMessages(requireCtx(req), parseIntParam(p.id, 'id'), {
      beforeId: req.query.get('before_id') ? Number(req.query.get('before_id')) : undefined,
      limit: req.query.get('limit') ? Number(req.query.get('limit')) : undefined,
    }),
  );
  add('POST', '/api/teamtalk/conversations/:id/messages', (req, p) =>
    app.teamtalk.sendMessage(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('DELETE', '/api/teamtalk/messages/:id', (req, p) =>
    app.teamtalk.deleteMessage(requireCtx(req), parseIntParam(p.id, 'id')),
  );

  // Anexos PDF validados no servidor + download autenticado por participante
  add('POST', '/api/teamtalk/conversations/:id/attachments', (req, p) => {
    const ctx = requireCtx(req);
    const convId = parseIntParam(p.id, 'id');
    if (req.rawBody && req.rawBody.byteLength > 0) {
      const rawFileName =
        req.query.get('filename') ??
        (typeof req.headers?.['x-file-name'] === 'string'
          ? decodeURIComponent(req.headers['x-file-name'])
          : 'documento.pdf');
      const rawCaption =
        typeof req.headers?.['x-caption'] === 'string'
          ? decodeURIComponent(req.headers['x-caption'])
          : (req.query.get('caption') ?? undefined);
      const replyToId = req.query.get('reply_to_id') ? Number(req.query.get('reply_to_id')) : undefined;
      return app.teamtalk.sendPdfAttachment(ctx, convId, {
        fileName: rawFileName,
        content: req.rawBody,
        caption: rawCaption,
        replyToId,
      });
    }
    const fileName = typeof req.body.file_name === 'string' ? req.body.file_name : '';
    const base64 = typeof req.body.content_base64 === 'string' ? req.body.content_base64 : '';
    if (!fileName || !base64) {
      throw new ValidationError('Arquivo não aceito: somente documentos PDF são permitidos.');
    }
    const content = Buffer.from(base64, 'base64');
    return app.teamtalk.sendPdfAttachment(ctx, convId, {
      fileName,
      content,
      caption: typeof req.body.caption === 'string' ? req.body.caption : undefined,
      replyToId: req.body.reply_to_id ? Number(req.body.reply_to_id) : undefined,
    });
  });

  add('GET', '/api/teamtalk/attachments/:id', (req, p) => {
    const file = app.teamtalk.downloadAttachment(requireCtx(req), parseIntParam(p.id, 'id'));
    const disposition = req.query.get('inline') === '1' ? 'inline' : 'attachment';
    return new RawHttpResponse(file.content, file.mime_type, 200, {
      'Content-Disposition': `${disposition}; filename="${file.file_name.replace(/"/g, '')}"`,
    });
  });

  // Enquetes interativas
  add('POST', '/api/teamtalk/conversations/:id/polls', (req, p) =>
    app.teamtalk.createPoll(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('POST', '/api/teamtalk/polls/:id/vote', (req, p) =>
    app.teamtalk.votePoll(requireCtx(req), parseIntParam(p.id, 'id'), Number(req.body.option_id)),
  );
  add('POST', '/api/teamtalk/polls/:id/close', (req, p) =>
    app.teamtalk.closePoll(requireCtx(req), parseIntParam(p.id, 'id')),
  );

  // Grupos de Liberação (estilo TeamTalk /admin)
  add('GET', '/api/access-groups', (req) => app.teamtalk.listAccessGroups(requireCtx(req)));
  add('POST', '/api/access-groups', (req) =>
    app.teamtalk.createAccessGroup(requireCtx(req), req.body as never),
  );
  add('PATCH', '/api/access-groups/:id', (req, p) =>
    app.teamtalk.updateAccessGroupMembers(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );

  // Notificações & Push Subscriptions
  add('GET', '/api/notifications', (req) =>
    app.teamtalk.listNotifications(
      requireCtx(req),
      req.query.get('limit') ? Number(req.query.get('limit')) : undefined,
    ),
  );
  add('POST', '/api/notifications/read', (req) =>
    app.teamtalk.markNotificationsRead(
      requireCtx(req),
      req.body.notification_id ? Number(req.body.notification_id) : undefined,
    ),
  );
  add('POST', '/api/notifications/push-subscribe', (req) =>
    app.teamtalk.savePushSubscription(requireCtx(req), req.body as never),
  );

  // Tempo Real (Server-Sent Events autenticado)
  add('GET', '/api/teamtalk/stream', (req) => {
    const ctx = requireCtx(req);
    return new SseStreamResponse((rawReq, res, baseHeaders) => {
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ user_id: ctx.user.id })}\n\n`);

      const unsubscribe = app.teamtalk.subscribe(ctx.user.id, (event) => {
        if (res.writableEnded) return;
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      });

      const heartbeat = setInterval(() => {
        if (res.writableEnded) return;
        res.write(': keepalive\n\n');
      }, 25_000);
      heartbeat.unref();

      const cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };
      rawReq.once('close', cleanup);
      res.once('close', cleanup);
    });
  });
}
