import { apiDownload, apiRequest } from '../api.js';
import type { HashRouter } from '../router.js';
import { hasAnyRole } from '../state.js';
import {
  escapeHtml,
  formatDate,
  formatMoney,
  openShareLinkModal,
  showToast,
  statusBadge,
} from '../ui.js';
import { bindBookingFinanceActions, renderBookingFinance } from './bookings/finance.js';
import { bindBookingFollowUpActions, renderBookingCare, renderBookingPostSale } from './bookings/follow_up.js';
import {
  bindBookingOperationsActions,
  bindBookingVoucherActions,
  renderBookingOperations,
  renderBookingReadiness,
  renderBookingVoucher,
} from './bookings/predeparture.js';
import type { BookingDetail, BookingTravelerOption, ReadinessResult, VoucherResult } from './bookings/types.js';

const BOOKING_FLOW = ['pendente', 'confirmada', 'emitida', 'em_viagem', 'concluida'];

function nextBookingStatus(current: string): string | null {
  const idx = BOOKING_FLOW.indexOf(current);
  if (idx === -1 || idx >= BOOKING_FLOW.length - 1) return null;
  return BOOKING_FLOW[idx + 1] ?? null;
}

export async function renderBookingsListPage(
  container: HTMLElement,
  router: HashRouter,
): Promise<void> {
  let statusFilter = '';
  let destFilter = '';

  const draw = async (): Promise<void> => {
    const qs = new URLSearchParams();
    if (statusFilter) qs.set('status', statusFilter);
    if (destFilter) qs.set('destination', destFilter);

    const [bookings, custRes] = await Promise.all([
      apiRequest<BookingDetail[]>('GET', `/api/bookings?${qs.toString()}`),
      apiRequest<{ items: Array<{ id: number; name: string }> }>('GET', '/api/customers?limit=100'),
    ]);
    const custMap = new Map(custRes.items.map((c) => [c.id, c.name]));

    container.innerHTML = `
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Reservas & Operações de Viagem (${bookings.length})</h2>
        </div>
        <div class="toolbar">
          <div class="toolbar-filters">
            <select id="bk-status" class="input" style="width:170px">
              <option value="">Todos os status</option>
              ${['pendente', 'confirmada', 'emitida', 'em_viagem', 'concluida', 'cancelada']
                .map((s) => `<option value="${s}" ${statusFilter === s ? 'selected' : ''}>${s}</option>`)
                .join('')}
            </select>
            <input id="bk-dest" class="input" style="width:210px" placeholder="Filtrar destino..." value="${escapeHtml(destFilter)}" />
            <button id="bk-apply" class="btn btn-primary">Filtrar</button>
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Código</th>
                <th>Cliente</th>
                <th>Viagem / Destino</th>
                <th>Embarque / Retorno</th>
                <th class="text-right">Venda</th>
                <th class="text-right">Pago</th>
                <th>Status</th>
                <th>Ação</th>
              </tr>
            </thead>
            <tbody>
              ${
                bookings.length === 0
                  ? '<tr><td colspan="8" class="empty-state">Nenhuma reserva neste filtro. Veja as cotações para iniciar uma reserva. <a class="btn btn-primary btn-sm" href="#/quotes">Ver cotações</a></td></tr>'
                  : bookings
                      .map(
                        (b) => `<tr>
                          <td class="mono"><strong>${escapeHtml(b.code)}</strong></td>
                          <td>${escapeHtml(custMap.get(b.customer_id) ?? `#${b.customer_id}`)}</td>
                          <td><strong>${escapeHtml(b.title)}</strong><div class="muted">${escapeHtml(b.destination)} (${escapeHtml(b.country)})</div></td>
                          <td class="mono">${formatDate(b.departure_date)} → ${formatDate(b.return_date)}</td>
                          <td class="text-right mono">${formatMoney(b.total_sell_cents)}</td>
                          <td class="text-right mono">${formatMoney(b.total_paid_cents)}</td>
                          <td>${statusBadge(b.status)}</td>
                          <td><button type="button" class="btn btn-sm btn-primary" data-open-bk="${b.id}">Gerenciar</button></td>
                        </tr>`,
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </div>
    `;

    container.querySelector('#bk-apply')?.addEventListener('click', () => {
      statusFilter = (container.querySelector('#bk-status') as HTMLSelectElement).value;
      destFilter = (container.querySelector('#bk-dest') as HTMLInputElement).value.trim();
      void draw();
    });

    container.querySelectorAll('[data-open-bk]').forEach((btn) => {
      btn.addEventListener('click', () => {
        router.navigate(`/bookings/${(btn as HTMLElement).dataset.openBk}`);
      });
    });
  };

  await draw();
}

export async function renderBookingDetailPage(
  container: HTMLElement,
  bookingId: number,
  router: HashRouter,
): Promise<void> {
  let activeTab: 'ops' | 'readiness' | 'voucher' | 'finance' | 'postsale' | 'care' = 'ops';
  let latestDraw = 0;

  const canPnr = hasAnyRole(['admin', 'gerente', 'operacional']);
  const canStatus = hasAnyRole(['admin', 'gerente', 'operacional', 'consultor']);
  const canAssignTraveler = hasAnyRole(['admin', 'gerente', 'consultor', 'operacional']);
  const canFinance = hasAnyRole(['admin', 'gerente', 'financeiro', 'consultor']);
  const canPayOrCancel = hasAnyRole(['admin', 'gerente', 'financeiro']);

  const draw = async (): Promise<void> => {
    const drawId = ++latestDraw;
    const tab = activeTab;
    const [b, rooming, readiness, dre, allTravelers] = await Promise.all([
      apiRequest<BookingDetail>('GET', `/api/bookings/${bookingId}`),
      tab === 'ops'
        ? apiRequest<VoucherResult['rooming']>('GET', `/api/bookings/${bookingId}/rooms`)
        : { rooms: [], unassigned_travelers: [] },
      apiRequest<ReadinessResult>('GET', `/api/bookings/${bookingId}/readiness`),
      tab === 'finance' && canPayOrCancel
        ? apiRequest<Record<string, unknown>>('GET', `/api/bookings/${bookingId}/dre`)
        : {},
      tab === 'ops'
        ? apiRequest<BookingTravelerOption[]>('GET', '/api/travelers')
        : [],
    ]);
    if (drawId !== latestDraw) return;

    const nextSt = nextBookingStatus(b.status);
    const currentIdx = BOOKING_FLOW.indexOf(b.status);
    const stepperHtml =
      b.status === 'cancelada'
        ? '<div class="stepper"><span class="step-pill cancelled">CANCELADA</span></div>'
        : `<div class="stepper">
            ${BOOKING_FLOW.map((st, idx) => {
              const cls = idx < currentIdx ? 'done' : idx === currentIdx ? 'current' : '';
              return `<span class="step-pill ${cls}">${st.replace(/_/g, ' ').toUpperCase()}</span>`;
            }).join('')}
          </div>`;

    let tabBodyHtml: string;
    switch (tab) {
      case 'ops':
        tabBodyHtml = renderBookingOperations(b, rooming, canPnr, canAssignTraveler);
        break;
      case 'readiness':
        tabBodyHtml = renderBookingReadiness(readiness);
        break;
      case 'voucher':
        tabBodyHtml = await renderBookingVoucher(bookingId);
        break;
      case 'finance':
        tabBodyHtml = renderBookingFinance(b, dre, canFinance, canPayOrCancel);
        break;
      case 'postsale':
        tabBodyHtml = await renderBookingPostSale(bookingId, b);
        break;
      case 'care':
        tabBodyHtml = await renderBookingCare(bookingId, b, canAssignTraveler);
        break;
    }
    if (drawId !== latestDraw) return;

    container.innerHTML = `
      <div class="toolbar no-print">
        <button type="button" class="btn" id="btn-back-bk">← Reservas</button>
        <div class="btn-group">
          <a class="btn" href="#/teamtalk?booking_id=${bookingId}">Chat TeamTalk</a>
          <button type="button" class="btn" id="btn-export-ics">Baixar .ics</button>
          ${b.status !== 'cancelada' && canAssignTraveler ? '<button type="button" class="btn" id="btn-share-bk">Link Voucher p/ Cliente</button>' : ''}
          ${nextSt && canStatus ? `<button type="button" class="btn btn-primary" id="btn-next-st">Avançar para '${nextSt.replace(/_/g, ' ')}'</button>` : ''}
        </div>
      </div>

      ${stepperHtml}

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Reserva</div>
          <div class="kpi-value mono">${escapeHtml(b.code)}</div>
          <div class="kpi-sub">${escapeHtml(b.destination)} (${escapeHtml(b.country)}) | ${statusBadge(b.status)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Período da Viagem</div>
          <div class="kpi-value" style="font-size:17px">${formatDate(b.departure_date)} → ${formatDate(b.return_date)}</div>
          <div class="kpi-sub">${b.is_international ? 'Internacional' : 'Nacional'} ${b.cost_center_code ? `| CC: ${escapeHtml(b.cost_center_code)}` : ''}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Total Venda vs. Pago</div>
          <div class="kpi-value">${formatMoney(b.total_sell_cents)}</div>
          <div class="kpi-sub">Recebido: ${formatMoney(b.total_paid_cents)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Readiness Pré-Embarque</div>
          <div class="kpi-value ${readiness.ready ? 'text-success' : 'text-danger'}">${readiness.ready ? 'Pronta' : `${readiness.blockers.length} Bloqueio(s)`}</div>
          <div class="kpi-sub">${b.travelers.length} viajante(s) | ${b.items.length} serviço(s)</div>
        </div>
      </div>

      <div class="tabs no-print">
        <button class="tab-btn ${tab === 'ops' ? 'active' : ''}" data-bk-tab="ops">Operação, PNR & Rooming</button>
        <button class="tab-btn ${tab === 'readiness' ? 'active' : ''}" data-bk-tab="readiness">Conformidade Pré-Embarque</button>
        <button class="tab-btn ${tab === 'voucher' ? 'active' : ''}" data-bk-tab="voucher">Voucher / Dossiê</button>
        <button class="tab-btn ${tab === 'finance' ? 'active' : ''}" data-bk-tab="finance">Financeiro, DRE & Cancelamento</button>
        <button class="tab-btn ${tab === 'postsale' ? 'active' : ''}" data-bk-tab="postsale">Ocorrências & NPS</button>
        <button class="tab-btn ${tab === 'care' ? 'active' : ''}" data-bk-tab="care">Seguros, Notas & Reembolsos</button>
      </div>

      ${tabBodyHtml}
    `;

    container.querySelector('#btn-back-bk')?.addEventListener('click', () => router.navigate('/bookings'));
    container.querySelector('#btn-export-ics')?.addEventListener('click', async () => {
      try {
        await apiDownload(`/api/bookings/${bookingId}/calendar.ics`, `${b.code.toLowerCase()}.ics`);
        showToast('Arquivo .ics baixado', 'success');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Erro ao exportar .ics', 'error');
      }
    });
    container.querySelector('#btn-share-bk')?.addEventListener('click', async () => {
      try {
        const link = await apiRequest<{ token: string; public_hash: string; expires_at: string }>(
          'POST',
          `/api/bookings/${bookingId}/share-link`,
          {},
        );
        openShareLinkModal(
          `Voucher Público — ${b.code}`,
          link,
          () => draw(),
          async (token) => {
            await apiRequest('DELETE', `/api/share-links/${encodeURIComponent(token)}`);
          },
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Erro ao gerar link de voucher', 'error');
      }
    });
    container.querySelectorAll('[data-bk-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = (btn as HTMLElement).dataset.bkTab as typeof activeTab;
        const refresh = draw();
        const drawId = latestDraw;
        void refresh.catch((err: unknown) => {
          if (drawId === latestDraw) showToast(err instanceof Error ? err.message : 'Erro ao carregar a aba', 'error');
        });
      });
    });

    container.querySelector('#btn-next-st')?.addEventListener('click', async () => {
      if (!nextSt) return;
      try {
        await apiRequest('PATCH', `/api/bookings/${bookingId}/status`, { status: nextSt });
        showToast(`Reserva avançada para '${nextSt}'`, 'success');
        await draw();
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Erro ao alterar status', 'error');
      }
    });

    bindBookingVoucherActions(container, bookingId, b);
    bindBookingOperationsActions(container, bookingId, b, allTravelers, draw);
    bindBookingFinanceActions(container, bookingId, b, draw);
    bindBookingFollowUpActions(container, bookingId, b, draw);
  };

  await draw();
}
