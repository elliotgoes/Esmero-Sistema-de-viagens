import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from '../audit.ts';
import { runInTransaction } from '../database.ts';
import { ForbiddenError, NotFoundError, ValidationError } from '../errors.ts';
import { MAX_PDF_UPLOAD_BYTES } from '../http_transport.ts';
import { assertRole } from '../security.ts';
import { Roles, type RequestContext } from '../types.ts';
import { assertNonEmpty, nowIso } from '../validators.ts';

export type ConversationKind = 'direct' | 'group' | 'community' | 'booking' | 'quote';
export type InboxStatus = 'aberta' | 'em_andamento' | 'aguardando' | 'resolvida';
export type InboxPriority = 'baixa' | 'normal' | 'alta' | 'urgente';

const VALID_KINDS = new Set<string>(['direct', 'group', 'community', 'booking', 'quote']);
const VALID_INBOX_STATUSES = new Set<string>(['aberta', 'em_andamento', 'aguardando', 'resolvida']);
const VALID_INBOX_PRIORITIES = new Set<string>(['baixa', 'normal', 'alta', 'urgente']);

export interface RealtimeEvent {
  type: 'message.created' | 'message.deleted' | 'conversation.read' | 'poll.updated' | 'notification.created';
  conversation_id?: number;
  payload: Record<string, unknown>;
  timestamp: string;
}

type RealtimeListener = (event: RealtimeEvent) => void;

export interface ContactCardPayload {
  entity_type: 'user' | 'customer' | 'booking';
  entity_id: number;
  title: string;
  subtitle: string;
  detail?: string;
  link_hash: string;
}

export interface DirectoryUser {
  id: number;
  name: string;
  email: string;
  role: string;
}

export interface ConversationSummary {
  id: number;
  kind: ConversationKind;
  title: string;
  description: string | null;
  booking_id: number | null;
  booking_code: string | null;
  quote_id: number | null;
  quote_code: string | null;
  customer_id: number | null;
  access_group_id: number | null;
  archived: boolean;
  last_message_at: string;
  last_message_preview: string;
  last_message_sender: string | null;
  unread_count: number;
  inbox_status: InboxStatus;
  inbox_priority: InboxPriority;
  is_favorite: boolean;
  muted: boolean;
  my_role: 'owner' | 'member';
  participants: Array<{ id: number; name: string; email: string; role: string; chat_role: string }>;
}

export interface PollOptionDto {
  id: number;
  option_text: string;
  position: number;
  votes_count: number;
  percentage: number;
  voted_by_me: boolean;
  voters: Array<{ user_id: number; name: string }>;
}

export interface PollDto {
  id: number;
  question: string;
  allow_multiple: boolean;
  closed: boolean;
  closed_at: string | null;
  total_votes: number;
  options: PollOptionDto[];
}

export interface MessageDto {
  id: number;
  conversation_id: number;
  sender_id: number;
  sender_name: string;
  sender_role: string;
  message_type: 'text' | 'pdf' | 'contact' | 'poll' | 'system';
  body: string;
  deleted: boolean;
  created_at: string;
  reply_to: { id: number; sender_name: string; preview: string } | null;
  attachment: { id: number; file_name: string; size_bytes: number; mime_type: string } | null;
  contact: ContactCardPayload | null;
  poll: PollDto | null;
  read_by: Array<{ user_id: number; name: string; read_at: string }>;
}

function sanitizePdfFilename(rawName: string): string {
  const base = rawName.replace(/\\/g, '/').split('/').pop() ?? 'documento.pdf';
  const clean = base.replace(/[^\p{L}\p{N}._() -]/gu, '_').trim();
  if (!clean) return 'documento.pdf';
  return clean.slice(0, 140);
}

export function validatePdfFile(fileName: string, buffer: Buffer): { fileName: string; sha256: string } {
  const safeName = sanitizePdfFilename(fileName);
  if (!safeName.toLowerCase().endsWith('.pdf')) {
    throw new ValidationError('Arquivo não aceito: somente documentos PDF são permitidos.');
  }
  if (buffer.byteLength < 16) {
    throw new ValidationError('Arquivo não aceito: somente documentos PDF são permitidos.');
  }
  if (buffer.byteLength > MAX_PDF_UPLOAD_BYTES) {
    throw new ValidationError('O arquivo PDF excede o limite máximo de 5 MB.');
  }
  const magic = buffer.subarray(0, 5).toString('ascii');
  if (magic !== '%PDF-') {
    throw new ValidationError('Arquivo não aceito: somente documentos PDF são permitidos.');
  }
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return { fileName: safeName, sha256 };
}

export class TeamTalkService {
  private readonly db: DatabaseSync;
  private readonly listeners = new Map<number, Set<RealtimeListener>>();

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  subscribe(userId: number, listener: RealtimeListener): () => void {
    let set = this.listeners.get(userId);
    if (!set) {
      set = new Set<RealtimeListener>();
      this.listeners.set(userId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(userId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(userId);
    };
  }

  closeAllStreams(): void {
    this.listeners.clear();
  }

  private emitToUsers(userIds: Iterable<number>, event: RealtimeEvent): void {
    for (const userId of userIds) {
      const set = this.listeners.get(userId);
      if (!set) continue;
      for (const listener of set) {
        try {
          listener(event);
        } catch {
          // Listener cleanup happens on response close.
        }
      }
    }
  }

  private getParticipantIds(conversationId: number): number[] {
    const rows = this.db
      .prepare('SELECT user_id FROM chat_participants WHERE conversation_id = ?')
      .all(conversationId) as Array<{ user_id: number }>;
    return rows.map((r) => Number(r.user_id));
  }

  private assertParticipant(conversationId: number, userId: number): {
    role: 'owner' | 'member';
    inbox_status: InboxStatus;
    inbox_priority: InboxPriority;
    is_favorite: number;
    muted: number;
  } {
    const conv = this.db
      .prepare('SELECT id FROM chat_conversations WHERE id = ?')
      .get(conversationId);
    if (!conv) {
      throw new NotFoundError('Conversa', conversationId);
    }
    const part = this.db
      .prepare(
        `SELECT role, inbox_status, inbox_priority, is_favorite, muted
         FROM chat_participants WHERE conversation_id = ? AND user_id = ?`,
      )
      .get(conversationId, userId) as
      | {
          role: 'owner' | 'member';
          inbox_status: InboxStatus;
          inbox_priority: InboxPriority;
          is_favorite: number;
          muted: number;
        }
      | undefined;
    if (!part) {
      throw new ForbiddenError('Você não participa desta conversa');
    }
    return part;
  }

  private pushNotification(
    userId: number,
    kind: string,
    title: string,
    body: string,
    linkHash: string | null,
  ): void {
    const createdAt = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO user_notifications (user_id, kind, title, body, link_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(userId, kind, title.slice(0, 140), body.slice(0, 260), linkHash, createdAt);
    this.emitToUsers([userId], {
      type: 'notification.created',
      payload: {
        id: Number(res.lastInsertRowid),
        kind,
        title: title.slice(0, 140),
        body: body.slice(0, 260),
        link_hash: linkHash,
        created_at: createdAt,
      },
      timestamp: createdAt,
    });
  }

  listDirectory(ctx: RequestContext): DirectoryUser[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, email, role FROM users
         WHERE active = 1 ORDER BY name ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows
      .map((r) => ({
        id: Number(r.id),
        name: String(r.name),
        email: String(r.email),
        role: String(r.role),
      }))
      .filter((u) => u.id > 0 || ctx.user.id > 0);
  }

  listConversations(
    ctx: RequestContext,
    filter: {
      kind?: string;
      status?: string;
      priority?: string;
      favorite?: boolean;
      q?: string;
    } = {},
  ): ConversationSummary[] {
    const clauses = ['cp.user_id = ?'];
    const params: Array<string | number> = [ctx.user.id];

    if (filter.kind && VALID_KINDS.has(filter.kind)) {
      clauses.push('c.kind = ?');
      params.push(filter.kind);
    }
    if (filter.status && VALID_INBOX_STATUSES.has(filter.status)) {
      clauses.push('cp.inbox_status = ?');
      params.push(filter.status);
    }
    if (filter.priority && VALID_INBOX_PRIORITIES.has(filter.priority)) {
      clauses.push('cp.inbox_priority = ?');
      params.push(filter.priority);
    }
    if (filter.favorite) {
      clauses.push('cp.is_favorite = 1');
    }

    const rows = this.db
      .prepare(
        `SELECT c.*, cp.role AS my_role, cp.inbox_status, cp.inbox_priority,
                cp.is_favorite, cp.muted, cp.last_read_message_id,
                b.code AS booking_code, q.code AS quote_code
         FROM chat_participants cp
         JOIN chat_conversations c ON c.id = cp.conversation_id
         LEFT JOIN bookings b ON b.id = c.booking_id
         LEFT JOIN quotes q ON q.id = c.quote_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY cp.is_favorite DESC, c.last_message_at DESC, c.id DESC`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    const qNorm = filter.q?.trim().toLowerCase() ?? '';
    const summaries: ConversationSummary[] = [];

    for (const row of rows) {
      const convId = Number(row.id);
      const participants = this.db
        .prepare(
          `SELECT u.id, u.name, u.email, u.role, cp.role AS chat_role
           FROM chat_participants cp
           JOIN users u ON u.id = cp.user_id
           WHERE cp.conversation_id = ?
           ORDER BY u.name ASC`,
        )
        .all(convId) as Array<{ id: number; name: string; email: string; role: string; chat_role: string }>;

      let displayTitle = String(row.title);
      if (row.kind === 'direct') {
        const other = participants.find((p) => Number(p.id) !== ctx.user.id);
        if (other) displayTitle = other.name;
      }

      const lastMsg = this.db
        .prepare(
          `SELECT m.message_type, m.body, m.deleted_at, u.name AS sender_name,
                  a.file_name AS pdf_name, p.question AS poll_question
           FROM chat_messages m
           JOIN users u ON u.id = m.sender_id
           LEFT JOIN chat_attachments a ON a.message_id = m.id
           LEFT JOIN chat_polls p ON p.message_id = m.id
           WHERE m.conversation_id = ?
           ORDER BY m.id DESC LIMIT 1`,
        )
        .get(convId) as Record<string, unknown> | undefined;

      let preview = 'Sem mensagens ainda';
      let lastSender: string | null = null;
      if (lastMsg) {
        lastSender = String(lastMsg.sender_name);
        if (lastMsg.deleted_at) {
          preview = 'Mensagem apagada';
        } else if (lastMsg.message_type === 'pdf') {
          preview = `PDF: ${String(lastMsg.pdf_name ?? 'documento.pdf')}`;
        } else if (lastMsg.message_type === 'poll') {
          preview = `Enquete: ${String(lastMsg.poll_question ?? '')}`;
        } else if (lastMsg.message_type === 'contact') {
          preview = `Contato compartilhado`;
        } else {
          preview = String(lastMsg.body ?? '');
        }
      }

      const unreadRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM chat_messages
           WHERE conversation_id = ? AND id > ? AND sender_id <> ? AND deleted_at IS NULL`,
        )
        .get(convId, Number(row.last_read_message_id ?? 0), ctx.user.id) as { cnt: number };

      if (qNorm) {
        const haystack = `${displayTitle} ${String(row.description ?? '')} ${preview} ${String(row.booking_code ?? '')} ${String(row.quote_code ?? '')}`.toLowerCase();
        if (!haystack.includes(qNorm)) continue;
      }

      summaries.push({
        id: convId,
        kind: String(row.kind) as ConversationKind,
        title: displayTitle,
        description: row.description ? String(row.description) : null,
        booking_id: row.booking_id ? Number(row.booking_id) : null,
        booking_code: row.booking_code ? String(row.booking_code) : null,
        quote_id: row.quote_id ? Number(row.quote_id) : null,
        quote_code: row.quote_code ? String(row.quote_code) : null,
        customer_id: row.customer_id ? Number(row.customer_id) : null,
        access_group_id: row.access_group_id ? Number(row.access_group_id) : null,
        archived: Number(row.archived) === 1,
        last_message_at: String(row.last_message_at),
        last_message_preview: preview,
        last_message_sender: lastSender,
        unread_count: Number(unreadRow.cnt),
        inbox_status: String(row.inbox_status) as InboxStatus,
        inbox_priority: String(row.inbox_priority) as InboxPriority,
        is_favorite: Number(row.is_favorite) === 1,
        muted: Number(row.muted) === 1,
        my_role: String(row.my_role) as 'owner' | 'member',
        participants: participants.map((p) => ({
          id: Number(p.id),
          name: String(p.name),
          email: String(p.email),
          role: String(p.role),
          chat_role: String(p.chat_role),
        })),
      });
    }

    return summaries;
  }

  createConversation(
    ctx: RequestContext,
    input: {
      kind?: string;
      title?: string;
      description?: string;
      participant_ids?: unknown;
      booking_id?: number;
      quote_id?: number;
      customer_id?: number;
      access_group_id?: number;
    },
  ): ConversationSummary {
    const kind = String(input.kind ?? 'group') as ConversationKind;
    if (!VALID_KINDS.has(kind)) {
      throw new ValidationError(`Tipo de conversa inválido: ${kind}`);
    }

    const rawIds = Array.isArray(input.participant_ids) ? input.participant_ids : [];
    const participantIds = new Set<number>([ctx.user.id]);
    for (const idVal of rawIds) {
      const idNum = Number(idVal);
      if (Number.isInteger(idNum) && idNum > 0) {
        participantIds.add(idNum);
      }
    }

    if (input.access_group_id) {
      const groupMembers = this.db
        .prepare('SELECT user_id FROM access_group_members WHERE group_id = ?')
        .all(Number(input.access_group_id)) as Array<{ user_id: number }>;
      for (const m of groupMembers) participantIds.add(Number(m.user_id));
    }

    // Validate all participant IDs exist and are active
    for (const uid of participantIds) {
      const exists = this.db.prepare('SELECT id, active FROM users WHERE id = ?').get(uid) as
        | { id: number; active: number }
        | undefined;
      if (!exists || exists.active !== 1) {
        throw new ValidationError(`Participante #${uid} inválido ou inativo`);
      }
    }

    if (kind === 'direct') {
      if (participantIds.size !== 2) {
        throw new ValidationError('Conversa direta exige exatamente 1 outro participante');
      }
      const otherId = [...participantIds].find((id) => id !== ctx.user.id)!;
      const existing = this.db
        .prepare(
          `SELECT c.id FROM chat_conversations c
           JOIN chat_participants p1 ON p1.conversation_id = c.id AND p1.user_id = ?
           JOIN chat_participants p2 ON p2.conversation_id = c.id AND p2.user_id = ?
           WHERE c.kind = 'direct'
           LIMIT 1`,
        )
        .get(ctx.user.id, otherId) as { id: number } | undefined;
      if (existing) {
        const found = this.listConversations(ctx).find((c) => c.id === Number(existing.id));
        if (found) return found;
      }
    }

    let bookingId: number | null = null;
    let quoteId: number | null = null;
    let customerId: number | null = input.customer_id ? Number(input.customer_id) : null;
    let computedTitle = typeof input.title === 'string' ? input.title.trim() : '';

    if (input.booking_id) {
      const bk = this.db
        .prepare('SELECT id, code, title, customer_id, consultant_id FROM bookings WHERE id = ?')
        .get(Number(input.booking_id)) as Record<string, unknown> | undefined;
      if (!bk) throw new NotFoundError('Reserva', input.booking_id);
      bookingId = Number(bk.id);
      customerId = customerId ?? Number(bk.customer_id);
      if (bk.consultant_id) participantIds.add(Number(bk.consultant_id));
      if (!computedTitle) computedTitle = `${String(bk.code)} — ${String(bk.title)}`;
    }

    if (input.quote_id) {
      const qt = this.db
        .prepare('SELECT id, code, title, customer_id, consultant_id FROM quotes WHERE id = ?')
        .get(Number(input.quote_id)) as Record<string, unknown> | undefined;
      if (!qt) throw new NotFoundError('Cotação', input.quote_id);
      quoteId = Number(qt.id);
      customerId = customerId ?? Number(qt.customer_id);
      if (qt.consultant_id) participantIds.add(Number(qt.consultant_id));
      if (!computedTitle) computedTitle = `${String(qt.code)} — ${String(qt.title)}`;
    }

    if (kind === 'direct' && !computedTitle) {
      computedTitle = 'Conversa direta';
    }
    if (!computedTitle) {
      computedTitle = assertNonEmpty(input.title, 'title');
    }

    const ts = nowIso();
    const convId = runInTransaction(this.db, () => {
      const res = this.db
        .prepare(
          `INSERT INTO chat_conversations
           (kind, title, description, booking_id, quote_id, customer_id, access_group_id, created_by, created_at, updated_at, last_message_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          kind,
          computedTitle.slice(0, 120),
          typeof input.description === 'string' && input.description.trim() ? input.description.trim().slice(0, 400) : null,
          bookingId,
          quoteId,
          customerId,
          input.access_group_id ? Number(input.access_group_id) : null,
          ctx.user.id,
          ts,
          ts,
          ts,
        );
      const id = Number(res.lastInsertRowid);
      const insertPart = this.db.prepare(
        `INSERT INTO chat_participants (conversation_id, user_id, role, joined_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const uid of participantIds) {
        insertPart.run(id, uid, uid === ctx.user.id ? 'owner' : 'member', ts);
      }
      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'CHAT_CONVERSATION_CREATE',
        entityType: 'chat_conversation',
        entityId: id,
        after: { kind, title: computedTitle, participants: [...participantIds], booking_id: bookingId, quote_id: quoteId },
      });
      return id;
    });

    for (const uid of participantIds) {
      if (uid !== ctx.user.id) {
        this.pushNotification(
          uid,
          'chat_invite',
          `Nova conversa: ${computedTitle}`,
          `${ctx.user.name} adicionou você a uma conversa no TeamTalk.`,
          `#/teamtalk?conv=${convId}`,
        );
      }
    }

    const created = this.listConversations(ctx).find((c) => c.id === convId);
    if (!created) throw new NotFoundError('Conversa', convId);
    return created;
  }

  addParticipant(ctx: RequestContext, conversationId: number, userId: number): ConversationSummary {
    const myPart = this.assertParticipant(conversationId, ctx.user.id);
    if (myPart.role !== 'owner' && ctx.user.role !== Roles.ADMIN && ctx.user.role !== Roles.GERENTE) {
      throw new ForbiddenError('Apenas o responsável pela conversa ou gestão pode adicionar participantes');
    }
    const target = this.db.prepare('SELECT id, name, active FROM users WHERE id = ?').get(userId) as
      | { id: number; name: string; active: number }
      | undefined;
    if (!target || target.active !== 1) {
      throw new ValidationError('Usuário alvo inválido ou inativo');
    }
    this.db
      .prepare(
        `INSERT OR IGNORE INTO chat_participants (conversation_id, user_id, role, joined_at)
         VALUES (?, ?, 'member', ?)`,
      )
      .run(conversationId, userId, nowIso());
    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'CHAT_PARTICIPANT_ADD',
      entityType: 'chat_conversation',
      entityId: conversationId,
      after: { added_user_id: userId },
    });
    const updated = this.listConversations(ctx).find((c) => c.id === conversationId);
    if (!updated) throw new NotFoundError('Conversa', conversationId);
    return updated;
  }

  updateInboxPreferences(
    ctx: RequestContext,
    conversationId: number,
    updates: {
      inbox_status?: string;
      inbox_priority?: string;
      is_favorite?: boolean;
      muted?: boolean;
    },
  ): {
    conversation_id: number;
    inbox_status: InboxStatus;
    inbox_priority: InboxPriority;
    is_favorite: boolean;
    muted: boolean;
  } {
    const current = this.assertParticipant(conversationId, ctx.user.id);
    const nextStatus = updates.inbox_status !== undefined ? String(updates.inbox_status) : current.inbox_status;
    if (!VALID_INBOX_STATUSES.has(nextStatus)) {
      throw new ValidationError(`Situação de inbox inválida: ${nextStatus}`);
    }
    const nextPriority = updates.inbox_priority !== undefined ? String(updates.inbox_priority) : current.inbox_priority;
    if (!VALID_INBOX_PRIORITIES.has(nextPriority)) {
      throw new ValidationError(`Prioridade inválida: ${nextPriority}`);
    }
    const nextFav = updates.is_favorite !== undefined ? (updates.is_favorite ? 1 : 0) : current.is_favorite;
    const nextMuted = updates.muted !== undefined ? (updates.muted ? 1 : 0) : current.muted;

    this.db
      .prepare(
        `UPDATE chat_participants
         SET inbox_status = ?, inbox_priority = ?, is_favorite = ?, muted = ?
         WHERE conversation_id = ? AND user_id = ?`,
      )
      .run(nextStatus, nextPriority, nextFav, nextMuted, conversationId, ctx.user.id);

    return {
      conversation_id: conversationId,
      inbox_status: nextStatus as InboxStatus,
      inbox_priority: nextPriority as InboxPriority,
      is_favorite: nextFav === 1,
      muted: nextMuted === 1,
    };
  }

  private hydrateMessage(row: Record<string, unknown>, viewerId: number): MessageDto {
    const msgId = Number(row.id);
    const deleted = Boolean(row.deleted_at);

    let replyTo: MessageDto['reply_to'] = null;
    if (row.reply_to_id) {
      const rRow = this.db
        .prepare(
          `SELECT m.id, m.message_type, m.body, m.deleted_at, u.name AS sender_name, a.file_name
           FROM chat_messages m
           JOIN users u ON u.id = m.sender_id
           LEFT JOIN chat_attachments a ON a.message_id = m.id
           WHERE m.id = ?`,
        )
        .get(Number(row.reply_to_id)) as Record<string, unknown> | undefined;
      if (rRow) {
        const preview = rRow.deleted_at
          ? 'Mensagem apagada'
          : rRow.message_type === 'pdf'
            ? `PDF: ${String(rRow.file_name ?? 'documento.pdf')}`
            : String(rRow.body ?? '').slice(0, 120);
        replyTo = { id: Number(rRow.id), sender_name: String(rRow.sender_name), preview };
      }
    }

    let attachment: MessageDto['attachment'] = null;
    if (!deleted && row.message_type === 'pdf') {
      const att = this.db
        .prepare('SELECT id, file_name, size_bytes, mime_type FROM chat_attachments WHERE message_id = ?')
        .get(msgId) as Record<string, unknown> | undefined;
      if (att) {
        attachment = {
          id: Number(att.id),
          file_name: String(att.file_name),
          size_bytes: Number(att.size_bytes),
          mime_type: String(att.mime_type),
        };
      }
    }

    let contact: ContactCardPayload | null = null;
    if (!deleted && row.message_type === 'contact' && row.contact_json) {
      try {
        contact = JSON.parse(String(row.contact_json)) as ContactCardPayload;
      } catch {
        contact = null;
      }
    }

    let poll: PollDto | null = null;
    if (!deleted && row.message_type === 'poll') {
      const pRow = this.db.prepare('SELECT * FROM chat_polls WHERE message_id = ?').get(msgId) as
        | Record<string, unknown>
        | undefined;
      if (pRow) {
        const pollId = Number(pRow.id);
        const optRows = this.db
          .prepare('SELECT id, option_text, position FROM chat_poll_options WHERE poll_id = ? ORDER BY position ASC')
          .all(pollId) as Array<{ id: number; option_text: string; position: number }>;
        const voteRows = this.db
          .prepare(
            `SELECT v.option_id, v.user_id, u.name
             FROM chat_poll_votes v
             JOIN users u ON u.id = v.user_id
             WHERE v.poll_id = ?`,
          )
          .all(pollId) as Array<{ option_id: number; user_id: number; name: string }>;
        const totalVotes = voteRows.length;
        const options: PollOptionDto[] = optRows.map((opt) => {
          const votes = voteRows.filter((v) => Number(v.option_id) === Number(opt.id));
          return {
            id: Number(opt.id),
            option_text: String(opt.option_text),
            position: Number(opt.position),
            votes_count: votes.length,
            percentage: totalVotes > 0 ? Math.round((votes.length / totalVotes) * 100) : 0,
            voted_by_me: votes.some((v) => Number(v.user_id) === viewerId),
            voters: votes.map((v) => ({ user_id: Number(v.user_id), name: String(v.name) })),
          };
        });
        poll = {
          id: pollId,
          question: String(pRow.question),
          allow_multiple: Number(pRow.allow_multiple) === 1,
          closed: Boolean(pRow.closed_at),
          closed_at: pRow.closed_at ? String(pRow.closed_at) : null,
          total_votes: totalVotes,
          options,
        };
      }
    }

    const readRows = this.db
      .prepare(
        `SELECT r.user_id, u.name, r.read_at
         FROM chat_message_reads r
         JOIN users u ON u.id = r.user_id
         WHERE r.message_id = ?
         ORDER BY r.read_at ASC`,
      )
      .all(msgId) as Array<{ user_id: number; name: string; read_at: string }>;

    return {
      id: msgId,
      conversation_id: Number(row.conversation_id),
      sender_id: Number(row.sender_id),
      sender_name: String(row.sender_name),
      sender_role: String(row.sender_role),
      message_type: String(row.message_type) as MessageDto['message_type'],
      body: deleted ? 'Mensagem apagada' : String(row.body ?? ''),
      deleted,
      created_at: String(row.created_at),
      reply_to: replyTo,
      attachment,
      contact,
      poll,
      read_by: readRows.map((r) => ({
        user_id: Number(r.user_id),
        name: String(r.name),
        read_at: String(r.read_at),
      })),
    };
  }

  listMessages(
    ctx: RequestContext,
    conversationId: number,
    options: { beforeId?: number; limit?: number } = {},
  ): MessageDto[] {
    this.assertParticipant(conversationId, ctx.user.id);
    const limit = Math.min(100, Math.max(1, options.limit ?? 50));
    const rows = options.beforeId
      ? (this.db
          .prepare(
            `SELECT m.*, u.name AS sender_name, u.role AS sender_role
             FROM chat_messages m
             JOIN users u ON u.id = m.sender_id
             WHERE m.conversation_id = ? AND m.id < ?
             ORDER BY m.id DESC LIMIT ?`,
          )
          .all(conversationId, options.beforeId, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT m.*, u.name AS sender_name, u.role AS sender_role
             FROM chat_messages m
             JOIN users u ON u.id = m.sender_id
             WHERE m.conversation_id = ?
             ORDER BY m.id DESC LIMIT ?`,
          )
          .all(conversationId, limit) as Array<Record<string, unknown>>);

    return rows.reverse().map((r) => this.hydrateMessage(r, ctx.user.id));
  }

  private getMessageRow(messageId: number): Record<string, unknown> {
    const row = this.db
      .prepare(
        `SELECT m.*, u.name AS sender_name, u.role AS sender_role
         FROM chat_messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.id = ?`,
      )
      .get(messageId) as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError('Mensagem', messageId);
    return row;
  }

  private afterMessageCreated(
    ctx: RequestContext,
    conversationId: number,
    messageId: number,
    notificationPreview: string,
  ): MessageDto {
    const ts = nowIso();
    this.db
      .prepare('UPDATE chat_conversations SET updated_at = ?, last_message_at = ? WHERE id = ?')
      .run(ts, ts, conversationId);
    this.db
      .prepare(
        `UPDATE chat_participants
         SET last_read_message_id = CASE WHEN last_read_message_id < ? THEN ? ELSE last_read_message_id END,
             last_read_at = ?
         WHERE conversation_id = ? AND user_id = ?`,
      )
      .run(messageId, messageId, ts, conversationId, ctx.user.id);
    this.db
      .prepare('INSERT OR IGNORE INTO chat_message_reads (message_id, user_id, read_at) VALUES (?, ?, ?)')
      .run(messageId, ctx.user.id, ts);

    const dto = this.hydrateMessage(this.getMessageRow(messageId), ctx.user.id);
    const conv = this.db
      .prepare('SELECT title FROM chat_conversations WHERE id = ?')
      .get(conversationId) as { title: string } | undefined;

    const participants = this.db
      .prepare('SELECT user_id, muted FROM chat_participants WHERE conversation_id = ?')
      .all(conversationId) as Array<{ user_id: number; muted: number }>;

    const participantIds = participants.map((p) => Number(p.user_id));
    this.emitToUsers(participantIds, {
      type: 'message.created',
      conversation_id: conversationId,
      payload: dto as unknown as Record<string, unknown>,
      timestamp: ts,
    });

    for (const part of participants) {
      const uid = Number(part.user_id);
      if (uid === ctx.user.id || Number(part.muted) === 1) continue;
      this.pushNotification(
        uid,
        'chat_message',
        `${ctx.user.name} · ${conv?.title ?? 'TeamTalk'}`,
        notificationPreview,
        `#/teamtalk?conv=${conversationId}`,
      );
    }

    return dto;
  }

  sendMessage(
    ctx: RequestContext,
    conversationId: number,
    input: {
      body?: string;
      reply_to_id?: number;
      contact?: { entity_type?: string; entity_id?: number };
    },
  ): MessageDto {
    this.assertParticipant(conversationId, ctx.user.id);
    const replyToId = input.reply_to_id ? Number(input.reply_to_id) : null;
    if (replyToId) {
      const exists = this.db
        .prepare('SELECT id FROM chat_messages WHERE id = ? AND conversation_id = ?')
        .get(replyToId, conversationId);
      if (!exists) throw new ValidationError('Mensagem citada não pertence a esta conversa');
    }

    if (input.contact) {
      const card = this.resolveContactCard(input.contact.entity_type, input.contact.entity_id);
      const caption = typeof input.body === 'string' ? input.body.trim().slice(0, 1000) : '';
      const ts = nowIso();
      const res = this.db
        .prepare(
          `INSERT INTO chat_messages (conversation_id, sender_id, message_type, body, reply_to_id, contact_json, created_at)
           VALUES (?, ?, 'contact', ?, ?, ?, ?)`,
        )
        .run(conversationId, ctx.user.id, caption, replyToId, JSON.stringify(card), ts);
      return this.afterMessageCreated(ctx, conversationId, Number(res.lastInsertRowid), `Contato: ${card.title}`);
    }

    const body = assertNonEmpty(input.body, 'body').slice(0, 4000);
    const ts = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO chat_messages (conversation_id, sender_id, message_type, body, reply_to_id, created_at)
         VALUES (?, ?, 'text', ?, ?, ?)`,
      )
      .run(conversationId, ctx.user.id, body, replyToId, ts);
    return this.afterMessageCreated(ctx, conversationId, Number(res.lastInsertRowid), body);
  }

  private resolveContactCard(entityTypeRaw: unknown, entityIdRaw: unknown): ContactCardPayload {
    const entityType = String(entityTypeRaw ?? '');
    const entityId = Number(entityIdRaw);
    if (!Number.isInteger(entityId) || entityId <= 0) {
      throw new ValidationError('Selecione um contato válido para compartilhar');
    }

    if (entityType === 'user') {
      const u = this.db
        .prepare('SELECT id, name, email, role FROM users WHERE id = ? AND active = 1')
        .get(entityId) as Record<string, unknown> | undefined;
      if (!u) throw new NotFoundError('Usuário', entityId);
      return {
        entity_type: 'user',
        entity_id: Number(u.id),
        title: String(u.name),
        subtitle: String(u.email),
        detail: `Perfil: ${String(u.role)}`,
        link_hash: '#/teamtalk',
      };
    }

    if (entityType === 'customer') {
      const c = this.db
        .prepare('SELECT id, name, email, phone, vip_tier FROM customers WHERE id = ?')
        .get(entityId) as Record<string, unknown> | undefined;
      if (!c) throw new NotFoundError('Cliente', entityId);
      return {
        entity_type: 'customer',
        entity_id: Number(c.id),
        title: String(c.name),
        subtitle: String(c.phone || c.email || 'Cliente CRM'),
        detail: `VIP: ${String(c.vip_tier)}`,
        link_hash: `#/crm?customer_id=${Number(c.id)}`,
      };
    }

    if (entityType === 'booking') {
      const b = this.db
        .prepare('SELECT id, code, title, destination, departure_date, status FROM bookings WHERE id = ?')
        .get(entityId) as Record<string, unknown> | undefined;
      if (!b) throw new NotFoundError('Reserva', entityId);
      return {
        entity_type: 'booking',
        entity_id: Number(b.id),
        title: `${String(b.code)} — ${String(b.title)}`,
        subtitle: `${String(b.destination)} · Embarque ${String(b.departure_date)}`,
        detail: `Status: ${String(b.status)}`,
        link_hash: `#/bookings/${Number(b.id)}`,
      };
    }

    throw new ValidationError('Tipo de contato deve ser user, customer ou booking');
  }

  sendPdfAttachment(
    ctx: RequestContext,
    conversationId: number,
    input: { fileName: string; content: Buffer; caption?: string; replyToId?: number },
  ): MessageDto {
    this.assertParticipant(conversationId, ctx.user.id);
    const { fileName, sha256 } = validatePdfFile(input.fileName, input.content);
    const caption = typeof input.caption === 'string' ? input.caption.trim().slice(0, 1000) : '';
    const replyToId = input.replyToId ? Number(input.replyToId) : null;
    if (replyToId) {
      const exists = this.db
        .prepare('SELECT id FROM chat_messages WHERE id = ? AND conversation_id = ?')
        .get(replyToId, conversationId);
      if (!exists) throw new ValidationError('Mensagem citada não pertence a esta conversa');
    }

    const ts = nowIso();
    const { messageId, attachmentId } = runInTransaction(this.db, () => {
      const msgRes = this.db
        .prepare(
          `INSERT INTO chat_messages (conversation_id, sender_id, message_type, body, reply_to_id, created_at)
           VALUES (?, ?, 'pdf', ?, ?, ?)`,
        )
        .run(conversationId, ctx.user.id, caption, replyToId, ts);
      const mId = Number(msgRes.lastInsertRowid);
      const attRes = this.db
        .prepare(
          `INSERT INTO chat_attachments
           (message_id, conversation_id, uploaded_by, file_name, mime_type, size_bytes, sha256, content_blob, created_at)
           VALUES (?, ?, ?, ?, 'application/pdf', ?, ?, ?, ?)`,
        )
        .run(mId, conversationId, ctx.user.id, fileName, input.content.byteLength, sha256, input.content, ts);
      const aId = Number(attRes.lastInsertRowid);
      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'CHAT_PDF_UPLOAD',
        entityType: 'chat_attachment',
        entityId: aId,
        after: { conversation_id: conversationId, file_name: fileName, size_bytes: input.content.byteLength, sha256 },
      });
      return { messageId: mId, attachmentId: aId };
    });

    void attachmentId;
    return this.afterMessageCreated(ctx, conversationId, messageId, `PDF anexado: ${fileName}`);
  }

  downloadAttachment(
    ctx: RequestContext,
    attachmentId: number,
  ): { file_name: string; mime_type: string; content: Buffer; size_bytes: number } {
    const row = this.db
      .prepare('SELECT * FROM chat_attachments WHERE id = ?')
      .get(attachmentId) as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError('Anexo PDF', attachmentId);

    // Regra de ouro do TeamTalk: até Admin precisa ser participante da conversa para baixar PDF
    this.assertParticipant(Number(row.conversation_id), ctx.user.id);

    const msg = this.db
      .prepare('SELECT deleted_at FROM chat_messages WHERE id = ?')
      .get(Number(row.message_id)) as { deleted_at: string | null } | undefined;
    if (msg?.deleted_at) {
      throw new NotFoundError('Anexo PDF (mensagem removida)', attachmentId);
    }

    recordAudit(this.db, {
      actorId: ctx.user.id,
      action: 'CHAT_PDF_DOWNLOAD',
      entityType: 'chat_attachment',
      entityId: attachmentId,
      after: { conversation_id: Number(row.conversation_id), file_name: String(row.file_name) },
    });

    const rawBlob = row.content_blob as Uint8Array;
    return {
      file_name: sanitizePdfFilename(String(row.file_name)),
      mime_type: 'application/pdf',
      content: Buffer.from(rawBlob.buffer, rawBlob.byteOffset, rawBlob.byteLength),
      size_bytes: Number(row.size_bytes),
    };
  }

  createPoll(
    ctx: RequestContext,
    conversationId: number,
    input: { question?: string; options?: unknown; allow_multiple?: boolean },
  ): MessageDto {
    this.assertParticipant(conversationId, ctx.user.id);
    const question = assertNonEmpty(input.question, 'question').slice(0, 240);
    const rawOptions = Array.isArray(input.options)
      ? input.options.map((o) => String(o ?? '').trim()).filter(Boolean)
      : [];
    const uniqueOptions = [...new Set(rawOptions)];
    if (uniqueOptions.length < 2 || uniqueOptions.length > 10) {
      throw new ValidationError('A enquete deve ter entre 2 e 10 opções distintas');
    }

    const ts = nowIso();
    const messageId = runInTransaction(this.db, () => {
      const msgRes = this.db
        .prepare(
          `INSERT INTO chat_messages (conversation_id, sender_id, message_type, body, created_at)
           VALUES (?, ?, 'poll', ?, ?)`,
        )
        .run(conversationId, ctx.user.id, question, ts);
      const mId = Number(msgRes.lastInsertRowid);
      const pollRes = this.db
        .prepare(
          `INSERT INTO chat_polls (message_id, conversation_id, question, allow_multiple, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(mId, conversationId, question, input.allow_multiple ? 1 : 0, ts);
      const pollId = Number(pollRes.lastInsertRowid);
      const insertOpt = this.db.prepare(
        'INSERT INTO chat_poll_options (poll_id, option_text, position) VALUES (?, ?, ?)',
      );
      uniqueOptions.forEach((optText, idx) => {
        insertOpt.run(pollId, optText.slice(0, 120), idx + 1);
      });
      return mId;
    });

    return this.afterMessageCreated(ctx, conversationId, messageId, `Enquete: ${question}`);
  }

  votePoll(ctx: RequestContext, pollId: number, optionId: number): MessageDto {
    const poll = this.db.prepare('SELECT * FROM chat_polls WHERE id = ?').get(pollId) as
      | Record<string, unknown>
      | undefined;
    if (!poll) throw new NotFoundError('Enquete', pollId);
    const conversationId = Number(poll.conversation_id);
    this.assertParticipant(conversationId, ctx.user.id);
    if (poll.closed_at) {
      throw new ValidationError('Esta enquete já foi encerrada');
    }
    const opt = this.db
      .prepare('SELECT id FROM chat_poll_options WHERE id = ? AND poll_id = ?')
      .get(optionId, pollId);
    if (!opt) throw new ValidationError('Opção de enquete inválida');

    const ts = nowIso();
    runInTransaction(this.db, () => {
      const already = this.db
        .prepare('SELECT 1 FROM chat_poll_votes WHERE poll_id = ? AND option_id = ? AND user_id = ?')
        .get(pollId, optionId, ctx.user.id);
      if (already) {
        this.db
          .prepare('DELETE FROM chat_poll_votes WHERE poll_id = ? AND option_id = ? AND user_id = ?')
          .run(pollId, optionId, ctx.user.id);
      } else {
        if (Number(poll.allow_multiple) !== 1) {
          this.db
            .prepare('DELETE FROM chat_poll_votes WHERE poll_id = ? AND user_id = ?')
            .run(pollId, ctx.user.id);
        }
        this.db
          .prepare('INSERT INTO chat_poll_votes (poll_id, option_id, user_id, voted_at) VALUES (?, ?, ?, ?)')
          .run(pollId, optionId, ctx.user.id, ts);
      }
    });

    const dto = this.hydrateMessage(this.getMessageRow(Number(poll.message_id)), ctx.user.id);
    this.emitToUsers(this.getParticipantIds(conversationId), {
      type: 'poll.updated',
      conversation_id: conversationId,
      payload: dto as unknown as Record<string, unknown>,
      timestamp: ts,
    });
    return dto;
  }

  closePoll(ctx: RequestContext, pollId: number): MessageDto {
    const poll = this.db.prepare('SELECT * FROM chat_polls WHERE id = ?').get(pollId) as
      | Record<string, unknown>
      | undefined;
    if (!poll) throw new NotFoundError('Enquete', pollId);
    const conversationId = Number(poll.conversation_id);
    const part = this.assertParticipant(conversationId, ctx.user.id);
    const msg = this.getMessageRow(Number(poll.message_id));
    if (Number(msg.sender_id) !== ctx.user.id && part.role !== 'owner') {
      throw new ForbiddenError('Apenas o criador da enquete ou o responsável pela conversa pode encerrá-la');
    }
    const ts = nowIso();
    this.db
      .prepare('UPDATE chat_polls SET closed_at = ?, closed_by = ? WHERE id = ? AND closed_at IS NULL')
      .run(ts, ctx.user.id, pollId);

    const dto = this.hydrateMessage(this.getMessageRow(Number(poll.message_id)), ctx.user.id);
    this.emitToUsers(this.getParticipantIds(conversationId), {
      type: 'poll.updated',
      conversation_id: conversationId,
      payload: dto as unknown as Record<string, unknown>,
      timestamp: ts,
    });
    return dto;
  }

  deleteMessage(ctx: RequestContext, messageId: number): MessageDto {
    const msg = this.getMessageRow(messageId);
    const conversationId = Number(msg.conversation_id);
    const part = this.assertParticipant(conversationId, ctx.user.id);
    if (Number(msg.sender_id) !== ctx.user.id && part.role !== 'owner') {
      throw new ForbiddenError('Apenas o autor da mensagem ou o responsável pela conversa pode apagá-la');
    }
    const ts = nowIso();
    this.db
      .prepare("UPDATE chat_messages SET deleted_at = ?, body = '' WHERE id = ?")
      .run(ts, messageId);
    const dto = this.hydrateMessage(this.getMessageRow(messageId), ctx.user.id);
    this.emitToUsers(this.getParticipantIds(conversationId), {
      type: 'message.deleted',
      conversation_id: conversationId,
      payload: { message_id: messageId, conversation_id: conversationId },
      timestamp: ts,
    });
    return dto;
  }

  markConversationRead(
    ctx: RequestContext,
    conversationId: number,
    upToMessageId?: number,
  ): { conversation_id: number; last_read_message_id: number; marked_count: number } {
    this.assertParticipant(conversationId, ctx.user.id);
    const latestRow = this.db
      .prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM chat_messages WHERE conversation_id = ?')
      .get(conversationId) as { max_id: number };
    const targetId = upToMessageId ? Math.min(Number(upToMessageId), Number(latestRow.max_id)) : Number(latestRow.max_id);
    const ts = nowIso();

    const markedCount = runInTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE chat_participants
           SET last_read_message_id = CASE WHEN last_read_message_id < ? THEN ? ELSE last_read_message_id END,
               last_read_at = ?
           WHERE conversation_id = ? AND user_id = ?`,
        )
        .run(targetId, targetId, ts, conversationId, ctx.user.id);

      const unreadMsgs = this.db
        .prepare(
          `SELECT id FROM chat_messages
           WHERE conversation_id = ? AND id <= ? AND deleted_at IS NULL`,
        )
        .all(conversationId, targetId) as Array<{ id: number }>;

      const ins = this.db.prepare(
        'INSERT OR IGNORE INTO chat_message_reads (message_id, user_id, read_at) VALUES (?, ?, ?)',
      );
      let count = 0;
      for (const m of unreadMsgs) {
        const r = ins.run(Number(m.id), ctx.user.id, ts);
        count += Number(r.changes);
      }
      return count;
    });

    if (markedCount > 0) {
      this.emitToUsers(this.getParticipantIds(conversationId), {
        type: 'conversation.read',
        conversation_id: conversationId,
        payload: {
          conversation_id: conversationId,
          user_id: ctx.user.id,
          user_name: ctx.user.name,
          last_read_message_id: targetId,
          read_at: ts,
        },
        timestamp: ts,
      });
    }

    return { conversation_id: conversationId, last_read_message_id: targetId, marked_count: markedCount };
  }

  // ---- Grupos de Liberação (estilo TeamTalk /admin) ----

  listAccessGroups(ctx: RequestContext): Array<{
    id: number;
    name: string;
    description: string | null;
    active: boolean;
    created_at: string;
    members: Array<{ id: number; name: string; email: string; role: string }>;
  }> {
    const canSeeAll = ctx.user.role === Roles.ADMIN || ctx.user.role === Roles.GERENTE;
    const groups = canSeeAll
      ? (this.db.prepare('SELECT * FROM access_groups ORDER BY name ASC').all() as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT g.* FROM access_groups g
             JOIN access_group_members gm ON gm.group_id = g.id
             WHERE gm.user_id = ? AND g.active = 1
             ORDER BY g.name ASC`,
          )
          .all(ctx.user.id) as Array<Record<string, unknown>>);

    return groups.map((g) => {
      const members = this.db
        .prepare(
          `SELECT u.id, u.name, u.email, u.role
           FROM access_group_members gm
           JOIN users u ON u.id = gm.user_id
           WHERE gm.group_id = ?
           ORDER BY u.name ASC`,
        )
        .all(Number(g.id)) as Array<{ id: number; name: string; email: string; role: string }>;
      return {
        id: Number(g.id),
        name: String(g.name),
        description: g.description ? String(g.description) : null,
        active: Number(g.active) === 1,
        created_at: String(g.created_at),
        members: members.map((m) => ({
          id: Number(m.id),
          name: String(m.name),
          email: String(m.email),
          role: String(m.role),
        })),
      };
    });
  }

  createAccessGroup(
    ctx: RequestContext,
    input: { name?: string; description?: string; member_ids?: unknown },
  ): ReturnType<TeamTalkService['listAccessGroups']>[number] {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    const name = assertNonEmpty(input.name, 'name').slice(0, 80);
    const description = typeof input.description === 'string' && input.description.trim()
      ? input.description.trim().slice(0, 260)
      : null;
    const memberIds = Array.isArray(input.member_ids)
      ? [...new Set(input.member_ids.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0))]
      : [];

    const ts = nowIso();
    const groupId = runInTransaction(this.db, () => {
      const existing = this.db.prepare('SELECT id FROM access_groups WHERE lower(name) = lower(?)').get(name);
      if (existing) throw new ValidationError(`Grupo '${name}' já existe`);
      const res = this.db
        .prepare('INSERT INTO access_groups (name, description, active, created_by, created_at) VALUES (?, ?, 1, ?, ?)')
        .run(name, description, ctx.user.id, ts);
      const id = Number(res.lastInsertRowid);
      const ins = this.db.prepare('INSERT OR IGNORE INTO access_group_members (group_id, user_id, added_at) VALUES (?, ?, ?)');
      for (const uid of memberIds) {
        const u = this.db.prepare('SELECT id FROM users WHERE id = ?').get(uid);
        if (!u) throw new ValidationError(`Usuário #${uid} não encontrado`);
        ins.run(id, uid, ts);
      }
      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'ACCESS_GROUP_CREATE',
        entityType: 'access_group',
        entityId: id,
        after: { name, description, member_ids: memberIds },
      });
      return id;
    });

    const created = this.listAccessGroups(ctx).find((g) => g.id === groupId);
    if (!created) throw new NotFoundError('Grupo de liberação', groupId);
    return created;
  }

  updateAccessGroupMembers(
    ctx: RequestContext,
    groupId: number,
    input: { member_ids?: unknown; active?: boolean; description?: string },
  ): ReturnType<TeamTalkService['listAccessGroups']>[number] {
    assertRole(ctx.user, [Roles.ADMIN, Roles.GERENTE]);
    const existing = this.db.prepare('SELECT * FROM access_groups WHERE id = ?').get(groupId) as
      | Record<string, unknown>
      | undefined;
    if (!existing) throw new NotFoundError('Grupo de liberação', groupId);

    const ts = nowIso();
    runInTransaction(this.db, () => {
      if (input.active !== undefined || input.description !== undefined) {
        const nextActive = input.active !== undefined ? (input.active ? 1 : 0) : Number(existing.active);
        const nextDesc =
          input.description !== undefined
            ? input.description.trim() || null
            : (existing.description ? String(existing.description) : null);
        this.db
          .prepare('UPDATE access_groups SET active = ?, description = ? WHERE id = ?')
          .run(nextActive, nextDesc, groupId);
      }
      if (Array.isArray(input.member_ids)) {
        const ids = [...new Set(input.member_ids.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0))];
        this.db.prepare('DELETE FROM access_group_members WHERE group_id = ?').run(groupId);
        const ins = this.db.prepare('INSERT INTO access_group_members (group_id, user_id, added_at) VALUES (?, ?, ?)');
        for (const uid of ids) {
          const u = this.db.prepare('SELECT id FROM users WHERE id = ?').get(uid);
          if (!u) throw new ValidationError(`Usuário #${uid} não encontrado`);
          ins.run(groupId, uid, ts);
        }
      }
      recordAudit(this.db, {
        actorId: ctx.user.id,
        action: 'ACCESS_GROUP_UPDATE',
        entityType: 'access_group',
        entityId: groupId,
        after: input,
      });
    });

    const updated = this.listAccessGroups(ctx).find((g) => g.id === groupId);
    if (!updated) throw new NotFoundError('Grupo de liberação', groupId);
    return updated;
  }

  // ---- Notificações & Push ----

  listNotifications(ctx: RequestContext, limit = 30): {
    unread_count: number;
    unread_chat_count: number;
    items: Array<{
      id: number;
      kind: string;
      title: string;
      body: string;
      link_hash: string | null;
      read: boolean;
      created_at: string;
    }>;
  } {
    const safeLimit = Math.min(100, Math.max(1, limit));
    const rows = this.db
      .prepare(
        `SELECT id, kind, title, body, link_hash, read_at, created_at
         FROM user_notifications
         WHERE user_id = ?
         ORDER BY id DESC LIMIT ?`,
      )
      .all(ctx.user.id, safeLimit) as Array<Record<string, unknown>>;

    const unreadNotif = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM user_notifications WHERE user_id = ? AND read_at IS NULL')
      .get(ctx.user.id) as { cnt: number };

    const unreadChat = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM chat_participants cp
         JOIN chat_messages m ON m.conversation_id = cp.conversation_id
         WHERE cp.user_id = ? AND m.id > cp.last_read_message_id AND m.sender_id <> ? AND m.deleted_at IS NULL`,
      )
      .get(ctx.user.id, ctx.user.id) as { cnt: number };

    return {
      unread_count: Number(unreadNotif.cnt),
      unread_chat_count: Number(unreadChat.cnt),
      items: rows.map((r) => ({
        id: Number(r.id),
        kind: String(r.kind),
        title: String(r.title),
        body: String(r.body),
        link_hash: r.link_hash ? String(r.link_hash) : null,
        read: Boolean(r.read_at),
        created_at: String(r.created_at),
      })),
    };
  }

  markNotificationsRead(ctx: RequestContext, notificationId?: number): { updated: number } {
    const ts = nowIso();
    const res = notificationId
      ? this.db
          .prepare('UPDATE user_notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL')
          .run(ts, notificationId, ctx.user.id)
      : this.db
          .prepare('UPDATE user_notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')
          .run(ts, ctx.user.id);
    return { updated: Number(res.changes) };
  }

  savePushSubscription(
    ctx: RequestContext,
    input: { endpoint?: string; p256dh?: string; auth?: string; user_agent?: string },
  ): { subscribed: boolean; endpoint: string } {
    const endpoint = assertNonEmpty(input.endpoint, 'endpoint').slice(0, 500);
    if (!/^https?:\/\//i.test(endpoint)) {
      throw new ValidationError('Endpoint de notificação push inválido');
    }
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`,
      )
      .run(
        ctx.user.id,
        endpoint,
        typeof input.p256dh === 'string' ? input.p256dh.slice(0, 256) : null,
        typeof input.auth === 'string' ? input.auth.slice(0, 128) : null,
        typeof input.user_agent === 'string' ? input.user_agent.slice(0, 200) : null,
        ts,
      );
    return { subscribed: true, endpoint };
  }
}
