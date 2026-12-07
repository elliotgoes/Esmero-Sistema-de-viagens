import { apiDownload, apiRequest } from '../api.js';
import type { HashRouter } from '../router.js';
import { hasAnyRole } from '../state.js';
import {
  buildWhatsAppUrl,
  closeOverlay,
  confirmDialog,
  escapeHtml,
  formatDate,
  formatDateTime,
  formatDocument,
  formatMoney,
  openModal,
  openShareLinkModal,
  parseMoneyToCents,
  showToast,
  statusBadge,
} from '../ui.js';

interface BookingItemRow {
  id: number;
  supplier_id: number;
  supplier_name: string;
  service_type: string;
  description: string;
  quantity: number;
  currency_code: string;
  cost_brl_cents: number;
  sell_brl_cents: number;
  margin_brl_cents: number;
  pnr_code: string | null;
  ticket_number: string | null;
  status: string;
  supplier_deadline: string | null;
  notes: string | null;
}

interface BookingTravelerRow {
  id: number;
  traveler_id: number;
  full_name: string;
  birth_date: string;
  category: string;
  room_label: string | null;
  room_type: string | null;
  special_notes: string | null;
}

interface BookingDetail {
  id: number;
  code: string;
  quote_id: number | null;
  customer_id: number;
  consultant_id: number;
  package_id: number | null;
  cost_center_code: string | null;
  title: string;
  destination: string;
  country: string;
  is_international: number;
  departure_date: string;
  return_date: string;
  status: string;
  total_cost_cents: number;
  total_sell_cents: number;
  discount_cents: number;
  total_paid_cents: number;
  cancellation_penalty_cents: number;
  refund_amount_cents: number;
  credit_issued_cents: number;
  cancellation_reason: string | null;
  items: BookingItemRow[];
  travelers: BookingTravelerRow[];
  itinerary: Array<{
    day_number: number;
    day_date: string | null;
    title: string;
    description: string;
    location: string | null;
  }>;
  receivables: Array<{
    id: number;
    installment_no: number;
    method: string;
    due_date: string;
    amount_cents: number;
    paid_cents: number;
    fee_cents: number;
    status: string;
  }>;
  payables: Array<{
    id: number;
    supplier_id: number;
    supplier_name?: string;
    description: string;
    due_date: string;
    amount_cents: number;
    status: string;
    paid_at?: string | null;
  }>;
}

interface ReadinessResult {
  ready: boolean;
  is_international: boolean;
  required_passport_min_expiry: string | null;
  blockers: string[];
  warnings: string[];
  traveler_checks: Array<{
    traveler_id: number;
    full_name: string;
    documents_count: number;
    ok: boolean;
    issues: string[];
  }>;
}

interface VoucherResult {
  voucher_number: string;
  generated_at: string;
  agency: { brand: string; support_channel: string | null };
  booking: {
    code: string;
    title: string;
    destination: string;
    country: string;
    departure_date: string;
    return_date: string;
    status: string;
  };
  customer: { name: string; document: string; email: string; phone: string };
  services: BookingItemRow[];
  rooming: {
    rooms: Array<{ room_label: string; room_type: string | null; travelers: BookingTravelerRow[] }>;
    unassigned_travelers: BookingTravelerRow[];
  };
  itinerary: BookingDetail['itinerary'];
}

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

  const canPnr = hasAnyRole(['admin', 'gerente', 'operacional']);
  const canStatus = hasAnyRole(['admin', 'gerente', 'operacional', 'consultor']);
  const canAssignTraveler = hasAnyRole(['admin', 'gerente', 'consultor', 'operacional']);
  const canFinance = hasAnyRole(['admin', 'gerente', 'financeiro', 'consultor']);
  const canPayOrCancel = hasAnyRole(['admin', 'gerente', 'financeiro']);

  const draw = async (): Promise<void> => {
    const [b, rooming, readiness, dre, allTravelers] = await Promise.all([
      apiRequest<BookingDetail>('GET', `/api/bookings/${bookingId}`),
      apiRequest<VoucherResult['rooming']>('GET', `/api/bookings/${bookingId}/rooms`),
      apiRequest<ReadinessResult>('GET', `/api/bookings/${bookingId}/readiness`),
      canPayOrCancel ? apiRequest<Record<string, unknown>>('GET', `/api/bookings/${bookingId}/dre`) : Promise.resolve({} as Record<string, unknown>),
      apiRequest<Array<{ id: number; customer_id: number | null; full_name: string; category: string }>>('GET', '/api/travelers'),
    ]);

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

    if (activeTab === 'ops') {
      tabBodyHtml = `
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Serviços, Localizadores (PNR) & Deadlines (${b.items.length})</h2>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Serviço</th>
                  <th>Fornecedor / Descrição</th>
                  <th>PNR / E-ticket</th>
                  <th>Deadline</th>
                  <th class="text-right">Venda BRL</th>
                  <th>Status</th>
                  ${canPnr ? '<th>Ação</th>' : ''}
                </tr>
              </thead>
              <tbody>
                ${b.items
                  .map(
                    (it) => `<tr>
                      <td>${statusBadge(it.service_type)}</td>
                      <td><strong>${escapeHtml(it.supplier_name)}</strong><div class="muted">${escapeHtml(it.description)}</div></td>
                      <td class="mono">${escapeHtml(it.pnr_code ?? 'Pendente')}<div class="muted">${escapeHtml(it.ticket_number ?? '')}</div></td>
                      <td class="mono">${formatDate(it.supplier_deadline)}</td>
                      <td class="text-right mono">${formatMoney(it.sell_brl_cents)}</td>
                      <td>${statusBadge(it.status)}</td>
                      ${
                        canPnr && b.status !== 'cancelada'
                          ? `<td><button type="button" class="btn btn-sm btn-primary" data-edit-pnr="${it.id}">Atualizar PNR</button></td>`
                          : canPnr
                            ? '<td>-</td>'
                            : ''
                      }
                    </tr>`,
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-header">
              <h2 class="card-title">Passageiros & Rooming List (${b.travelers.length})</h2>
              ${canAssignTraveler && b.status !== 'cancelada' && b.status !== 'concluida' ? '<button type="button" class="btn btn-sm btn-primary" id="btn-assign-tr">+ Alocar Passageiro</button>' : ''}
            </div>
            ${
              rooming.rooms.length === 0 && rooming.unassigned_travelers.length === 0
                ? '<div class="empty-state">Vincule os passageiros para montar a lista de embarque. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-assign-tr">Vincular passageiro</button></div>'
                : `
                  ${rooming.rooms
                    .map(
                      (r) => `
                    <div style="border:1px solid var(--border-color);border-radius:6px;padding:10px;margin-bottom:8px">
                      <div style="font-weight:600;margin-bottom:6px">${escapeHtml(r.room_label)} <span class="badge badge-neutral">${escapeHtml(r.room_type ?? '-')}</span></div>
                      ${r.travelers
                        .map(
                          (t) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:3px 0">
                            <span>• ${escapeHtml(t.full_name)} (${escapeHtml(t.category)})${t.special_notes ? ` <span class="muted">— ${escapeHtml(t.special_notes)}</span>` : ''}</span>
                            ${
                              canAssignTraveler && b.status !== 'cancelada' && b.status !== 'concluida'
                                ? `<span class="btn-group">
                                    <button type="button" class="btn btn-sm" data-edit-room="${t.traveler_id}">Quarto</button>
                                    <button type="button" class="btn btn-sm btn-danger" data-rem-tr="${t.traveler_id}">Remover</button>
                                  </span>`
                                : ''
                            }
                          </div>`,
                        )
                        .join('')}
                    </div>`,
                    )
                    .join('')}
                  ${
                    rooming.unassigned_travelers.length > 0
                      ? `<div style="border:1px dashed var(--border-strong);border-radius:6px;padding:10px">
                          <div class="muted" style="font-weight:600;margin-bottom:6px">Sem quarto definido (${rooming.unassigned_travelers.length})</div>
                          ${rooming.unassigned_travelers
                            .map(
                              (t) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:3px 0">
                                <span>• ${escapeHtml(t.full_name)} (${escapeHtml(t.category)})</span>
                                ${
                                  canAssignTraveler && b.status !== 'cancelada' && b.status !== 'concluida'
                                    ? `<span class="btn-group">
                                        <button type="button" class="btn btn-sm" data-edit-room="${t.traveler_id}">Definir Quarto</button>
                                        <button type="button" class="btn btn-sm btn-danger" data-rem-tr="${t.traveler_id}">Remover</button>
                                      </span>`
                                    : ''
                                }
                              </div>`,
                            )
                            .join('')}
                        </div>`
                      : ''
                  }
                `
            }
          </div>

          <div class="card">
            <div class="card-header"><h2 class="card-title">Roteiro da Viagem (${b.itinerary.length} dias)</h2></div>
            ${
              b.itinerary.length === 0
                ? '<div class="empty-state">O roteiro pode ser preparado na cotação. <a class="btn btn-primary btn-sm" href="#/quotes">Ver cotações</a></div>'
                : b.itinerary
                    .map(
                      (d) => `
                  <div style="padding:8px 0;border-bottom:1px solid var(--border-color)">
                    <div><strong>Dia ${d.day_number}: ${escapeHtml(d.title)}</strong> <span class="mono muted">${formatDate(d.day_date)}</span></div>
                    <div class="muted">${escapeHtml(d.description)}</div>
                  </div>`,
                    )
                    .join('')
            }
          </div>
        </div>
      `;
    } else if (activeTab === 'readiness') {
      tabBodyHtml = `
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Conformidade Pré-Embarque (Readiness Check)</h2>
            ${readiness.ready ? '<span class="badge badge-success">PRONTO PARA EMBARQUE</span>' : '<span class="badge badge-danger">BLOQUEIOS PENDENTES</span>'}
          </div>
          ${readiness.is_international ? `<div class="muted" style="margin-bottom:10px">Viagem internacional — passaporte exige validade mínima até <strong class="mono">${formatDate(readiness.required_passport_min_expiry)}</strong> (6 meses pós-retorno).</div>` : ''}
          ${readiness.blockers.map((bl) => `<div class="alert-banner danger"><strong>Bloqueio:</strong> ${escapeHtml(bl)}</div>`).join('')}
          ${readiness.warnings.map((w) => `<div class="alert-banner warning"><strong>Aviso:</strong> ${escapeHtml(w)}</div>`).join('')}
          ${readiness.ready && readiness.warnings.length === 0 ? '<div class="alert-banner success">Todos os critérios operacionais, documentais e financeiros estão conformes.</div>' : ''}
          <div class="table-wrap" style="margin-top:14px">
            <table class="data-table">
              <thead><tr><th>Passageiro</th><th>Docs</th><th>Situação</th><th>Observações</th></tr></thead>
              <tbody>
                ${
                  readiness.traveler_checks.length === 0
                    ? '<tr><td colspan="4" class="empty-state">Adicione os viajantes que vão embarcar. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-assign-tr">Vincular passageiro</button></td></tr>'
                    : readiness.traveler_checks
                        .map(
                          (tc) => `<tr>
                            <td><strong>${escapeHtml(tc.full_name)}</strong></td>
                            <td>${tc.documents_count}</td>
                            <td>${tc.ok ? '<span class="badge badge-success">OK</span>' : '<span class="badge badge-danger">Pendente</span>'}</td>
                            <td>${tc.issues.length > 0 ? escapeHtml(tc.issues.join('; ')) : 'Documentação conforme'}</td>
                          </tr>`,
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      `;
    } else if (activeTab === 'voucher') {
      try {
        const vch = await apiRequest<VoucherResult>('GET', `/api/bookings/${bookingId}/voucher`);
        tabBodyHtml = `
          <div class="toolbar no-print">
            <span class="muted">Documento estruturado pronto para impressão ou salvar em PDF.</span>
            <div class="btn-group">
              <button type="button" class="btn" id="btn-wa-voucher" data-cust-phone="${escapeHtml(vch.customer.phone)}" data-cust-name="${escapeHtml(vch.customer.name)}">Enviar WhatsApp</button>
              <button type="button" class="btn btn-primary" id="btn-print-voucher">Imprimir / PDF</button>
            </div>
          </div>
          <div class="voucher-sheet">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #0f4c81;padding-bottom:12px;margin-bottom:16px">
              <div>
                <h2 style="margin:0;color:#0f4c81">${escapeHtml(vch.agency.brand)}</h2>
                ${vch.agency.support_channel ? `<div class="muted">Contato: ${escapeHtml(vch.agency.support_channel)}</div>` : ''}
              </div>
              <div style="text-align:right">
                <div class="mono" style="font-weight:700;font-size:15px">${escapeHtml(vch.voucher_number)}</div>
                <div class="muted">Emitido em ${formatDateTime(vch.generated_at)}</div>
              </div>
            </div>
            <div class="grid-2" style="margin-bottom:16px">
              <div>
                <h4 style="margin:0 0 6px">Dados da Viagem</h4>
                <div><strong>${escapeHtml(vch.booking.title)}</strong></div>
                <div>Destino: ${escapeHtml(vch.booking.destination)} (${escapeHtml(vch.booking.country)})</div>
                <div>Período: <span class="mono">${formatDate(vch.booking.departure_date)} → ${formatDate(vch.booking.return_date)}</span></div>
              </div>
              <div>
                <h4 style="margin:0 0 6px">Titular / Pagador</h4>
                <div><strong>${escapeHtml(vch.customer.name)}</strong></div>
                <div class="mono">${escapeHtml(formatDocument(vch.customer.document))}</div>
                <div>${escapeHtml(vch.customer.email)} | ${escapeHtml(vch.customer.phone)}</div>
              </div>
            </div>
            <h4 style="margin:12px 0 6px">Passageiros & Acomodação (Rooming List)</h4>
            ${
              vch.rooming.rooms.length === 0 && vch.rooming.unassigned_travelers.length === 0
                ? '<div class="muted" style="margin-bottom:14px">Nenhum passageiro vinculado à reserva.</div>'
                : `<div class="table-wrap" style="margin-bottom:16px">
                    <table class="data-table">
                      <thead><tr><th>Quarto</th><th>Tipo</th><th>Passageiros</th></tr></thead>
                      <tbody>
                        ${vch.rooming.rooms
                          .map(
                            (rm) => `<tr>
                              <td class="mono"><strong>${escapeHtml(rm.room_label)}</strong></td>
                              <td>${escapeHtml(rm.room_type ?? '-')}</td>
                              <td>${rm.travelers.map((tr) => `${escapeHtml(tr.full_name)} (${escapeHtml(tr.category)})`).join(', ')}</td>
                            </tr>`,
                          )
                          .join('')}
                        ${
                          vch.rooming.unassigned_travelers.length > 0
                            ? `<tr>
                                <td class="muted">Sem quarto</td>
                                <td>-</td>
                                <td>${vch.rooming.unassigned_travelers.map((tr) => `${escapeHtml(tr.full_name)} (${escapeHtml(tr.category)})`).join(', ')}</td>
                              </tr>`
                            : ''
                        }
                      </tbody>
                    </table>
                  </div>`
            }
            <h4 style="margin:12px 0 6px">Serviços Confirmados & Localizadores</h4>
            <div class="table-wrap" style="margin-bottom:16px">
              <table class="data-table">
                <thead><tr><th>Serviço</th><th>Fornecedor</th><th>Descrição</th><th>PNR</th><th>Bilhete</th></tr></thead>
                <tbody>
                  ${vch.services
                    .map(
                      (s) => `<tr>
                        <td>${escapeHtml(s.service_type)}</td>
                        <td>${escapeHtml(s.supplier_name)}</td>
                        <td>${escapeHtml(s.description)}</td>
                        <td class="mono"><strong>${escapeHtml(s.pnr_code ?? '-')}</strong></td>
                        <td class="mono">${escapeHtml(s.ticket_number ?? '-')}</td>
                      </tr>`,
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
            ${
              vch.itinerary.length > 0
                ? `<h4 style="margin:12px 0 6px">Roteiro Programado</h4>
                   ${vch.itinerary
                     .map(
                       (d) => `<div style="margin-bottom:6px"><strong>Dia ${d.day_number} (${formatDate(d.day_date)}): ${escapeHtml(d.title)}</strong> — ${escapeHtml(d.description)}</div>`,
                     )
                     .join('')}`
                : ''
            }
          </div>
        `;
      } catch (err) {
        tabBodyHtml = `<div class="alert-banner warning">${escapeHtml(err instanceof Error ? err.message : 'Voucher indisponível neste status')}</div>`;
      }
    } else if (activeTab === 'finance') {
      tabBodyHtml = `
        ${canPayOrCancel ? `<div class="kpi-grid">
          <div class="kpi-card"><div class="kpi-label">Receita Bruta</div><div class="kpi-value">${formatMoney(dre.gross_revenue_cents)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Custo Fornecedores</div><div class="kpi-value">${formatMoney(dre.supplier_cost_cents)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Taxas + Comissão</div><div class="kpi-value">${formatMoney(Number(dre.payment_fees_cents ?? 0) + Number(dre.commission_cents ?? 0))}</div></div>
          <div class="kpi-card"><div class="kpi-label">Lucro Líquido (${escapeHtml(String(dre.net_margin_pct))}%)</div><div class="kpi-value text-success">${formatMoney(dre.net_profit_cents)}</div></div>
        </div>` : ''}

        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Parcelamento & Contas a Receber (${b.receivables.length})</h2>
            <div class="btn-group">
              ${b.receivables.length === 0 && b.status !== 'cancelada' && canFinance ? '<button type="button" class="btn btn-primary" id="btn-gen-rec">+ Gerar Parcelas</button>' : ''}
              ${canPayOrCancel ? '<button type="button" class="btn" id="btn-calc-comm">Calcular Comissão</button>' : ''}
              ${b.status !== 'cancelada' && b.status !== 'concluida' && canPayOrCancel ? '<button type="button" class="btn btn-danger" id="btn-cancel-bk">Cancelar Reserva (Multa/Crédito)</button>' : ''}
            </div>
          </div>
          ${b.status === 'cancelada' ? `<div class="alert-banner danger">Cancelada: Multa ${formatMoney(b.cancellation_penalty_cents)} | Crédito emitido ${formatMoney(b.credit_issued_cents)} | Reembolso ${formatMoney(b.refund_amount_cents)} (${escapeHtml(b.cancellation_reason ?? '')})</div>` : ''}
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Parcela</th><th>Meio</th><th>Vencimento</th><th class="text-right">Valor</th><th class="text-right">Pago</th><th>Status</th>${canPayOrCancel ? '<th>Ação</th>' : ''}</tr></thead>
              <tbody>
                ${
                  b.receivables.length === 0
                    ? '<tr><td colspan="7" class="empty-state">Gere as parcelas para registrar pagamentos. <a class="btn btn-primary btn-sm" href="#/finance">Abrir financeiro</a></td></tr>'
                    : b.receivables
                        .map(
                          (r) => `<tr>
                            <td class="mono">#${r.installment_no}</td>
                            <td>${escapeHtml(r.method)}</td>
                            <td class="mono">${formatDate(r.due_date)}</td>
                            <td class="text-right mono">${formatMoney(r.amount_cents)}</td>
                            <td class="text-right mono">${formatMoney(r.paid_cents)}</td>
                            <td>${statusBadge(r.status)}</td>
                            ${canPayOrCancel && (r.status === 'pendente' || r.status === 'parcial' || r.status === 'atrasado') ? `<td><button type="button" class="btn btn-sm btn-primary" data-pay-rec="${r.id}">Baixar Pagamento</button></td>` : canPayOrCancel ? '<td>-</td>' : ''}
                          </tr>`,
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>

        ${canPayOrCancel ? `<div class="card">
          <div class="card-header">
            <h2 class="card-title">Contas a Pagar / Repasses da Reserva (${b.payables.length})</h2>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Fornecedor</th><th>Descrição</th><th>Vencimento</th><th class="text-right">Valor</th><th>Status</th>${canPayOrCancel ? '<th>Ação</th>' : ''}</tr></thead>
              <tbody>
                ${
                  b.payables.length === 0
                    ? '<tr><td colspan="6" class="empty-state">Os repasses aparecem quando há serviços de fornecedores na reserva. <a class="btn btn-primary btn-sm" href="#/finance">Ver contas a pagar</a></td></tr>'
                    : b.payables
                        .map(
                          (p) => `<tr>
                            <td><strong>${escapeHtml(p.supplier_name ?? `Fornecedor #${p.supplier_id}`)}</strong></td>
                            <td>${escapeHtml(p.description)}</td>
                            <td class="mono">${formatDate(p.due_date)}</td>
                            <td class="text-right mono">${formatMoney(p.amount_cents)}</td>
                            <td>${statusBadge(p.status)}</td>
                            ${
                              canPayOrCancel && (p.status === 'pendente' || p.status === 'atrasado')
                                ? `<td><button type="button" class="btn btn-sm btn-primary" data-pay-payable="${p.id}">Quitar Repasse</button></td>`
                                : canPayOrCancel
                                  ? `<td>${p.paid_at ? `<span class="mono muted">${formatDate(p.paid_at)}</span>` : '-'}</td>`
                                  : ''
                            }
                          </tr>`,
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>` : ''}
      `;
    } else if (activeTab === 'postsale') {
      const [allIncidents, npsReport] = await Promise.all([
        apiRequest<Array<{ id: number; booking_id: number; category: string; severity: string; description: string; status: string; compensation_cents: number; resolution_notes: string | null }>>('GET', '/api/incidents'),
        apiRequest<{ responses: Array<{ booking_id: number; score: number; comment: string | null }> }>('GET', '/api/reports/nps'),
      ]);
      const bkIncidents = allIncidents.filter((i) => i.booking_id === bookingId);
      const bkNps = npsReport.responses.find((n) => n.booking_id === bookingId);

      tabBodyHtml = `
        <div class="grid-2">
          <div class="card">
            <div class="card-header">
              <h2 class="card-title">Ocorrências & Reacomodação (${bkIncidents.length})</h2>
              <button type="button" class="btn btn-sm btn-primary" id="btn-new-inc">+ Registrar Ocorrência</button>
            </div>
            ${
              bkIncidents.length === 0
                ? '<div class="empty-state">Registre um imprevisto ou pedido para acompanhar a solução. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-new-inc">Registrar ocorrência</button></div>'
                : bkIncidents
                    .map(
                      (i) => `
                  <div style="border:1px solid var(--border-color);border-radius:6px;padding:10px;margin-bottom:8px">
                    <div style="display:flex;justify-content:space-between;gap:8px">
                      <strong>${escapeHtml(i.category)}</strong>
                      <div>${statusBadge(i.severity)} ${statusBadge(i.status)}</div>
                    </div>
                    <div style="margin:6px 0">${escapeHtml(i.description)}</div>
                    ${i.status !== 'resolvida' && hasAnyRole(['admin', 'gerente', 'operacional']) ? `<button type="button" class="btn btn-sm" data-res-inc="${i.id}">Resolver Ocorrência</button>` : `<div class="muted">Resolução: ${escapeHtml(i.resolution_notes ?? '-')} (Compensação: ${formatMoney(i.compensation_cents)})</div>`}
                  </div>`,
                    )
                    .join('')
            }
          </div>

          <div class="card">
            <div class="card-header"><h2 class="card-title">Avaliação NPS Pós-Viagem</h2></div>
            ${
              bkNps
                ? `<div class="alert-banner success"><strong>Nota NPS: ${bkNps.score}/10</strong><br/>${escapeHtml(bkNps.comment ?? 'Sem comentário')}</div>`
                : b.status === 'em_viagem' || b.status === 'concluida'
                  ? `<form id="form-nps" class="form-grid">
                      <div class="field"><label>Nota (0 a 10)</label><input class="input" name="score" type="number" min="0" max="10" value="10" required /></div>
                      <div class="field"><label>Comentário</label><input class="input" name="comment" /></div>
                      <div class="field" style="grid-column:1/-1"><button class="btn btn-primary" type="submit">Registrar NPS</button></div>
                    </form>`
                  : '<div class="muted">Avaliação NPS habilitada quando a reserva estiver em viagem ou concluída.</div>'
            }
          </div>
        </div>
      `;
    } else {
      const [insurances, notes, refunds] = await Promise.all([
        apiRequest<
          Array<{
            id: number;
            insurer_name: string;
            plan_name: string;
            policy_number: string;
            coverage_start: string;
            coverage_end: string;
            medical_coverage_usd: number | null;
            emergency_phone: string | null;
            status: string;
          }>
        >('GET', `/api/bookings/${bookingId}/insurances`),
        apiRequest<
          Array<{
            id: number;
            author_name: string;
            visibility: 'interna' | 'cliente';
            content: string;
            created_at: string;
          }>
        >('GET', `/api/bookings/${bookingId}/notes`),
        apiRequest<
          Array<{
            id: number;
            amount_cents: number;
            refund_mode: string;
            reason: string;
            status: string;
            created_at: string;
          }>
        >('GET', `/api/refund-requests?booking_id=${bookingId}`),
      ]);

      tabBodyHtml = `
        <div class="grid-2">
          <div class="card">
            <div class="card-header">
              <h2 class="card-title">Seguro Viagem (${insurances.length})</h2>
              ${b.status !== 'cancelada' && canAssignTraveler ? '<button type="button" class="btn btn-sm btn-primary" id="btn-add-insurance">+ Adicionar Apólice</button>' : ''}
            </div>
            ${
              insurances.length === 0
                ? '<div class="empty-state">Inclua a apólice para conferir a cobertura da viagem. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-add-insurance">Adicionar apólice</button></div>'
                : `<div class="table-wrap"><table class="data-table">
                    <thead><tr><th>Seguradora</th><th>Plano</th><th>Apólice</th><th>Vigência</th><th>Cobertura</th></tr></thead>
                    <tbody>
                      ${insurances
                        .map(
                          (ins) => `<tr>
                            <td><strong>${escapeHtml(ins.insurer_name)}</strong>${ins.emergency_phone ? `<div class="muted">${escapeHtml(ins.emergency_phone)}</div>` : ''}</td>
                            <td>${escapeHtml(ins.plan_name)}</td>
                            <td class="mono">${escapeHtml(ins.policy_number)}</td>
                            <td class="mono">${formatDate(ins.coverage_start)} → ${formatDate(ins.coverage_end)}</td>
                            <td class="mono">${ins.medical_coverage_usd !== null ? `US$ ${ins.medical_coverage_usd.toLocaleString('en-US')}` : '-'}</td>
                          </tr>`,
                        )
                        .join('')}
                    </tbody>
                  </table></div>`
            }
          </div>

          <div class="card">
            <div class="card-header">
              <h2 class="card-title">Solicitações de Reembolso (${refunds.length})</h2>
              ${b.total_paid_cents > 0 ? '<button type="button" class="btn btn-sm btn-danger" id="btn-req-refund">+ Solicitar Reembolso</button>' : ''}
            </div>
            ${
              refunds.length === 0
                ? '<div class="empty-state">Os pedidos de devolução registrados aparecem aqui. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-req-refund">Solicitar reembolso</button></div>'
                : `<div class="table-wrap"><table class="data-table">
                    <thead><tr><th>Valor</th><th>Modalidade</th><th>Motivo</th><th>Status</th></tr></thead>
                    <tbody>
                      ${refunds
                        .map(
                          (rf) => `<tr>
                            <td class="mono">${formatMoney(rf.amount_cents)}</td>
                            <td>${escapeHtml(rf.refund_mode)}</td>
                            <td>${escapeHtml(rf.reason)}</td>
                            <td>${statusBadge(rf.status)}</td>
                          </tr>`,
                        )
                        .join('')}
                    </tbody>
                  </table></div>`
            }
          </div>
        </div>

        <div class="card">
          <div class="card-header"><h2 class="card-title">Notas & Comunicação da Reserva (${notes.length})</h2></div>
          <form id="form-bk-note" class="form-grid" style="margin-bottom:14px">
            <div class="field"><label>Visibilidade</label>
              <select class="input" name="visibility">
                <option value="interna">Interna (Equipe)</option>
                <option value="cliente">Visível ao Cliente (Voucher/Portal)</option>
              </select>
            </div>
            <div class="field" style="grid-column:span 2"><label>Conteúdo da Nota</label><input class="input" name="content" placeholder="Registre orientações ou histórico..." required /></div>
            <div class="field" style="display:flex;align-items:flex-end"><button class="btn btn-primary" type="submit">Publicar Nota</button></div>
          </form>
          ${
            notes.length === 0
              ? '<div class="empty-state">Registre instruções importantes para a equipe ou o viajante. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#form-bk-note">Escrever nota</button></div>'
              : notes
                  .map(
                    (n) => `<div style="border-left:3px solid ${n.visibility === 'cliente' ? 'var(--brand-primary)' : 'var(--border-color)'};padding:6px 10px;margin-bottom:8px">
                      <div style="display:flex;justify-content:space-between;gap:8px">
                        <strong>${escapeHtml(n.author_name)} ${statusBadge(n.visibility)}</strong>
                        <span class="muted mono">${formatDateTime(n.created_at)}</span>
                      </div>
                      <div style="margin-top:4px">${escapeHtml(n.content)}</div>
                    </div>`,
                  )
                  .join('')
          }
        </div>
      `;
    }

    container.innerHTML = `
      <div class="toolbar no-print">
        <button type="button" class="btn" id="btn-back-bk">← Reservas</button>
        <div class="btn-group">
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
        <button class="tab-btn ${activeTab === 'ops' ? 'active' : ''}" data-bk-tab="ops">Operação, PNR & Rooming</button>
        <button class="tab-btn ${activeTab === 'readiness' ? 'active' : ''}" data-bk-tab="readiness">Conformidade Pré-Embarque</button>
        <button class="tab-btn ${activeTab === 'voucher' ? 'active' : ''}" data-bk-tab="voucher">Voucher / Dossiê</button>
        <button class="tab-btn ${activeTab === 'finance' ? 'active' : ''}" data-bk-tab="finance">Financeiro, DRE & Cancelamento</button>
        <button class="tab-btn ${activeTab === 'postsale' ? 'active' : ''}" data-bk-tab="postsale">Ocorrências & NPS</button>
        <button class="tab-btn ${activeTab === 'care' ? 'active' : ''}" data-bk-tab="care">Seguros, Notas & Reembolsos</button>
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
        void draw();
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

    container.querySelector('#btn-print-voucher')?.addEventListener('click', () => window.print());
    container.querySelector('#btn-wa-voucher')?.addEventListener('click', async (ev) => {
      const el = ev.currentTarget as HTMLElement;
      try {
        const link = await apiRequest<{ public_hash: string }>(
          'POST',
          `/api/bookings/${bookingId}/share-link`,
          {},
        );
        const cleanHash = link.public_hash.startsWith('#') ? link.public_hash : `#${link.public_hash}`;
        const url = `${window.location.origin}/${cleanHash}`;
        const custName = el.dataset.custName ?? '';
        const msg = `Olá${custName ? ` ${custName}` : ''}! Seu voucher da reserva ${b.code} (${b.title} — ${b.destination}, embarque ${formatDate(b.departure_date)}) já está disponível online: ${url}`;
        window.open(buildWhatsAppUrl(el.dataset.custPhone, msg), '_blank', 'noopener');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Erro ao gerar link de WhatsApp', 'error');
      }
    });

    container.querySelectorAll('[data-edit-pnr]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const itemId = Number((btn as HTMLElement).dataset.editPnr);
        const item = b.items.find((x) => x.id === itemId);
        if (!item) return;
        openModal({
          title: `Localizador (PNR) — ${item.description}`,
          bodyHtml: `
            <form id="form-pnr" class="form-grid">
              <div class="field"><label>Localizador (PNR)</label><input class="input" name="pnr_code" value="${escapeHtml(item.pnr_code ?? '')}" /></div>
              <div class="field"><label>Bilhete / E-ticket</label><input class="input" name="ticket_number" value="${escapeHtml(item.ticket_number ?? '')}" /></div>
              <div class="field"><label>Status do Item</label>
                <select class="input" name="status">
                  ${['solicitado', 'confirmado', 'emitido', 'cancelado'].map((s) => `<option value="${s}" ${item.status === s ? 'selected' : ''}>${s}</option>`).join('')}
                </select>
              </div>
              <div class="field"><label>Deadline Fornecedor</label><input class="input" name="supplier_deadline" type="date" value="${escapeHtml(item.supplier_deadline ?? '')}" /></div>
            </form>
          `,
          footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-pnr">Salvar PNR</button>`,
          onMount(box) {
            box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
            box.querySelector('#form-pnr')?.addEventListener('submit', async (ev) => {
              ev.preventDefault();
              const fd = new FormData(ev.currentTarget as HTMLFormElement);
              try {
                await apiRequest('PATCH', `/api/bookings/${bookingId}/items/${itemId}/pnr`, {
                  pnr_code: String(fd.get('pnr_code')),
                  ticket_number: String(fd.get('ticket_number')),
                  status: String(fd.get('status')),
                  supplier_deadline: String(fd.get('supplier_deadline')) || undefined,
                });
                closeOverlay();
                showToast('PNR atualizado', 'success');
                await draw();
              } catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao salvar PNR', 'error');
              }
            });
          },
        });
      });
    });

    container.querySelector('#btn-assign-tr')?.addEventListener('click', () => {
      const assignedIds = new Set(b.travelers.map((t) => t.traveler_id));
      const available = allTravelers.filter((t) => !assignedIds.has(t.id));
      const customerFirst = [...available].sort((a, bTr) => {
        const aOwn = a.customer_id === b.customer_id ? 0 : 1;
        const bOwn = bTr.customer_id === b.customer_id ? 0 : 1;
        return aOwn - bOwn;
      });
      openModal({
        title: 'Alocar Passageiro & Quarto (Rooming)',
        bodyHtml:
          customerFirst.length === 0
            ? '<div class="empty-state">Todos os passageiros já estão vinculados. Cadastre outro passageiro no CRM. <a class="btn btn-primary btn-sm" href="#/crm">Abrir CRM</a></div>'
            : `
          <form id="form-assign-tr" class="form-grid">
            <div class="field" style="grid-column:1/-1"><label>Passageiro</label>
              <select class="input" name="traveler_id" required>
                ${customerFirst.map((t) => `<option value="${t.id}">${escapeHtml(t.full_name)} (${escapeHtml(t.category)})${t.customer_id === b.customer_id ? ' ★' : ''}</option>`).join('')}
              </select>
            </div>
            <div class="field"><label>Rótulo do Quarto</label><input class="input" name="room_label" placeholder="Ex: Quarto 101" /></div>
            <div class="field"><label>Tipo de Quarto</label>
              <select class="input" name="room_type">
                <option value="single">single (1 pax)</option>
                <option value="duplo">duplo (2 pax)</option>
                <option value="triplo">triplo (3 pax)</option>
                <option value="familia">familia (até 6 pax)</option>
              </select>
            </div>
          </form>
        `,
        footerHtml:
          customerFirst.length === 0
            ? '<button class="btn" type="button" id="m-c">Fechar</button>'
            : `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-assign-tr">Alocar</button>`,
        onMount(box) {
          box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
          box.querySelector('#form-assign-tr')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const fd = new FormData(ev.currentTarget as HTMLFormElement);
            try {
              await apiRequest('POST', `/api/bookings/${bookingId}/travelers`, {
                traveler_id: Number(fd.get('traveler_id')),
                room_label: String(fd.get('room_label')) || undefined,
                room_type: String(fd.get('room_type')) || undefined,
              });
              closeOverlay();
              showToast('Passageiro alocado', 'success');
              await draw();
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Erro ao alocar', 'error');
            }
          });
        },
      });
    });

    container.querySelectorAll('[data-edit-room]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const travelerId = Number((btn as HTMLElement).dataset.editRoom);
        const tr = b.travelers.find((x) => x.traveler_id === travelerId);
        if (!tr) return;
        openModal({
          title: `Quarto (Rooming) — ${tr.full_name}`,
          bodyHtml: `
            <form id="form-edit-room" class="form-grid">
              <div class="field"><label>Rótulo do Quarto</label><input class="input" name="room_label" placeholder="Ex: Quarto 101" value="${escapeHtml(tr.room_label ?? '')}" /></div>
              <div class="field"><label>Tipo de Quarto</label>
                <select class="input" name="room_type">
                  <option value="">Não definido</option>
                  ${(['single', 'duplo', 'triplo', 'familia'] as const).map((rt) => `<option value="${rt}" ${tr.room_type === rt ? 'selected' : ''}>${rt}</option>`).join('')}
                </select>
              </div>
              <div class="field" style="grid-column:1/-1"><label>Observações Especiais</label><input class="input" name="special_notes" value="${escapeHtml(tr.special_notes ?? '')}" /></div>
            </form>
          `,
          footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-edit-room">Salvar Quarto</button>`,
          onMount(box) {
            box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
            box.querySelector('#form-edit-room')?.addEventListener('submit', async (ev) => {
              ev.preventDefault();
              const fd = new FormData(ev.currentTarget as HTMLFormElement);
              try {
                const rtRaw = String(fd.get('room_type') ?? '').trim();
                await apiRequest('PATCH', `/api/bookings/${bookingId}/travelers/${travelerId}`, {
                  room_label: String(fd.get('room_label') ?? '').trim() || null,
                  room_type: rtRaw || null,
                  special_notes: String(fd.get('special_notes') ?? '').trim() || null,
                });
                closeOverlay();
                showToast('Rooming atualizado', 'success');
                await draw();
              } catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao atualizar quarto', 'error');
              }
            });
          },
        });
      });
    });

    container.querySelectorAll('[data-rem-tr]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const travelerId = Number((btn as HTMLElement).dataset.remTr);
        const ok = await confirmDialog('Remover este passageiro da reserva?');
        if (!ok) return;
        try {
          await apiRequest('DELETE', `/api/bookings/${bookingId}/travelers/${travelerId}`);
          showToast('Passageiro removido da reserva', 'info');
          await draw();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao remover passageiro', 'error');
        }
      });
    });

    container.querySelectorAll('[data-pay-payable]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const payId = Number((btn as HTMLElement).dataset.payPayable);
        try {
          await apiRequest('POST', `/api/payables/${payId}/pay`, {});
          showToast('Repasse ao fornecedor quitado', 'success');
          await draw();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao pagar fornecedor', 'error');
        }
      });
    });

    container.querySelector('#btn-gen-rec')?.addEventListener('click', () => {
      openModal({
        title: 'Gerar Plano de Parcelamento (Contas a Receber)',
        bodyHtml: `
          <form id="form-rec-plan" class="form-grid">
            <div class="field"><label>Parcelas</label><input class="input" name="num_installments" type="number" min="1" max="24" value="2" required /></div>
            <div class="field"><label>Meio de Pagamento</label>
              <select class="input" name="method">
                <option value="pix">pix</option><option value="cartao_credito">cartao_credito</option><option value="boleto">boleto</option><option value="transferencia">transferencia</option><option value="faturado_pj">faturado_pj</option><option value="credito_carteira">credito_carteira</option>
              </select>
            </div>
            <div class="field"><label>1º Vencimento</label><input class="input" name="first_due_date" type="date" value="${new Date().toISOString().slice(0, 10)}" required /></div>
            <div class="field"><label>Taxa Meio Pgto (%)</label><input class="input" name="fee_pct" type="number" step="0.1" min="0" max="20" value="0" /></div>
          </form>
        `,
        footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-rec-plan">Gerar Parcelas</button>`,
        onMount(box) {
          box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
          box.querySelector('#form-rec-plan')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const fd = new FormData(ev.currentTarget as HTMLFormElement);
            try {
              await apiRequest('POST', `/api/bookings/${bookingId}/receivables`, {
                num_installments: Number(fd.get('num_installments')),
                method: String(fd.get('method')),
                first_due_date: String(fd.get('first_due_date')),
                fee_pct: Number(fd.get('fee_pct')),
              });
              closeOverlay();
              showToast('Parcelamento gerado', 'success');
              await draw();
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Erro ao gerar parcelas', 'error');
            }
          });
        },
      });
    });

    container.querySelectorAll('[data-pay-rec]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const recId = Number((btn as HTMLElement).dataset.payRec);
        const rec = b.receivables.find((x) => x.id === recId);
        if (!rec) return;
        const saldo = rec.amount_cents - rec.paid_cents;
        openModal({
          title: `Baixar Pagamento — Parcela #${rec.installment_no}`,
          bodyHtml: `
            <form id="form-pay-rec" class="form-grid">
              <div class="field"><label>Valor a Pagar (R$)</label><input class="input" name="amount" value="${(saldo / 100).toFixed(2)}" required /></div>
              <div class="field"><label>Meio</label>
                <select class="input" name="method">
                  ${['pix', 'cartao_credito', 'boleto', 'transferencia', 'faturado_pj', 'credito_carteira'].map((m) => `<option value="${m}" ${rec.method === m ? 'selected' : ''}>${m}</option>`).join('')}
                </select>
              </div>
            </form>
          `,
          footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-pay-rec">Confirmar Recebimento</button>`,
          onMount(box) {
            box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
            box.querySelector('#form-pay-rec')?.addEventListener('submit', async (ev) => {
              ev.preventDefault();
              const fd = new FormData(ev.currentTarget as HTMLFormElement);
              try {
                await apiRequest('POST', `/api/receivables/${recId}/pay`, {
                  amount_cents: parseMoneyToCents(String(fd.get('amount'))),
                  method: String(fd.get('method')),
                });
                closeOverlay();
                showToast('Recebimento registrado', 'success');
                await draw();
              } catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao baixar parcela', 'error');
              }
            });
          },
        });
      });
    });

    container.querySelector('#btn-calc-comm')?.addEventListener('click', async () => {
      try {
        const comm = await apiRequest<{ commission_cents: number; status: string }>(
          'POST',
          `/api/bookings/${bookingId}/commissions/calculate`,
          {},
        );
        showToast(`Comissão calculada: ${formatMoney(comm.commission_cents)} (${comm.status})`, 'success');
        await draw();
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Erro ao calcular comissão', 'error');
      }
    });

    container.querySelector('#btn-cancel-bk')?.addEventListener('click', () => {
      openModal({
        title: `Cancelar Reserva ${b.code} (Multa & Crédito)`,
        bodyHtml: `
          <form id="form-cancel-bk" class="form-grid">
            <div class="field" style="grid-column:1/-1"><label>Motivo do Cancelamento</label><input class="input" name="reason" required /></div>
            <div class="field"><label>Destino do Saldo Recuperável</label>
              <select class="input" name="refund_mode">
                <option value="credito">Crédito na Carteira do Cliente</option>
                <option value="reembolso">Reembolso Financeiro</option>
              </select>
            </div>
            <div class="field"><label>Sobrescrever Multa R$ (opcional)</label><input class="input" name="override_penalty" placeholder="Deixe vazio p/ política automática" /></div>
          </form>
        `,
        footerHtml: `<button class="btn" type="button" id="m-c">Voltar</button><button class="btn btn-danger" type="submit" form="form-cancel-bk">Executar Cancelamento</button>`,
        onMount(box) {
          box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
          box.querySelector('#form-cancel-bk')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const fd = new FormData(ev.currentTarget as HTMLFormElement);
            const ovRaw = String(fd.get('override_penalty') ?? '').trim();
            try {
              await apiRequest('POST', `/api/bookings/${bookingId}/cancel`, {
                reason: String(fd.get('reason')),
                refund_mode: String(fd.get('refund_mode')),
                override_penalty_cents: ovRaw ? parseMoneyToCents(ovRaw) : undefined,
              });
              closeOverlay();
              showToast('Reserva cancelada conforme política', 'info');
              await draw();
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Erro ao cancelar', 'error');
            }
          });
        },
      });
    });

    container.querySelector('#btn-new-inc')?.addEventListener('click', () => {
      openModal({
        title: 'Registrar Ocorrência / Pós-Venda',
        bodyHtml: `
          <form id="form-inc" class="form-grid">
            <div class="field"><label>Categoria</label><input class="input" name="category" placeholder="Ex: Voo alterado, Overbooking" required /></div>
            <div class="field"><label>Severidade</label>
              <select class="input" name="severity"><option value="baixa">baixa</option><option value="media">media</option><option value="alta">alta</option><option value="critica">critica</option></select>
            </div>
            <div class="field" style="grid-column:1/-1"><label>Descrição</label><textarea class="input" name="description" rows="3" required></textarea></div>
          </form>
        `,
        footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-inc">Registrar</button>`,
        onMount(box) {
          box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
          box.querySelector('#form-inc')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const fd = new FormData(ev.currentTarget as HTMLFormElement);
            try {
              await apiRequest('POST', `/api/bookings/${bookingId}/incidents`, {
                category: String(fd.get('category')),
                severity: String(fd.get('severity')),
                description: String(fd.get('description')),
              });
              closeOverlay();
              showToast('Ocorrência aberta', 'success');
              await draw();
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Erro ao registrar', 'error');
            }
          });
        },
      });
    });

    container.querySelectorAll('[data-res-inc]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const incId = Number((btn as HTMLElement).dataset.resInc);
        openModal({
          title: `Resolver Ocorrência #${incId}`,
          bodyHtml: `
            <form id="form-res-inc" class="form-grid">
              <div class="field" style="grid-column:1/-1"><label>Notas de Resolução</label><textarea class="input" name="resolution_notes" rows="2" required></textarea></div>
              <div class="field"><label>Compensação (R$)</label><input class="input" name="compensation" value="0.00" /></div>
            </form>
          `,
          footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-res-inc">Concluir Ocorrência</button>`,
          onMount(box) {
            box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
            box.querySelector('#form-res-inc')?.addEventListener('submit', async (ev) => {
              ev.preventDefault();
              const fd = new FormData(ev.currentTarget as HTMLFormElement);
              try {
                await apiRequest('PATCH', `/api/incidents/${incId}`, {
                  status: 'resolvida',
                  resolution_notes: String(fd.get('resolution_notes')),
                  compensation_cents: parseMoneyToCents(String(fd.get('compensation'))),
                });
                closeOverlay();
                showToast('Ocorrência resolvida', 'success');
                await draw();
              } catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao resolver', 'error');
              }
            });
          },
        });
      });
    });

    container.querySelector('#form-nps')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.currentTarget as HTMLFormElement);
      try {
        await apiRequest('POST', `/api/bookings/${bookingId}/nps`, {
          score: Number(fd.get('score')),
          comment: String(fd.get('comment')) || undefined,
        });
        showToast('NPS registrado!', 'success');
        await draw();
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Erro ao registrar NPS', 'error');
      }
    });

    container.querySelector('#btn-add-insurance')?.addEventListener('click', () => {
      openModal({
        title: `Nova Apólice de Seguro — ${b.code}`,
        bodyHtml: `
          <form id="form-bk-ins" class="form-grid">
            <div class="field"><label>Seguradora</label><input class="input" name="insurer_name" placeholder="Assist Card / Allianz" required /></div>
            <div class="field"><label>Plano</label><input class="input" name="plan_name" placeholder="AC 150 Europa" required /></div>
            <div class="field"><label>Nº Apólice</label><input class="input" name="policy_number" required /></div>
            <div class="field"><label>Cobertura Médica (USD)</label><input class="input" name="medical_coverage_usd" type="number" min="0" value="60000" /></div>
            <div class="field"><label>Início Vigência</label><input class="input" name="coverage_start" type="date" value="${escapeHtml(b.departure_date)}" required /></div>
            <div class="field"><label>Fim Vigência</label><input class="input" name="coverage_end" type="date" value="${escapeHtml(b.return_date)}" required /></div>
            <div class="field" style="grid-column:1/-1"><label>Plantão Emergência</label><input class="input" name="emergency_phone" placeholder="+55 11 4000-0000" /></div>
          </form>
        `,
        footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-bk-ins">Salvar Apólice</button>`,
        onMount(box) {
          box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
          box.querySelector('#form-bk-ins')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const fd = new FormData(ev.currentTarget as HTMLFormElement);
            const medRaw = String(fd.get('medical_coverage_usd') ?? '').trim();
            try {
              await apiRequest('POST', `/api/bookings/${bookingId}/insurances`, {
                insurer_name: String(fd.get('insurer_name')),
                plan_name: String(fd.get('plan_name')),
                policy_number: String(fd.get('policy_number')),
                coverage_start: String(fd.get('coverage_start')),
                coverage_end: String(fd.get('coverage_end')),
                medical_coverage_usd: medRaw ? Number(medRaw) : undefined,
                emergency_phone: String(fd.get('emergency_phone') ?? '') || undefined,
              });
              closeOverlay();
              showToast('Apólice registrada!', 'success');
              await draw();
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Erro ao salvar apólice', 'error');
            }
          });
        },
      });
    });

    container.querySelector('#btn-req-refund')?.addEventListener('click', () => {
      openModal({
        title: `Solicitar Reembolso — ${b.code}`,
        bodyHtml: `
          <form id="form-bk-refund" class="form-grid">
            <div class="field"><label>Valor (R$)</label><input class="input" name="amount" value="${(b.total_paid_cents / 100).toFixed(2)}" required /></div>
            <div class="field"><label>Modalidade</label>
              <select class="input" name="refund_mode">
                <option value="reembolso">Reembolso Financeiro</option>
                <option value="credito">Crédito na Carteira</option>
              </select>
            </div>
            <div class="field" style="grid-column:1/-1"><label>Motivo</label><input class="input" name="reason" required /></div>
          </form>
        `,
        footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-danger" type="submit" form="form-bk-refund">Enviar Solicitação</button>`,
        onMount(box) {
          box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
          box.querySelector('#form-bk-refund')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const fd = new FormData(ev.currentTarget as HTMLFormElement);
            try {
              await apiRequest('POST', `/api/bookings/${bookingId}/refund-requests`, {
                amount_cents: parseMoneyToCents(String(fd.get('amount'))),
                refund_mode: String(fd.get('refund_mode')),
                reason: String(fd.get('reason')),
              });
              closeOverlay();
              showToast('Solicitação de reembolso enviada ao financeiro', 'success');
              await draw();
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Erro ao solicitar reembolso', 'error');
            }
          });
        },
      });
    });

    container.querySelector('#form-bk-note')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.currentTarget as HTMLFormElement);
      try {
        await apiRequest('POST', `/api/bookings/${bookingId}/notes`, {
          visibility: String(fd.get('visibility')),
          content: String(fd.get('content')),
        });
        showToast('Nota publicada', 'success');
        await draw();
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Erro ao salvar nota', 'error');
      }
    });
  };

  await draw();
}
