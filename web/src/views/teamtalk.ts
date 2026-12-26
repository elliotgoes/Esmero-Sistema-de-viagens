import { apiDownload, apiRequest, apiUploadBinary } from '../api.js';
import { subscribeRealtime } from '../realtime.js';
import type { HashRouter } from '../router.js';
import { getCurrentUser } from '../state.js';
import {
  closeOverlay,
  confirmDialog,
  escapeHtml,
  formatDateTime,
  iconSvg,
  openModal,
  showToast,
} from '../ui.js';

type InboxStatus = 'aberta' | 'em_andamento' | 'aguardando' | 'resolvida';
type InboxPriority = 'baixa' | 'normal' | 'alta' | 'urgente';

interface DirectoryUser {
  id: number;
  name: string;
  email: string;
  role: string;
}

interface AccessGroupDto {
  id: number;
  name: string;
  description: string | null;
  active: boolean;
  members: DirectoryUser[];
}

interface ConversationSummary {
  id: number;
  kind: 'direct' | 'group' | 'community' | 'booking' | 'quote';
  title: string;
  description: string | null;
  booking_id: number | null;
  booking_code: string | null;
  quote_id: number | null;
  quote_code: string | null;
  customer_id: number | null;
  access_group_id: number | null;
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

interface PollDto {
  id: number;
  question: string;
  allow_multiple: boolean;
  closed: boolean;
  closed_at: string | null;
  total_votes: number;
  options: Array<{
    id: number;
    option_text: string;
    position: number;
    votes_count: number;
    percentage: number;
    voted_by_me: boolean;
    voters: Array<{ user_id: number; name: string }>;
  }>;
}

interface MessageDto {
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
  contact: {
    entity_type: 'user' | 'customer' | 'booking';
    entity_id: number;
    title: string;
    subtitle: string;
    detail?: string;
    link_hash: string;
  } | null;
  poll: PollDto | null;
  read_by: Array<{ user_id: number; name: string; read_at: string }>;
}

const STATUS_LABELS: Record<InboxStatus, string> = {
  aberta: 'Aberta',
  em_andamento: 'Em andamento',
  aguardando: 'Aguardando',
  resolvida: 'Resolvida',
};

const PRIORITY_LABELS: Record<InboxPriority, string> = {
  baixa: 'Baixa',
  normal: 'Normal',
  alta: 'Alta',
  urgente: 'Urgente',
};

const PRIORITY_BADGE: Record<InboxPriority, string> = {
  baixa: 'badge-neutral',
  normal: 'badge-info',
  alta: 'badge-warning',
  urgente: 'badge-danger',
};

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'TT';
  if (parts.length === 1) return (parts[0] ?? 'T').slice(0, 2).toUpperCase();
  return `${(parts[0] ?? 'T')[0] ?? ''}${(parts[parts.length - 1] ?? 'T')[0] ?? ''}`.toUpperCase();
}

function shortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function dayLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

let activeUnsubscribe: (() => void) | null = null;

export async function renderTeamTalkPage(
  container: HTMLElement,
  router: HashRouter,
  onUnreadChange?: () => void,
): Promise<void> {
  if (activeUnsubscribe) {
    activeUnsubscribe();
    activeUnsubscribe = null;
  }

  const me = getCurrentUser();
  if (!me) return;

  const queryStr = router.currentPath().split('?')[1] ?? '';
  const qs = new URLSearchParams(queryStr);
  const initialConv = qs.get('conv') ? Number(qs.get('conv')) : null;
  const initialBookingId = qs.get('booking_id') ? Number(qs.get('booking_id')) : null;
  const initialQuoteId = qs.get('quote_id') ? Number(qs.get('quote_id')) : null;

  let activeTab: 'conversas' | 'board' | 'contatos' | 'comunidades' = 'conversas';
  let listCollapsed = false;
  let searchQuery = '';
  let quickFilter: 'all' | 'unread' | 'favorite' | 'linked' = 'all';
  let conversations: ConversationSummary[] = [];
  let directory: DirectoryUser[] = [];
  let accessGroups: AccessGroupDto[] = [];
  let selectedConvId: number | null = initialConv;
  let messages: MessageDto[] = [];
  let replyingTo: MessageDto | null = null;
  let attachMenuOpen = false;
  let isAlive = true;

  const loadMeta = async (): Promise<void> => {
    const [convs, dir, groups] = await Promise.all([
      apiRequest<ConversationSummary[]>('GET', '/api/teamtalk/conversations'),
      apiRequest<DirectoryUser[]>('GET', '/api/teamtalk/directory'),
      apiRequest<AccessGroupDto[]>('GET', '/api/access-groups'),
    ]);
    conversations = convs;
    directory = dir;
    accessGroups = groups;
    if (selectedConvId && !conversations.some((c) => c.id === selectedConvId)) {
      selectedConvId = null;
    }
    if (!selectedConvId && conversations.length > 0 && window.innerWidth > 719) {
      selectedConvId = conversations[0]!.id;
    }
  };

  const loadMessages = async (convId: number): Promise<void> => {
    messages = await apiRequest<MessageDto[]>(
      'GET',
      `/api/teamtalk/conversations/${convId}/messages?limit=80`,
    );
    const conv = conversations.find((c) => c.id === convId);
    if (conv && conv.unread_count > 0) {
      await apiRequest('POST', `/api/teamtalk/conversations/${convId}/read`, {});
      conv.unread_count = 0;
      onUnreadChange?.();
    }
  };

  const openNewConversationModal = (preset?: {
    kind?: 'group' | 'community' | 'booking' | 'quote';
    booking_id?: number;
    quote_id?: number;
  }): void => {
    const others = directory.filter((u) => u.id !== me.id);
    openModal({
      title: preset?.kind === 'community' ? 'Nova Comunidade / Canal' : 'Nova Conversa TeamTalk',
      bodyHtml: `
        <form id="tt-new-conv-form" class="form-grid">
          <div class="field" style="grid-column:1/-1">
            <label for="tt-nc-kind">Tipo de canal</label>
            <select id="tt-nc-kind" name="kind" class="input">
              <option value="group" ${(preset?.kind ?? 'group') === 'group' ? 'selected' : ''}>Grupo da equipe</option>
              <option value="community" ${preset?.kind === 'community' ? 'selected' : ''}>Comunidade / Departamento</option>
              <option value="booking" ${preset?.kind === 'booking' ? 'selected' : ''}>Canal de Reserva</option>
              <option value="quote" ${preset?.kind === 'quote' ? 'selected' : ''}>Canal de Cotação</option>
            </select>
          </div>
          <div class="field" style="grid-column:1/-1">
            <label for="tt-nc-title">Título da conversa</label>
            <input id="tt-nc-title" name="title" class="input" maxlength="120" placeholder="Ex: Plantão Embarques Dezembro" ${preset?.booking_id || preset?.quote_id ? '' : 'required'} />
          </div>
          <div class="field" style="grid-column:1/-1">
            <label for="tt-nc-desc">Descrição (opcional)</label>
            <input id="tt-nc-desc" name="description" class="input" maxlength="400" placeholder="Objetivo do canal ou instruções" />
          </div>
          ${
            accessGroups.length > 0
              ? `<div class="field" style="grid-column:1/-1">
                   <label for="tt-nc-group">Incluir Grupo de Liberação (opcional)</label>
                   <select id="tt-nc-group" name="access_group_id" class="input">
                     <option value="">Nenhum</option>
                     ${accessGroups.map((g) => `<option value="${g.id}">${escapeHtml(g.name)} (${g.members.length} membros)</option>`).join('')}
                   </select>
                 </div>`
              : ''
          }
          <div class="field" style="grid-column:1/-1">
            <label>Participantes da equipe</label>
            <div style="display:grid;gap:6px;max-height:170px;overflow:auto;padding:8px;border:1px solid var(--border-color);border-radius:var(--radius-sm)">
              ${
                others.length === 0
                  ? '<span class="muted">Apenas você está ativo no momento. Você pode criar o canal e adicionar colegas depois.</span>'
                  : others
                      .map(
                        (u) => `<label style="display:flex;align-items:center;gap:8px;font-weight:400">
                          <input type="checkbox" name="participants" value="${u.id}" />
                          <span><strong>${escapeHtml(u.name)}</strong> <span class="muted">(${escapeHtml(u.role)})</span></span>
                        </label>`,
                      )
                      .join('')
              }
            </div>
          </div>
          ${preset?.booking_id ? `<input type="hidden" name="booking_id" value="${preset.booking_id}" />` : ''}
          ${preset?.quote_id ? `<input type="hidden" name="quote_id" value="${preset.quote_id}" />` : ''}
        </form>
      `,
      footerHtml: `
        <button type="button" class="btn" id="tt-nc-cancel">Cancelar</button>
        <button type="submit" form="tt-new-conv-form" class="btn btn-primary">Criar conversa</button>
      `,
      onMount(box) {
        box.querySelector('#tt-nc-cancel')?.addEventListener('click', closeOverlay);
        box.querySelector('#tt-new-conv-form')?.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const fd = new FormData(ev.currentTarget as HTMLFormElement);
          const participantIds = fd.getAll('participants').map((x) => Number(x));
          const groupVal = String(fd.get('access_group_id') ?? '');
          try {
            const created = await apiRequest<ConversationSummary>('POST', '/api/teamtalk/conversations', {
              kind: String(fd.get('kind')),
              title: String(fd.get('title') ?? '').trim() || undefined,
              description: String(fd.get('description') ?? '').trim() || undefined,
              participant_ids: participantIds,
              access_group_id: groupVal ? Number(groupVal) : undefined,
              booking_id: fd.get('booking_id') ? Number(fd.get('booking_id')) : undefined,
              quote_id: fd.get('quote_id') ? Number(fd.get('quote_id')) : undefined,
            });
            closeOverlay();
            showToast('Conversa criada!', 'success');
            activeTab = 'conversas';
            selectedConvId = created.id;
            await loadMeta();
            await loadMessages(created.id);
            draw();
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Erro ao criar conversa', 'error');
          }
        });
      },
    });
  };

  const openPollModal = (convId: number): void => {
    openModal({
      title: 'Nova Enquete na Conversa',
      bodyHtml: `
        <form id="tt-poll-form" class="form-grid">
          <div class="field" style="grid-column:1/-1">
            <label for="tt-poll-q">Pergunta</label>
            <input id="tt-poll-q" name="question" class="input" required maxlength="240" placeholder="Ex: Qual hotel priorizar para o grupo?" />
          </div>
          <div class="field" style="grid-column:1/-1">
            <label for="tt-poll-opt1">Opção 1</label>
            <input id="tt-poll-opt1" name="opt" class="input" required maxlength="120" />
          </div>
          <div class="field" style="grid-column:1/-1">
            <label for="tt-poll-opt2">Opção 2</label>
            <input id="tt-poll-opt2" name="opt" class="input" required maxlength="120" />
          </div>
          <div class="field" style="grid-column:1/-1">
            <label for="tt-poll-opt3">Opção 3 (opcional)</label>
            <input id="tt-poll-opt3" name="opt" class="input" maxlength="120" />
          </div>
          <div class="field" style="grid-column:1/-1">
            <label for="tt-poll-opt4">Opção 4 (opcional)</label>
            <input id="tt-poll-opt4" name="opt" class="input" maxlength="120" />
          </div>
          <label style="grid-column:1/-1;display:flex;align-items:center;gap:8px">
            <input type="checkbox" name="allow_multiple" value="1" />
            <span>Permitir mais de uma resposta por pessoa</span>
          </label>
        </form>
      `,
      footerHtml: `
        <button type="button" class="btn" id="tt-poll-cancel">Cancelar</button>
        <button type="submit" form="tt-poll-form" class="btn btn-primary">Publicar Enquete</button>
      `,
      onMount(box) {
        box.querySelector('#tt-poll-cancel')?.addEventListener('click', closeOverlay);
        box.querySelector('#tt-poll-form')?.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const fd = new FormData(ev.currentTarget as HTMLFormElement);
          const options = fd
            .getAll('opt')
            .map((v) => String(v).trim())
            .filter(Boolean);
          try {
            await apiRequest('POST', `/api/teamtalk/conversations/${convId}/polls`, {
              question: String(fd.get('question') ?? '').trim(),
              options,
              allow_multiple: fd.get('allow_multiple') === '1',
            });
            closeOverlay();
            await loadMeta();
            await loadMessages(convId);
            draw();
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Erro ao criar enquete', 'error');
          }
        });
      },
    });
  };

  const openContactShareModal = async (convId: number): Promise<void> => {
    const [custPage, bookings] = await Promise.all([
      apiRequest<{ items: Array<{ id: number; name: string; phone: string; email: string }> }>('GET', '/api/customers?limit=30').catch(() => ({ items: [] })),
      apiRequest<Array<{ id: number; code: string; title: string; destination: string }>>('GET', '/api/bookings').catch(() => []),
    ]);

    openModal({
      title: 'Compartilhar Contato ou Reserva',
      bodyHtml: `
        <form id="tt-contact-form" class="form-grid">
          <div class="field" style="grid-column:1/-1">
            <label for="tt-ct-type">Tipo</label>
            <select id="tt-ct-type" name="entity_type" class="input">
              <option value="user">Colega da Equipe</option>
              <option value="customer">Cliente do CRM</option>
              <option value="booking">Reserva</option>
            </select>
          </div>
          <div class="field" style="grid-column:1/-1">
            <label for="tt-ct-id">Selecionar item</label>
            <select id="tt-ct-id" name="entity_id" class="input" required></select>
          </div>
          <div class="field" style="grid-column:1/-1">
            <label for="tt-ct-note">Observação (opcional)</label>
            <input id="tt-ct-note" name="body" class="input" placeholder="Ex: Contato principal do grupo" />
          </div>
        </form>
      `,
      footerHtml: `
        <button type="button" class="btn" id="tt-ct-cancel">Cancelar</button>
        <button type="submit" form="tt-contact-form" class="btn btn-primary">Enviar Cartão</button>
      `,
      onMount(box) {
        const typeEl = box.querySelector('#tt-ct-type') as HTMLSelectElement;
        const idEl = box.querySelector('#tt-ct-id') as HTMLSelectElement;
        const populate = () => {
          const t = typeEl.value;
          if (t === 'user') {
            idEl.innerHTML = directory
              .map((u) => `<option value="${u.id}">${escapeHtml(u.name)} (${escapeHtml(u.role)})</option>`)
              .join('');
          } else if (t === 'customer') {
            idEl.innerHTML =
              custPage.items.length === 0
                ? '<option value="">Nenhum cliente cadastrado</option>'
                : custPage.items
                    .map((c) => `<option value="${c.id}">${escapeHtml(c.name)} — ${escapeHtml(c.phone || c.email)}</option>`)
                    .join('');
          } else {
            idEl.innerHTML =
              bookings.length === 0
                ? '<option value="">Nenhuma reserva cadastrada</option>'
                : bookings
                    .slice(0, 40)
                    .map((b) => `<option value="${b.id}">${escapeHtml(b.code)} — ${escapeHtml(b.title)} (${escapeHtml(b.destination)})</option>`)
                    .join('');
          }
        };
        populate();
        typeEl.addEventListener('change', populate);
        box.querySelector('#tt-ct-cancel')?.addEventListener('click', closeOverlay);
        box.querySelector('#tt-contact-form')?.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const fd = new FormData(ev.currentTarget as HTMLFormElement);
          const entityId = Number(fd.get('entity_id'));
          if (!entityId) {
            showToast('Selecione um item válido', 'error');
            return;
          }
          try {
            await apiRequest('POST', `/api/teamtalk/conversations/${convId}/messages`, {
              body: String(fd.get('body') ?? '').trim(),
              contact: { entity_type: String(fd.get('entity_type')), entity_id: entityId },
            });
            closeOverlay();
            await loadMeta();
            await loadMessages(convId);
            draw();
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Erro ao compartilhar contato', 'error');
          }
        });
      },
    });
  };

  const openMessageInfoModal = (msg: MessageDto): void => {
    openModal({
      title: 'Dados da mensagem',
      bodyHtml: `
        <div class="alert-banner" style="background:var(--chat-enviada);color:var(--text-primary)">
          <strong>${escapeHtml(msg.sender_name)}</strong> · ${escapeHtml(formatDateTime(msg.created_at))}
          <div style="margin-top:6px">${escapeHtml(msg.body || (msg.attachment ? `PDF: ${msg.attachment.file_name}` : 'Mensagem'))}</div>
        </div>
        <h4 style="margin:12px 0 8px">Leitura efetiva (${msg.read_by.length})</h4>
        ${
          msg.read_by.length === 0
            ? '<p class="muted">Nenhuma leitura confirmada ainda.</p>'
            : `<ul style="margin:0;padding-left:18px;display:grid;gap:6px">
                 ${msg.read_by.map((r) => `<li><strong>${escapeHtml(r.name)}</strong> — <span class="mono muted">${escapeHtml(formatDateTime(r.read_at))}</span></li>`).join('')}
               </ul>`
        }
      `,
      footerHtml: '<button type="button" class="btn btn-primary" id="tt-info-ok">Fechar</button>',
      onMount(box) {
        box.querySelector('#tt-info-ok')?.addEventListener('click', closeOverlay);
      },
    });
  };

  const openAddParticipantModal = (conv: ConversationSummary): void => {
    const existingIds = new Set(conv.participants.map((p) => p.id));
    const candidates = directory.filter((u) => !existingIds.has(u.id));
    openModal({
      title: `Adicionar participante — ${conv.title}`,
      bodyHtml:
        candidates.length === 0
          ? '<p class="muted">Todos os usuários ativos já participam desta conversa.</p>'
          : `<form id="tt-add-part" class="form-grid">
               <div class="field" style="grid-column:1/-1">
                 <label for="tt-part-sel">Colega</label>
                 <select id="tt-part-sel" name="user_id" class="input" required>
                   ${candidates.map((u) => `<option value="${u.id}">${escapeHtml(u.name)} (${escapeHtml(u.role)})</option>`).join('')}
                 </select>
               </div>
             </form>`,
      footerHtml:
        candidates.length === 0
          ? '<button type="button" class="btn" id="tt-ap-cancel">Fechar</button>'
          : `<button type="button" class="btn" id="tt-ap-cancel">Cancelar</button>
             <button type="submit" form="tt-add-part" class="btn btn-primary">Adicionar</button>`,
      onMount(box) {
        box.querySelector('#tt-ap-cancel')?.addEventListener('click', closeOverlay);
        box.querySelector('#tt-add-part')?.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const fd = new FormData(ev.currentTarget as HTMLFormElement);
          try {
            await apiRequest('POST', `/api/teamtalk/conversations/${conv.id}/participants`, {
              user_id: Number(fd.get('user_id')),
            });
            closeOverlay();
            showToast('Participante adicionado', 'success');
            await loadMeta();
            draw();
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Erro ao adicionar participante', 'error');
          }
        });
      },
    });
  };

  const filteredConversations = (): ConversationSummary[] => {
    const q = searchQuery.trim().toLowerCase();
    return conversations.filter((c) => {
      if (quickFilter === 'unread' && c.unread_count === 0) return false;
      if (quickFilter === 'favorite' && !c.is_favorite) return false;
      if (quickFilter === 'linked' && !c.booking_id && !c.quote_id) return false;
      if (q) {
        const text = `${c.title} ${c.last_message_preview} ${c.booking_code ?? ''} ${c.quote_code ?? ''}`.toLowerCase();
        if (!text.includes(q)) return false;
      }
      return true;
    });
  };

  const draw = (): void => {
    if (!isAlive) return;
    const totalUnread = conversations.reduce((sum, c) => sum + c.unread_count, 0);
    const activeConv = conversations.find((c) => c.id === selectedConvId) ?? null;

    const subbarHtml = `
      <div class="tt-subbar">
        <div class="tt-subtabs" role="tablist" aria-label="Áreas do TeamTalk">
          <button type="button" role="tab" aria-selected="${activeTab === 'conversas'}" class="tt-subtab ${activeTab === 'conversas' ? 'active' : ''}" data-tt-tab="conversas">
            Conversas ${totalUnread > 0 ? `<span class="tt-subtab-count">${totalUnread}</span>` : ''}
          </button>
          <button type="button" role="tab" aria-selected="${activeTab === 'board'}" class="tt-subtab ${activeTab === 'board' ? 'active' : ''}" data-tt-tab="board">
            Quadro Inbox
          </button>
          <button type="button" role="tab" aria-selected="${activeTab === 'contatos'}" class="tt-subtab ${activeTab === 'contatos' ? 'active' : ''}" data-tt-tab="contatos">
            Contatos (${directory.length})
          </button>
          <button type="button" role="tab" aria-selected="${activeTab === 'comunidades'}" class="tt-subtab ${activeTab === 'comunidades' ? 'active' : ''}" data-tt-tab="comunidades">
            Comunidades
          </button>
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="tt-btn-new">+ Nova conversa</button>
      </div>
    `;

    let bodyHtml: string;

    if (activeTab === 'board') {
      const cols: InboxStatus[] = ['aberta', 'em_andamento', 'aguardando', 'resolvida'];
      bodyHtml = `
        <div class="tt-board-wrap">
          <div class="toolbar">
            <div>
              <h2 style="margin:0;font-size:17px">Inbox Operacional (estilo Linear)</h2>
              <p class="muted" style="margin:4px 0 0;font-size:13px">Prioridade, situação e favoritos são privados por usuário.</p>
            </div>
          </div>
          <div class="kanban-board">
            ${cols
              .map((status) => {
                const items = conversations.filter((c) => c.inbox_status === status);
                return `
                  <section class="kanban-col">
                    <div class="kanban-col-head">
                      <span>${escapeHtml(STATUS_LABELS[status])}</span>
                      <span class="badge badge-neutral">${items.length}</span>
                    </div>
                    ${
                      items.length === 0
                        ? '<div class="muted" style="font-size:12px;padding:12px 4px">Nenhuma conversa</div>'
                        : items
                            .map(
                              (c) => `
                                <div class="kanban-card" data-board-open="${c.id}">
                                  <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                                    <strong>${c.is_favorite ? '★ ' : ''}${escapeHtml(c.title)}</strong>
                                    ${c.unread_count > 0 ? `<span class="tt-unread-pill">${c.unread_count}</span>` : ''}
                                  </div>
                                  <div class="muted" style="font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(c.last_message_preview)}</div>
                                  <div class="tt-conv-tags" style="margin-top:6px">
                                    <span class="badge ${PRIORITY_BADGE[c.inbox_priority]}">${escapeHtml(PRIORITY_LABELS[c.inbox_priority])}</span>
                                    ${c.booking_code ? `<span class="badge badge-info mono">${escapeHtml(c.booking_code)}</span>` : ''}
                                    ${c.quote_code ? `<span class="badge badge-neutral mono">${escapeHtml(c.quote_code)}</span>` : ''}
                                  </div>
                                </div>
                              `,
                            )
                            .join('')
                    }
                  </section>
                `;
              })
              .join('')}
          </div>
        </div>
      `;
    } else if (activeTab === 'contatos') {
      bodyHtml = `
        <div class="tt-board-wrap">
          <div class="card">
            <div class="card-header">
              <h2 class="card-title">Equipe da Agência</h2>
              <span class="muted">${directory.length} usuários ativos</span>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>Nome</th><th>E-mail</th><th>Perfil</th><th>Ação</th></tr></thead>
                <tbody>
                  ${directory
                    .map(
                      (u) => `
                        <tr>
                          <td><strong>${escapeHtml(u.name)}</strong> ${u.id === me.id ? '<span class="badge badge-neutral">você</span>' : ''}</td>
                          <td>${escapeHtml(u.email)}</td>
                          <td><span class="badge badge-info">${escapeHtml(u.role)}</span></td>
                          <td>
                            ${
                              u.id === me.id
                                ? '<span class="muted">—</span>'
                                : `<button type="button" class="btn btn-sm btn-primary" data-start-direct="${u.id}">Enviar mensagem</button>`
                            }
                          </td>
                        </tr>
                      `,
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      `;
    } else if (activeTab === 'comunidades') {
      const communities = conversations.filter((c) => c.kind === 'community' || c.kind === 'group');
      bodyHtml = `
        <div class="tt-board-wrap">
          <div class="grid-2">
            <div class="card">
              <div class="card-header">
                <h2 class="card-title">Comunidades & Grupos (${communities.length})</h2>
                <button type="button" class="btn btn-sm btn-primary" id="tt-new-community">+ Nova Comunidade</button>
              </div>
              ${
                communities.length === 0
                  ? '<p class="empty-state">Nenhuma comunidade ou grupo ainda. Crie um canal para sua operação ou plantão.</p>'
                  : `<div style="display:grid;gap:10px">
                       ${communities
                         .map(
                           (c) => `
                             <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px;border:1px solid var(--border-color);border-radius:var(--radius-sm)">
                               <div style="min-width:0">
                                 <strong>${escapeHtml(c.title)}</strong>
                                 <div class="muted" style="font-size:12px">${c.participants.length} participantes · ${escapeHtml(c.description ?? c.last_message_preview)}</div>
                               </div>
                               <button type="button" class="btn btn-sm" data-board-open="${c.id}">Abrir</button>
                             </div>
                           `,
                         )
                         .join('')}
                     </div>`
              }
            </div>
            <div class="card">
              <div class="card-header">
                <h2 class="card-title">Grupos de Liberação (${accessGroups.length})</h2>
              </div>
              ${
                accessGroups.length === 0
                  ? '<p class="empty-state">Nenhum grupo de liberação cadastrado. Administradores podem criar grupos em Equipe & RBAC.</p>'
                  : `<div style="display:grid;gap:10px">
                       ${accessGroups
                         .map(
                           (g) => `
                             <div style="padding:10px;border:1px solid var(--border-color);border-radius:var(--radius-sm)">
                               <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                                 <strong>${escapeHtml(g.name)}</strong>
                                 <span class="badge badge-info">${g.members.length} membros</span>
                               </div>
                               ${g.description ? `<p class="muted" style="margin:4px 0 6px;font-size:12.5px">${escapeHtml(g.description)}</p>` : ''}
                               <div class="muted" style="font-size:12px">${g.members.map((m) => escapeHtml(m.name)).join(', ') || 'Sem membros'}</div>
                             </div>
                           `,
                         )
                         .join('')}
                     </div>`
              }
            </div>
          </div>
        </div>
      `;
    } else {
      const list = filteredConversations();
      let lastDay = '';
      const msgsHtml =
        messages.length === 0
          ? '<div class="tt-chat-empty"><p>Nenhuma mensagem nesta conversa ainda. Envie um texto, um PDF, um contato ou uma enquete abaixo.</p></div>'
          : messages
              .map((m) => {
                const mine = m.sender_id === me.id;
                const dLabel = dayLabel(m.created_at);
                const sepHtml = dLabel !== lastDay ? `<div class="tt-day-sep"><span>${escapeHtml(dLabel)}</span></div>` : '';
                lastDay = dLabel;

                const otherReads = m.read_by.filter((r) => r.user_id !== m.sender_id);
                const tickHtml = mine
                  ? `<span class="tt-tick ${otherReads.length > 0 ? 'read' : ''}" title="${otherReads.length > 0 ? `Lida por ${otherReads.length}` : 'Enviada'}">${otherReads.length > 0 ? '✓✓' : '✓'}</span>`
                  : '';

                let innerHtml = '';
                if (m.deleted) {
                  innerHtml = '<p>Mensagem apagada</p>';
                } else {
                  if (m.reply_to) {
                    innerHtml += `<div class="tt-quote-preview"><strong>${escapeHtml(m.reply_to.sender_name)}</strong><span>${escapeHtml(m.reply_to.preview)}</span></div>`;
                  }
                  if (m.attachment) {
                    innerHtml += `
                      <div class="tt-pdf-card">
                        <div class="tt-pdf-icon" aria-hidden="true">PDF</div>
                        <div class="tt-pdf-info">
                          <strong>${escapeHtml(m.attachment.file_name)}</strong>
                          <span>Documento PDF · ${formatBytes(m.attachment.size_bytes)}</span>
                        </div>
                        <button type="button" class="btn btn-sm btn-primary" data-dl-pdf="${m.attachment.id}" data-dl-name="${escapeHtml(m.attachment.file_name)}">Baixar</button>
                      </div>
                    `;
                  }
                  if (m.contact) {
                    innerHtml += `
                      <div class="tt-contact-card">
                        <div class="tt-avatar sm" aria-hidden="true">${escapeHtml(initials(m.contact.title))}</div>
                        <div>
                          <strong>${escapeHtml(m.contact.title)}</strong>
                          <span class="muted" style="font-size:12px">${escapeHtml(m.contact.subtitle)}</span>
                          ${m.contact.detail ? `<span class="muted" style="font-size:11.5px">${escapeHtml(m.contact.detail)}</span>` : ''}
                        </div>
                        <a class="btn btn-sm" href="${escapeHtml(m.contact.link_hash)}">Abrir</a>
                      </div>
                    `;
                  }
                  if (m.poll) {
                    const p = m.poll;
                    innerHtml += `
                      <div class="tt-poll-box">
                        <div class="tt-poll-question">${escapeHtml(p.question)}</div>
                        <small class="muted">${p.allow_multiple ? 'Múltipla escolha' : 'Escolha única'} · ${p.total_votes} voto(s) ${p.closed ? '· Encerrada' : ''}</small>
                        ${p.options
                          .map(
                            (opt) => `
                              <button type="button" class="tt-poll-opt" data-vote-poll="${p.id}" data-vote-opt="${opt.id}" data-voted="${opt.voted_by_me}" ${p.closed ? 'disabled' : ''}>
                                <span class="tt-poll-bar" style="width:${opt.percentage}%"></span>
                                <span>${opt.voted_by_me ? '✓ ' : ''}${escapeHtml(opt.option_text)}</span>
                                <span class="mono" style="font-size:12px">${opt.votes_count} (${opt.percentage}%)</span>
                              </button>
                            `,
                          )
                          .join('')}
                        ${
                          !p.closed && (mine || activeConv?.my_role === 'owner')
                            ? `<button type="button" class="tt-mini-act" data-close-poll="${p.id}" style="justify-self:start;color:var(--cor-link)">Encerrar enquete</button>`
                            : ''
                        }
                      </div>
                    `;
                  }
                  if (m.body && m.message_type !== 'poll') {
                    innerHtml += `<p>${escapeHtml(m.body)}</p>`;
                  }
                }

                return `
                  ${sepHtml}
                  <div class="tt-msg-row ${mine ? 'mine' : ''}">
                    ${!mine ? `<div class="tt-avatar sm" aria-hidden="true">${escapeHtml(initials(m.sender_name))}</div>` : ''}
                    <article class="tt-bubble ${mine ? 'mine' : ''} ${m.deleted ? 'deleted' : ''}">
                      ${!mine ? `<span class="tt-bubble-author">${escapeHtml(m.sender_name)}</span>` : ''}
                      ${innerHtml}
                      <div class="tt-bubble-foot">
                        ${
                          !m.deleted
                            ? `<div class="tt-bubble-actions">
                                 <button type="button" class="tt-mini-act" data-reply-msg="${m.id}">Responder</button>
                                 <button type="button" class="tt-mini-act" data-info-msg="${m.id}">Leitura</button>
                                 ${mine || activeConv?.my_role === 'owner' ? `<button type="button" class="tt-mini-act" data-del-msg="${m.id}">Apagar</button>` : ''}
                               </div>`
                            : ''
                        }
                        <time datetime="${escapeHtml(m.created_at)}">${escapeHtml(shortTime(m.created_at))}</time>
                        ${tickHtml}
                      </div>
                    </article>
                  </div>
                `;
              })
              .join('');

      bodyHtml = `
        <div class="tt-workspace ${listCollapsed ? 'list-collapsed' : ''} ${activeConv ? 'has-active' : ''}">
          <aside class="tt-list-pane" aria-label="Lista de conversas">
            <div class="tt-list-head">
              <h2>Inbox (${list.length})</h2>
              <button type="button" class="btn btn-sm tt-only-desktop" id="tt-toggle-list-in" aria-label="Recolher lista">«</button>
            </div>
            <div class="tt-search-box">
              ${iconSvg('search')}
              <input id="tt-search-input" type="search" placeholder="Buscar conversa, reserva ou mensagem..." value="${escapeHtml(searchQuery)}" aria-label="Buscar conversas" />
            </div>
            <div class="tt-filter-chips">
              <button type="button" class="tt-chip ${quickFilter === 'all' ? 'active' : ''}" data-tt-filter="all">Todas</button>
              <button type="button" class="tt-chip ${quickFilter === 'unread' ? 'active' : ''}" data-tt-filter="unread">Não lidas</button>
              <button type="button" class="tt-chip ${quickFilter === 'favorite' ? 'active' : ''}" data-tt-filter="favorite">★ Favoritas</button>
              <button type="button" class="tt-chip ${quickFilter === 'linked' ? 'active' : ''}" data-tt-filter="linked">Reservas/Cotações</button>
            </div>
            <ul class="tt-list-scroll">
              ${
                list.length === 0
                  ? '<li class="empty-state">Nenhuma conversa encontrada. Clique em <strong>+ Nova conversa</strong> para começar.</li>'
                  : list
                      .map(
                        (c) => `
                          <li>
                            <button type="button" class="tt-conv-item ${c.id === selectedConvId ? 'active' : ''}" data-select-conv="${c.id}">
                              <div class="tt-avatar" aria-hidden="true">${escapeHtml(initials(c.title))}</div>
                              <div class="tt-conv-meta">
                                <div class="tt-conv-top">
                                  <span class="tt-conv-name">${c.is_favorite ? '★ ' : ''}${escapeHtml(c.title)}</span>
                                  <time class="tt-conv-time ${c.unread_count > 0 ? 'unread' : ''}">${escapeHtml(shortTime(c.last_message_at))}</time>
                                </div>
                                <div class="tt-conv-preview-row">
                                  <span class="tt-conv-preview">${escapeHtml(c.last_message_preview)}</span>
                                  ${c.unread_count > 0 ? `<span class="tt-unread-pill">${c.unread_count}</span>` : ''}
                                </div>
                                <div class="tt-conv-tags">
                                  <span class="badge ${PRIORITY_BADGE[c.inbox_priority]}">${escapeHtml(PRIORITY_LABELS[c.inbox_priority])}</span>
                                  <span class="badge badge-neutral">${escapeHtml(STATUS_LABELS[c.inbox_status])}</span>
                                  ${c.booking_code ? `<span class="badge badge-info mono">${escapeHtml(c.booking_code)}</span>` : ''}
                                  ${c.quote_code ? `<span class="badge badge-info mono">${escapeHtml(c.quote_code)}</span>` : ''}
                                </div>
                              </div>
                            </button>
                          </li>
                        `,
                      )
                      .join('')
              }
            </ul>
          </aside>

          <section class="tt-chat-pane" aria-label="Conversa ativa">
            ${
              !activeConv
                ? `<div class="tt-chat-empty">
                     ${listCollapsed ? '<button type="button" class="btn btn-sm" id="tt-open-list-btn">Mostrar lista de conversas</button>' : ''}
                     <h3 style="margin:0">Selecione uma conversa</h3>
                     <p>Converse com a equipe em tempo real, compartilhe PDFs validados, contatos do CRM e enquetes operacionais.</p>
                     <button type="button" class="btn btn-primary" id="tt-empty-new">+ Iniciar conversa</button>
                   </div>`
                : `
                  <header class="tt-chat-header">
                    <div class="tt-chat-header-left">
                      <button type="button" class="tt-icon-btn tt-only-mobile" id="tt-back-list" aria-label="Voltar para a lista">${iconSvg('back')}</button>
                      ${listCollapsed ? `<button type="button" class="tt-icon-btn tt-only-desktop" id="tt-open-list-btn" aria-label="Mostrar lista">»</button>` : ''}
                      <div class="tt-avatar sm" aria-hidden="true">${escapeHtml(initials(activeConv.title))}</div>
                      <div class="tt-chat-title-wrap">
                        <strong>${escapeHtml(activeConv.title)}</strong>
                        <span>${activeConv.participants.map((p) => escapeHtml(p.name)).join(', ')}</span>
                      </div>
                    </div>
                    <div class="tt-chat-controls">
                      ${activeConv.booking_id ? `<a class="btn btn-sm" href="#/bookings/${activeConv.booking_id}">Abrir Reserva</a>` : ''}
                      ${activeConv.quote_id ? `<a class="btn btn-sm" href="#/quotes/${activeConv.quote_id}">Abrir Cotação</a>` : ''}
                      <select id="tt-inbox-status" class="input" style="width:auto;padding:4px 8px;font-size:12.5px" aria-label="Situação privada na Inbox">
                        ${(['aberta', 'em_andamento', 'aguardando', 'resolvida'] as const)
                          .map((s) => `<option value="${s}" ${activeConv.inbox_status === s ? 'selected' : ''}>${STATUS_LABELS[s]}</option>`)
                          .join('')}
                      </select>
                      <select id="tt-inbox-prio" class="input" style="width:auto;padding:4px 8px;font-size:12.5px" aria-label="Prioridade privada na Inbox">
                        ${(['baixa', 'normal', 'alta', 'urgente'] as const)
                          .map((p) => `<option value="${p}" ${activeConv.inbox_priority === p ? 'selected' : ''}>${PRIORITY_LABELS[p]}</option>`)
                          .join('')}
                      </select>
                      <button type="button" class="tt-icon-btn ${activeConv.is_favorite ? 'fav-active' : ''}" id="tt-fav-btn" aria-label="${activeConv.is_favorite ? 'Remover dos favoritos' : 'Marcar como favorita'}" aria-pressed="${activeConv.is_favorite}">
                        ${iconSvg('star')}
                      </button>
                      ${activeConv.kind !== 'direct' ? `<button type="button" class="btn btn-sm" id="tt-add-member">+ Membro</button>` : ''}
                    </div>
                  </header>

                  <div class="tt-messages" id="tt-messages-scroll">${msgsHtml}</div>

                  <div class="tt-composer">
                    ${
                      replyingTo
                        ? `<div class="tt-reply-banner">
                             <div><strong>Respondendo a ${escapeHtml(replyingTo.sender_name)}</strong>: ${escapeHtml((replyingTo.body || 'Anexo').slice(0, 100))}</div>
                             <button type="button" class="btn btn-sm" id="tt-cancel-reply">×</button>
                           </div>`
                        : ''
                    }
                    <div id="tt-upload-error" role="alert" class="alert-banner danger" hidden></div>
                    <form id="tt-send-form" class="tt-composer-row">
                      <input type="file" id="tt-pdf-input" accept=".pdf,application/pdf" hidden />
                      <div class="tt-plus-wrap">
                        <button type="button" class="tt-round-btn" id="tt-plus-btn" aria-label="Anexar PDF, contato ou enquete" aria-expanded="${attachMenuOpen}">
                          ${iconSvg('plus')}
                        </button>
                        <div class="tt-attach-menu" id="tt-attach-menu" ${attachMenuOpen ? '' : 'hidden'}>
                          <button type="button" id="tt-act-pdf">${iconSvg('pdf')}<span>Documento PDF</span></button>
                          <button type="button" id="tt-act-contact">${iconSvg('crm')}<span>Contato / Reserva</span></button>
                          <button type="button" id="tt-act-poll">${iconSvg('poll')}<span>Enquete</span></button>
                        </div>
                      </div>
                      <textarea id="tt-msg-input" rows="1" placeholder="Escreva uma mensagem..." aria-label="Mensagem"></textarea>
                      <button type="submit" class="tt-round-btn" id="tt-send-btn" aria-label="Enviar mensagem">${iconSvg('send')}</button>
                    </form>
                  </div>
                `
            }
          </section>
        </div>
      `;
    }

    container.innerHTML = `<div class="tt-page">${subbarHtml}${bodyHtml}</div>`;

    // Bindings
    container.querySelectorAll('[data-tt-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = (btn as HTMLElement).dataset.ttTab as typeof activeTab;
        attachMenuOpen = false;
        draw();
      });
    });

    container.querySelector('#tt-btn-new')?.addEventListener('click', () => openNewConversationModal());
    container.querySelector('#tt-empty-new')?.addEventListener('click', () => openNewConversationModal());
    container.querySelector('#tt-new-community')?.addEventListener('click', () => openNewConversationModal({ kind: 'community' }));

    container.querySelector('#tt-toggle-list-in')?.addEventListener('click', () => {
      listCollapsed = true;
      draw();
    });
    container.querySelector('#tt-open-list-btn')?.addEventListener('click', () => {
      listCollapsed = false;
      draw();
    });
    container.querySelector('#tt-back-list')?.addEventListener('click', () => {
      selectedConvId = null;
      draw();
    });

    const searchInp = container.querySelector<HTMLInputElement>('#tt-search-input');
    searchInp?.addEventListener('input', () => {
      searchQuery = searchInp.value;
      const pos = searchInp.selectionStart ?? searchQuery.length;
      draw();
      const nextInp = container.querySelector<HTMLInputElement>('#tt-search-input');
      nextInp?.focus();
      nextInp?.setSelectionRange(pos, pos);
    });

    container.querySelectorAll('[data-tt-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        quickFilter = (btn as HTMLElement).dataset.ttFilter as typeof quickFilter;
        draw();
      });
    });

    const selectConv = async (cid: number) => {
      selectedConvId = cid;
      replyingTo = null;
      attachMenuOpen = false;
      activeTab = 'conversas';
      await loadMessages(cid);
      draw();
    };

    container.querySelectorAll('[data-select-conv]').forEach((btn) => {
      btn.addEventListener('click', () => void selectConv(Number((btn as HTMLElement).dataset.selectConv)));
    });
    container.querySelectorAll('[data-board-open]').forEach((el) => {
      el.addEventListener('click', () => void selectConv(Number((el as HTMLElement).dataset.boardOpen)));
    });

    container.querySelectorAll('[data-start-direct]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const uid = Number((btn as HTMLElement).dataset.startDirect);
        try {
          const conv = await apiRequest<ConversationSummary>('POST', '/api/teamtalk/conversations', {
            kind: 'direct',
            participant_ids: [uid],
          });
          await loadMeta();
          await selectConv(conv.id);
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao abrir conversa direta', 'error');
        }
      });
    });

    if (activeConv && activeTab === 'conversas') {
      const msgBox = container.querySelector('#tt-messages-scroll');
      if (msgBox) msgBox.scrollTop = msgBox.scrollHeight;

      container.querySelector<HTMLSelectElement>('#tt-inbox-status')?.addEventListener('change', async (ev) => {
        const val = (ev.currentTarget as HTMLSelectElement).value as InboxStatus;
        await apiRequest('PATCH', `/api/teamtalk/conversations/${activeConv.id}/inbox`, { inbox_status: val });
        activeConv.inbox_status = val;
        showToast(`Situação atualizada: ${STATUS_LABELS[val]}`, 'success');
        draw();
      });

      container.querySelector<HTMLSelectElement>('#tt-inbox-prio')?.addEventListener('change', async (ev) => {
        const val = (ev.currentTarget as HTMLSelectElement).value as InboxPriority;
        await apiRequest('PATCH', `/api/teamtalk/conversations/${activeConv.id}/inbox`, { inbox_priority: val });
        activeConv.inbox_priority = val;
        showToast(`Prioridade atualizada: ${PRIORITY_LABELS[val]}`, 'success');
        draw();
      });

      container.querySelector('#tt-fav-btn')?.addEventListener('click', async () => {
        const next = !activeConv.is_favorite;
        await apiRequest('PATCH', `/api/teamtalk/conversations/${activeConv.id}/inbox`, { is_favorite: next });
        activeConv.is_favorite = next;
        draw();
      });

      container.querySelector('#tt-add-member')?.addEventListener('click', () => openAddParticipantModal(activeConv));

      container.querySelector('#tt-cancel-reply')?.addEventListener('click', () => {
        replyingTo = null;
        draw();
      });

      const plusBtn = container.querySelector('#tt-plus-btn');
      const attachMenu = container.querySelector<HTMLElement>('#tt-attach-menu');
      plusBtn?.addEventListener('click', () => {
        attachMenuOpen = !attachMenuOpen;
        if (attachMenu) attachMenu.hidden = !attachMenuOpen;
        plusBtn.setAttribute('aria-expanded', String(attachMenuOpen));
      });

      const pdfInput = container.querySelector<HTMLInputElement>('#tt-pdf-input');
      const uploadErr = container.querySelector<HTMLElement>('#tt-upload-error');
      container.querySelector('#tt-act-pdf')?.addEventListener('click', () => {
        attachMenuOpen = false;
        if (attachMenu) attachMenu.hidden = true;
        pdfInput?.click();
      });

      pdfInput?.addEventListener('change', async () => {
        const file = pdfInput.files?.[0];
        pdfInput.value = '';
        if (!file) return;
        if (uploadErr) uploadErr.hidden = true;
        try {
          await apiUploadBinary<MessageDto>(
            `/api/teamtalk/conversations/${activeConv.id}/attachments${replyingTo ? `?reply_to_id=${replyingTo.id}` : ''}`,
            file,
          );
          replyingTo = null;
          showToast(`PDF "${file.name}" enviado!`, 'success');
          await loadMeta();
          await loadMessages(activeConv.id);
          draw();
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Arquivo não aceito: somente documentos PDF são permitidos.';
          if (uploadErr) {
            uploadErr.textContent = msg;
            uploadErr.hidden = false;
          }
          showToast(msg, 'error');
        }
      });

      container.querySelector('#tt-act-contact')?.addEventListener('click', () => {
        attachMenuOpen = false;
        if (attachMenu) attachMenu.hidden = true;
        void openContactShareModal(activeConv.id);
      });

      container.querySelector('#tt-act-poll')?.addEventListener('click', () => {
        attachMenuOpen = false;
        if (attachMenu) attachMenu.hidden = true;
        openPollModal(activeConv.id);
      });

      const textarea = container.querySelector<HTMLTextAreaElement>('#tt-msg-input');
      const sendCurrent = async () => {
        const text = textarea?.value.trim() ?? '';
        if (!text) return;
        if (textarea) textarea.value = '';
        try {
          await apiRequest('POST', `/api/teamtalk/conversations/${activeConv.id}/messages`, {
            body: text,
            reply_to_id: replyingTo?.id,
          });
          replyingTo = null;
          await loadMeta();
          await loadMessages(activeConv.id);
          draw();
          container.querySelector<HTMLTextAreaElement>('#tt-msg-input')?.focus();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao enviar mensagem', 'error');
        }
      };

      textarea?.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          void sendCurrent();
        }
      });
      container.querySelector('#tt-send-form')?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        void sendCurrent();
      });

      container.querySelectorAll('[data-reply-msg]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const mid = Number((btn as HTMLElement).dataset.replyMsg);
          replyingTo = messages.find((m) => m.id === mid) ?? null;
          draw();
          container.querySelector<HTMLTextAreaElement>('#tt-msg-input')?.focus();
        });
      });

      container.querySelectorAll('[data-info-msg]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const mid = Number((btn as HTMLElement).dataset.infoMsg);
          const msg = messages.find((m) => m.id === mid);
          if (msg) openMessageInfoModal(msg);
        });
      });

      container.querySelectorAll('[data-del-msg]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const mid = Number((btn as HTMLElement).dataset.delMsg);
          if (!(await confirmDialog('Apagar esta mensagem para todos na conversa?'))) return;
          try {
            await apiRequest('DELETE', `/api/teamtalk/messages/${mid}`);
            await loadMeta();
            await loadMessages(activeConv.id);
            draw();
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Erro ao apagar mensagem', 'error');
          }
        });
      });

      container.querySelectorAll('[data-dl-pdf]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const aid = Number((btn as HTMLElement).dataset.dlPdf);
          const name = (btn as HTMLElement).dataset.dlName ?? 'documento.pdf';
          try {
            await apiDownload(`/api/teamtalk/attachments/${aid}`, name);
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Erro ao baixar PDF', 'error');
          }
        });
      });

      container.querySelectorAll('[data-vote-poll]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const pid = Number((btn as HTMLElement).dataset.votePoll);
          const oid = Number((btn as HTMLElement).dataset.voteOpt);
          try {
            await apiRequest('POST', `/api/teamtalk/polls/${pid}/vote`, { option_id: oid });
            await loadMessages(activeConv.id);
            draw();
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Erro ao registrar voto', 'error');
          }
        });
      });

      container.querySelectorAll('[data-close-poll]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const pid = Number((btn as HTMLElement).dataset.closePoll);
          if (!(await confirmDialog('Encerrar esta enquete? Não será possível votar depois.'))) return;
          try {
            await apiRequest('POST', `/api/teamtalk/polls/${pid}/close`, {});
            await loadMessages(activeConv.id);
            draw();
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Erro ao encerrar enquete', 'error');
          }
        });
      });
    }
  };

  await loadMeta();
  if (selectedConvId) {
    await loadMessages(selectedConvId);
  }
  draw();

  if (initialBookingId) {
    const existing = conversations.find((c) => c.booking_id === initialBookingId);
    if (existing) {
      selectedConvId = existing.id;
      await loadMessages(existing.id);
      draw();
    } else {
      openNewConversationModal({ kind: 'booking', booking_id: initialBookingId });
    }
  } else if (initialQuoteId) {
    const existing = conversations.find((c) => c.quote_id === initialQuoteId);
    if (existing) {
      selectedConvId = existing.id;
      await loadMessages(existing.id);
      draw();
    } else {
      openNewConversationModal({ kind: 'quote', quote_id: initialQuoteId });
    }
  }

  activeUnsubscribe = subscribeRealtime((ev) => {
    if (!container.isConnected) {
      isAlive = false;
      if (activeUnsubscribe) {
        activeUnsubscribe();
        activeUnsubscribe = null;
      }
      return;
    }
    if (
      ev.type === 'message.created' ||
      ev.type === 'message.deleted' ||
      ev.type === 'poll.updated' ||
      ev.type === 'conversation.read'
    ) {
      void loadMeta().then(async () => {
        if (selectedConvId && ev.conversation_id === selectedConvId) {
          await loadMessages(selectedConvId);
        }
        draw();
      });
    }
  });
}
