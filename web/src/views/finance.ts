import { apiRequest } from '../api.js';
import { bindPixPanel, pixPanel, type PixCharge } from '../pix.js';
import type { HashRouter } from '../router.js';
import { hasAnyRole } from '../state.js';
import { bankView, fiscalView } from './finance_bank.js';
import {
  buildWhatsAppUrl,
  closeOverlay,
  escapeHtml,
  formatDate,
  formatDateTime,
  formatMoney,
  openModal,
  parseMoneyToCents,
  showToast,
  statusBadge,
} from '../ui.js';

interface RefundRequestRow {
  id: number;
  booking_id: number;
  booking_code: string;
  booking_title: string;
  customer_name: string;
  requested_by_name: string;
  approved_by_name: string | null;
  amount_cents: number;
  refund_mode: 'reembolso' | 'credito';
  reason: string;
  status: string;
  resolution_notes: string | null;
  created_at: string;
}

interface RefundAnalyticsDto {
  totals: {
    total_requests: number;
    pending_count: number;
    approved_count: number;
    processed_count: number;
    rejected_count: number;
    total_requested_cents: number;
    total_processed_cents: number;
    total_wallet_credit_cents: number;
    total_cash_refund_cents: number;
  };
  by_status: Array<{ status: string; count: number; amount_cents: number }>;
  by_mode: Array<{ refund_mode: string; count: number; amount_cents: number }>;
  top_reasons: Array<{ reason: string; count: number; amount_cents: number }>;
}

interface GiftVoucherRow {
  id: number;
  code: string;
  customer_id: number | null;
  customer_name?: string | null;
  initial_amount_cents: number;
  remaining_amount_cents: number;
  expires_at: string | null;
  status: string;
  notes: string | null;
  created_at: string;
}

interface CashflowSummary {
  receivables: {
    total_received_cents: number;
    to_receive_cents: number;
    overdue_receive_cents: number;
    total_payment_fees_cents: number;
  };
  payables: {
    total_paid_suppliers_cents: number;
    to_pay_suppliers_cents: number;
    overdue_payables_cents: number;
  };
  commissions: {
    commissions_paid_cents: number;
    commissions_pending_cents: number;
  };
  net_cash_position_cents: number;
}

interface ReceivableRow {
  id: number;
  booking_id: number;
  booking_code?: string;
  customer_id: number;
  customer_name?: string;
  customer_wallet_credit_cents?: number;
  installment_no: number;
  method: string;
  due_date: string;
  amount_cents: number;
  paid_cents: number;
  fee_cents: number;
  status: string;
  paid_at: string | null;
}

interface PayableRow {
  id: number;
  booking_id: number;
  booking_code?: string;
  supplier_id: number;
  supplier_name: string;
  description: string;
  due_date: string;
  amount_cents: number;
  status: string;
  paid_at: string | null;
}

interface CommissionRow {
  id: number;
  booking_id: number;
  booking_code?: string;
  consultant_id: number;
  consultant_name?: string;
  base_margin_cents: number;
  rate_pct: number;
  commission_cents: number;
  status: string;
  released_at: string | null;
  paid_at: string | null;
}

interface BookingSummary {
  id: number;
  code: string;
  title: string;
  destination: string;
  status: string;
  total_sell_cents: number;
}

interface DreReport {
  booking_id: number;
  booking_code: string;
  status: string;
  gross_revenue_cents: number;
  supplier_cost_cents: number;
  payment_fees_cents: number;
  commission_cents: number;
  net_profit_cents: number;
  net_margin_pct: number;
  client_paid_cents: number;
  client_open_cents: number;
  supplier_paid_cents: number;
  supplier_open_cents: number;
}

export async function renderFinancePage(
  container: HTMLElement,
  router: HashRouter,
): Promise<void> {
  if (!hasAnyRole(['admin', 'gerente', 'financeiro'])) {
    container.innerHTML = `<div class="alert-banner danger">Acesso financeiro restrito.</div>`;
    return;
  }

  let tab: 'receivables' | 'payables' | 'commissions' | 'refunds' | 'vouchers' | 'dre' | 'bank' | 'fiscal' = 'receivables';
  const renderBank = bankView();
  const renderFiscal = fiscalView();
  let recStatusFilter = '';
  let payStatusFilter = '';
  let selectedBookingId: number | null = null;
  let lastRiskReport: {
    as_of_date: string;
    overdue_receivables_marked: number;
    overdue_payables_marked: number;
    at_risk_bookings: Array<{
      booking_id: number;
      code: string;
      destination: string;
      next_supplier_due: string | null;
      overdue_client_cents: number;
    }>;
  } | null = null;

  const canOperateFinance = hasAnyRole(['admin', 'gerente', 'financeiro']);
  const canPayComm = hasAnyRole(['admin', 'financeiro']);

  const draw = async (): Promise<void> => {
    const [cashflow, bookings] = await Promise.all([
      apiRequest<CashflowSummary>('GET', '/api/finance/cashflow'),
      apiRequest<BookingSummary[]>('GET', '/api/bookings'),
    ]);

    if (selectedBookingId === null && bookings[0]) {
      selectedBookingId = bookings[0].id;
    }

    const tabsHtml = `
      <div class="tabs no-print">
        <button class="tab-btn ${tab === 'receivables' ? 'active' : ''}" data-fin-tab="receivables">Contas a Receber</button>
        <button class="tab-btn ${tab === 'payables' ? 'active' : ''}" data-fin-tab="payables">Contas a Pagar (Fornecedores)</button>
        <button class="tab-btn ${tab === 'commissions' ? 'active' : ''}" data-fin-tab="commissions">Comissões</button>
        <button class="tab-btn ${tab === 'refunds' ? 'active' : ''}" data-fin-tab="refunds">Reembolsos & Analytics</button>
        <button class="tab-btn ${tab === 'vouchers' ? 'active' : ''}" data-fin-tab="vouchers">Gift Vouchers</button>
        <button class="tab-btn ${tab === 'dre' ? 'active' : ''}" data-fin-tab="dre">DRE & Cancelamento</button>
        ${canOperateFinance ? `<button class="tab-btn ${tab === 'bank' ? 'active' : ''}" data-fin-tab="bank">Banco e conciliação</button>
        <button class="tab-btn ${tab === 'fiscal' ? 'active' : ''}" data-fin-tab="fiscal">Resumo fiscal (NFS-e)</button>` : ''}
      </div>
    `;

    let bodyHtml: string;

    if (tab === 'receivables') {
      const qs = recStatusFilter ? `?status=${encodeURIComponent(recStatusFilter)}` : '';
      const receivables = await apiRequest<ReceivableRow[]>('GET', `/api/receivables${qs}`);
      bodyHtml = `
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Contas a Receber (${receivables.length})</h2>
            <div class="btn-group">
              <select id="rec-status-filter" class="input" style="width:150px">
                <option value="">Todos</option>
                ${['pendente', 'parcial', 'atrasado', 'pago', 'cancelado']
                  .map((s) => `<option value="${s}" ${recStatusFilter === s ? 'selected' : ''}>${s}</option>`)
                  .join('')}
              </select>
              ${canOperateFinance && bookings.some((b) => b.status !== 'cancelada') ? '<button type="button" class="btn btn-primary" id="btn-fin-new-rec">+ Novo Parcelamento</button>' : ''}
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Reserva</th><th>Cliente</th><th>Parcela</th><th>Meio</th><th>Vencimento</th><th class="text-right">Valor</th><th class="text-right">Pago</th><th class="text-right">Taxa</th><th>Status</th><th>Ações</th></tr></thead>
              <tbody>
                ${
                  receivables.length === 0
                    ? '<tr><td colspan="10" class="empty-state">Nenhuma parcela encontrada. Gere um parcelamento ou consulte as reservas. <a class="btn btn-primary btn-sm" href="#/bookings">Ver reservas</a></td></tr>'
                    : receivables
                        .map(
                          (r) => `<tr>
                            <td><button type="button" class="btn btn-sm mono" data-go-bk="${r.booking_id}">${escapeHtml(r.booking_code ?? `#${r.booking_id}`)}</button></td>
                            <td>${escapeHtml(r.customer_name ?? `Cliente #${r.customer_id}`)}</td>
                            <td class="mono">#${r.installment_no}</td>
                            <td>${escapeHtml(r.method)}</td>
                            <td class="mono">${formatDate(r.due_date)}</td>
                            <td class="text-right mono">${formatMoney(r.amount_cents)}</td>
                            <td class="text-right mono">${formatMoney(r.paid_cents)}</td>
                            <td class="text-right mono">${formatMoney(r.fee_cents)}</td>
                            <td>${statusBadge(r.status)}</td>
                            <td>
                              <div class="btn-group">
                                ${
                                  canOperateFinance &&
                                  (r.status === 'pendente' || r.status === 'parcial' || r.status === 'atrasado')
                                    ? `<button type="button" class="btn btn-sm btn-primary" data-pay-rec="${r.id}" data-rec-saldo="${r.amount_cents - r.paid_cents}" data-rec-wallet="${r.customer_wallet_credit_cents ?? 0}" data-rec-cust="${escapeHtml(r.customer_name ?? '')}">Receber</button>
                                       <button type="button" class="btn btn-sm" data-redeem-rec="${r.id}" data-rec-saldo="${r.amount_cents - r.paid_cents}">Voucher</button>`
                                    : ''
                                }
                                ${['pendente', 'parcial', 'atrasado'].includes(r.status) && r.amount_cents > r.paid_cents
                                  ? `<button type="button" class="btn btn-sm" data-pix-rec="${r.id}" data-pix-customer="${r.customer_id}">Cobrar via Pix</button>` : ''}
                                ${
                                  (r.status === 'pago' || r.status === 'parcial') && r.paid_cents > 0
                                    ? `<button type="button" class="btn btn-sm" data-receipt-rec="${r.id}">Recibo</button>`
                                    : ''
                                }
                              </div>
                            </td>
                          </tr>`,
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      `;
    } else if (tab === 'payables') {
      const qs = payStatusFilter ? `?status=${encodeURIComponent(payStatusFilter)}` : '';
      const payables = await apiRequest<PayableRow[]>('GET', `/api/payables${qs}`);
      bodyHtml = `
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Contas a Pagar / Repasses a Fornecedores (${payables.length})</h2>
            <select id="pay-status-filter" class="input" style="width:160px">
              <option value="">Todos</option>
              ${['pendente', 'atrasado', 'pago', 'cancelado']
                .map((s) => `<option value="${s}" ${payStatusFilter === s ? 'selected' : ''}>${s}</option>`)
                .join('')}
            </select>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Reserva</th><th>Fornecedor / Descrição</th><th>Vencimento</th><th class="text-right">Valor</th><th>Status</th><th>Ação</th></tr></thead>
              <tbody>
                ${
                  payables.length === 0
                    ? '<tr><td colspan="6" class="empty-state">Não há repasses neste filtro. Confira os serviços nas reservas. <a class="btn btn-primary btn-sm" href="#/bookings">Ver reservas</a></td></tr>'
                    : payables
                        .map(
                          (p) => `<tr>
                            <td><button type="button" class="btn btn-sm mono" data-go-bk="${p.booking_id}">${escapeHtml(p.booking_code ?? `#${p.booking_id}`)}</button></td>
                            <td><strong>${escapeHtml(p.supplier_name)}</strong><div class="muted">${escapeHtml(p.description)}</div></td>
                            <td class="mono">${formatDate(p.due_date)}</td>
                            <td class="text-right mono">${formatMoney(p.amount_cents)}</td>
                            <td>${statusBadge(p.status)}</td>
                            <td>
                              ${
                                canOperateFinance && (p.status === 'pendente' || p.status === 'atrasado')
                                  ? `<button type="button" class="btn btn-sm btn-primary" data-pay-payable="${p.id}">Quitar Repasse</button>`
                                  : p.paid_at
                                    ? `<span class="mono muted">${formatDate(p.paid_at)}</span>`
                                    : '-'
                              }
                            </td>
                          </tr>`,
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      `;
    } else if (tab === 'commissions') {
      const commissions = await apiRequest<CommissionRow[]>('GET', '/api/commissions');
      bodyHtml = `
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Comissões sobre Margem Líquida (${commissions.length})</h2>
            ${
              canOperateFinance && bookings.length > 0
                ? `<div class="btn-group">
                    <select id="comm-bk-sel" class="input" style="width:230px">
                      ${bookings.filter((b) => b.status !== 'cancelada').map((b) => `<option value="${b.id}">${escapeHtml(b.code)} - ${escapeHtml(b.destination)}</option>`).join('')}
                    </select>
                    <button type="button" class="btn btn-primary" id="btn-fin-calc-comm">Calcular Comissão</button>
                  </div>`
                : ''
            }
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Reserva</th><th>Consultor</th><th class="text-right">Base Margem</th><th class="text-right">Taxa</th><th class="text-right">Comissão</th><th>Status</th><th>Ação</th></tr></thead>
              <tbody>
                ${
                  commissions.length === 0
                    ? '<tr><td colspan="7" class="empty-state">Selecione uma reserva para calcular a comissão. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#comm-bk-sel">Selecionar reserva</button></td></tr>'
                    : commissions
                        .map(
                          (c) => `<tr>
                            <td><button type="button" class="btn btn-sm mono" data-go-bk="${c.booking_id}">${escapeHtml(c.booking_code ?? `#${c.booking_id}`)}</button></td>
                            <td>${escapeHtml(c.consultant_name ?? `Consultor #${c.consultant_id}`)}</td>
                            <td class="text-right mono">${formatMoney(c.base_margin_cents)}</td>
                            <td class="text-right">${c.rate_pct}%</td>
                            <td class="text-right mono"><strong>${formatMoney(c.commission_cents)}</strong></td>
                            <td>${statusBadge(c.status)}</td>
                            <td>
                              ${
                                canPayComm && c.status === 'liberada'
                                  ? `<button type="button" class="btn btn-sm btn-primary" data-pay-comm="${c.id}">Pagar Comissão</button>`
                                  : c.paid_at
                                    ? `<span class="mono muted">${formatDateTime(c.paid_at)}</span>`
                                    : '-'
                              }
                            </td>
                          </tr>`,
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      `;
    } else if (tab === 'refunds') {
      const [refunds, analytics] = await Promise.all([
        apiRequest<RefundRequestRow[]>('GET', '/api/refund-requests'),
        apiRequest<RefundAnalyticsDto>('GET', '/api/reports/refunds'),
      ]);
      const t = analytics.totals;
      const maxReasonCents = Math.max(1, ...analytics.top_reasons.map((r) => r.amount_cents));
      bodyHtml = `
        <div class="kpi-grid">
          <div class="kpi-card"><div class="kpi-label">Total Solicitações</div><div class="kpi-value">${t.total_requests}</div><div class="kpi-sub">Pendentes: ${t.pending_count} | Aprovadas: ${t.approved_count}</div></div>
          <div class="kpi-card"><div class="kpi-label">Processados</div><div class="kpi-value text-danger">${formatMoney(t.total_processed_cents)}</div><div class="kpi-sub">${t.processed_count} solicitação(ões)</div></div>
          <div class="kpi-card"><div class="kpi-label">Reembolso em Conta</div><div class="kpi-value">${formatMoney(t.total_cash_refund_cents)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Crédito em Carteira</div><div class="kpi-value text-success">${formatMoney(t.total_wallet_credit_cents)}</div></div>
        </div>

        <div class="card">
          <div class="card-header"><h2 class="card-title">Analytics de Reembolsos por Motivo</h2></div>
          ${
            analytics.top_reasons.length === 0
              ? '<div class="empty-state">O resumo aparece após o primeiro pedido. <a class="btn btn-primary btn-sm" href="#/bookings">Ver reservas</a></div>'
              : analytics.top_reasons
                  .map((r) => {
                    const w = Math.max(4, Math.round((r.amount_cents / maxReasonCents) * 100));
                    return `<div style="margin-bottom:10px">
                      <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:3px">
                        <span><strong>${escapeHtml(r.reason)}</strong> (${r.count}x)</span>
                        <span class="mono">${formatMoney(r.amount_cents)}</span>
                      </div>
                      <div style="height:8px;background:var(--bg-subtle);border-radius:999px;overflow:hidden">
                        <div style="width:${w}%;height:100%;background:var(--brand-primary)"></div>
                      </div>
                    </div>`;
                  })
                  .join('')
          }
        </div>

        <div class="card">
          <div class="card-header"><h2 class="card-title">Fila de Aprovação & Processamento (${refunds.length})</h2></div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Reserva</th><th>Cliente</th><th>Modo</th><th class="text-right">Valor</th><th>Motivo</th><th>Status</th>${canOperateFinance ? '<th>Ações</th>' : ''}</tr></thead>
              <tbody>
                ${
                  refunds.length === 0
                    ? '<tr><td colspan="7" class="empty-state">Abra uma reserva para registrar um pedido de devolução. <a class="btn btn-primary btn-sm" href="#/bookings">Ver reservas</a></td></tr>'
                    : refunds
                        .map(
                          (rf) => `<tr>
                            <td><button type="button" class="btn btn-sm mono" data-go-bk="${rf.booking_id}">${escapeHtml(rf.booking_code)}</button></td>
                            <td>${escapeHtml(rf.customer_name)}</td>
                            <td>${statusBadge(rf.refund_mode)}</td>
                            <td class="text-right mono">${formatMoney(rf.amount_cents)}</td>
                            <td>${escapeHtml(rf.reason)}</td>
                            <td>${statusBadge(rf.status)}</td>
                            ${
                              canOperateFinance
                                ? `<td><div class="btn-group">
                                    ${rf.status === 'solicitado' ? `<button type="button" class="btn btn-sm" data-rf-act="${rf.id}" data-rf-st="em_analise">Analisar</button>` : ''}
                                    ${rf.status === 'solicitado' || rf.status === 'em_analise' ? `<button type="button" class="btn btn-sm" data-rf-act="${rf.id}" data-rf-st="aprovado">Aprovar</button>` : ''}
                                    ${rf.status === 'solicitado' || rf.status === 'em_analise' || rf.status === 'aprovado' ? `<button type="button" class="btn btn-sm btn-primary" data-rf-act="${rf.id}" data-rf-st="processado">Processar</button><button type="button" class="btn btn-sm btn-danger" data-rf-act="${rf.id}" data-rf-st="rejeitado">Rejeitar</button>` : '<span class="muted">-</span>'}
                                  </div></td>`
                                : ''
                            }
                          </tr>`,
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      `;
    } else if (tab === 'vouchers') {
      const vouchers = await apiRequest<GiftVoucherRow[]>('GET', '/api/gift-vouchers');
      bodyHtml = `
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Gift Vouchers & Cartas de Crédito (${vouchers.length})</h2>
            ${canOperateFinance ? '<button type="button" class="btn btn-primary" id="btn-new-gv">+ Emitir Gift Voucher</button>' : ''}
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Código</th><th>Cliente</th><th class="text-right">Inicial</th><th class="text-right">Saldo Disponível</th><th>Validade</th><th>Status</th></tr></thead>
              <tbody>
                ${
                  vouchers.length === 0
                    ? '<tr><td colspan="6" class="empty-state">Emita um vale-presente que possa ser resgatado em parcelas. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-new-gv">Emitir vale-presente</button></td></tr>'
                    : vouchers
                        .map(
                          (gv) => `<tr>
                            <td class="mono"><strong>${escapeHtml(gv.code)}</strong></td>
                            <td>${escapeHtml(gv.customer_name ?? 'Portador Livre')}</td>
                            <td class="text-right mono">${formatMoney(gv.initial_amount_cents)}</td>
                            <td class="text-right mono"><strong>${formatMoney(gv.remaining_amount_cents)}</strong></td>
                            <td class="mono">${gv.expires_at ? formatDate(gv.expires_at) : 'Sem expiração'}</td>
                            <td>${statusBadge(gv.status)}</td>
                          </tr>`,
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      `;
    } else if (tab === 'bank' || tab === 'fiscal') {
      bodyHtml = '<div id="finance-extension" aria-live="polite"></div>';
    } else {
      let dreBlock = '<div class="empty-state">Acompanhe o resultado financeiro assim que uma reserva for criada. <a class="btn btn-primary btn-sm" href="#/bookings">Ver reservas</a></div>';
      if (selectedBookingId !== null) {
        const dre = await apiRequest<DreReport>('GET', `/api/bookings/${selectedBookingId}/dre`);
        dreBlock = `
          <div class="kpi-grid">
            <div class="kpi-card"><div class="kpi-label">Receita Bruta</div><div class="kpi-value">${formatMoney(dre.gross_revenue_cents)}</div></div>
            <div class="kpi-card"><div class="kpi-label">Custo Fornecedor</div><div class="kpi-value">${formatMoney(dre.supplier_cost_cents)}</div></div>
            <div class="kpi-card"><div class="kpi-label">Taxas + Comissão</div><div class="kpi-value">${formatMoney(dre.payment_fees_cents + dre.commission_cents)}</div></div>
            <div class="kpi-card"><div class="kpi-label">Lucro Líquido (${escapeHtml(dre.net_margin_pct)}%)</div><div class="kpi-value text-success">${formatMoney(dre.net_profit_cents)}</div></div>
          </div>
          <div class="table-wrap" style="margin-bottom:14px">
            <table class="data-table">
              <tbody>
                <tr><td><strong>Código / Status</strong></td><td class="mono">${escapeHtml(dre.booking_code)} ${statusBadge(dre.status)}</td></tr>
                <tr><td><strong>Recebido do Cliente / Em Aberto</strong></td><td class="mono">${formatMoney(dre.client_paid_cents)} / ${formatMoney(dre.client_open_cents)}</td></tr>
                <tr><td><strong>Pago a Fornecedores / Em Aberto</strong></td><td class="mono">${formatMoney(dre.supplier_paid_cents)} / ${formatMoney(dre.supplier_open_cents)}</td></tr>
              </tbody>
            </table>
          </div>
          <div class="btn-group no-print">
            <button type="button" class="btn" id="btn-print-dre">Imprimir DRE</button>
            ${
              canOperateFinance && dre.status !== 'cancelada' && dre.status !== 'concluida'
                ? '<button type="button" class="btn btn-danger" id="btn-dre-cancel">Cancelar Reserva (Multa/Crédito)</button>'
                : ''
            }
          </div>
        `;
      }

      bodyHtml = `
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">DRE Unitário por Reserva & Cancelamento Escalonado</h2>
            <select id="dre-bk-sel" class="input no-print" style="width:260px">
              ${bookings.map((b) => `<option value="${b.id}" ${b.id === selectedBookingId ? 'selected' : ''}>${escapeHtml(b.code)} — ${escapeHtml(b.destination)} (${escapeHtml(b.status)})</option>`).join('')}
            </select>
          </div>
          ${dreBlock}
        </div>
      `;
    }

    container.innerHTML = `
      <div class="toolbar no-print">
        <div class="muted">Posição consolidada em tempo real no SQLite.</div>
        ${canOperateFinance ? '<button type="button" class="btn btn-primary" id="btn-mark-overdue">Detectar Inadimplência & Risco</button>' : ''}
      </div>

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Caixa Líquido Realizado</div>
          <div class="kpi-value ${cashflow.net_cash_position_cents >= 0 ? 'text-success' : 'text-danger'}">${formatMoney(cashflow.net_cash_position_cents)}</div>
          <div class="kpi-sub">Recebido: ${formatMoney(cashflow.receivables.total_received_cents)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Contas a Receber</div>
          <div class="kpi-value">${formatMoney(cashflow.receivables.to_receive_cents + cashflow.receivables.overdue_receive_cents)}</div>
          <div class="kpi-sub">Vencido: <strong class="text-danger">${formatMoney(cashflow.receivables.overdue_receive_cents)}</strong></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Repasses a Fornecedores</div>
          <div class="kpi-value">${formatMoney(cashflow.payables.to_pay_suppliers_cents)}</div>
          <div class="kpi-sub">Pago: ${formatMoney(cashflow.payables.total_paid_suppliers_cents)} | Vencido: ${formatMoney(cashflow.payables.overdue_payables_cents)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Comissões Pendentes / Pagas</div>
          <div class="kpi-value">${formatMoney(cashflow.commissions.commissions_pending_cents)}</div>
          <div class="kpi-sub">Pagas: ${formatMoney(cashflow.commissions.commissions_paid_cents)}</div>
        </div>
      </div>

      ${
        lastRiskReport
          ? `<div class="alert-banner ${lastRiskReport.at_risk_bookings.length > 0 ? 'danger' : 'success'}">
              Varredura (${escapeHtml(lastRiskReport.as_of_date)}): ${lastRiskReport.overdue_receivables_marked} recebível(eis) e ${lastRiskReport.overdue_payables_marked} pagável(is) vencidos marcados. Reservas em risco: ${lastRiskReport.at_risk_bookings.length}.
            </div>`
          : ''
      }

      ${tabsHtml}
      ${bodyHtml}
    `;

    container.querySelectorAll('[data-fin-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        tab = (btn as HTMLElement).dataset.finTab as typeof tab;
        void draw();
      });
    });

    const extension = container.querySelector<HTMLElement>('#finance-extension');
    if (extension) {
      await (tab === 'bank' ? renderBank(extension) : renderFiscal(extension));
      return;
    }

    container.querySelectorAll<HTMLButtonElement>('[data-pix-rec]').forEach((button) => {
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const pix = await apiRequest<PixCharge>('GET', '/api/receivables/' + Number(button.dataset.pixRec) + '/pix');
          const customer = await apiRequest<{ phone?: string | null }>('GET', '/api/customers/' + Number(button.dataset.pixCustomer))
            .catch(() => null);
          openModal({ title: 'Cobrar via Pix', bodyHtml: pixPanel(pix, customer?.phone),
            onMount: bindPixPanel });
        } catch (error) {
          showToast(error instanceof Error ? error.message : 'Não foi possível gerar o Pix.', 'error');
        } finally { button.disabled = false; }
      });
    });

    container.querySelectorAll('[data-go-bk]').forEach((btn) => {
      btn.addEventListener('click', () => router.navigate(`/bookings/${(btn as HTMLElement).dataset.goBk}`));
    });

    container.querySelector('#rec-status-filter')?.addEventListener('change', (ev) => {
      recStatusFilter = (ev.target as HTMLSelectElement).value;
      void draw();
    });
    container.querySelector('#pay-status-filter')?.addEventListener('change', (ev) => {
      payStatusFilter = (ev.target as HTMLSelectElement).value;
      void draw();
    });

    container.querySelector('#btn-mark-overdue')?.addEventListener('click', async () => {
      try {
        lastRiskReport = await apiRequest('POST', '/api/finance/mark-overdue', {});
        showToast('Varredura de inadimplência executada', 'info');
        await draw();
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Erro na varredura', 'error');
      }
    });

    container.querySelector('#btn-fin-new-rec')?.addEventListener('click', () => {
      const activeBookings = bookings.filter((b) => b.status !== 'cancelada');
      openModal({
        title: 'Novo Parcelamento (Contas a Receber)',
        bodyHtml: `
          <form id="f-fin-gen-rec" class="form-grid">
            <div class="field" style="grid-column:1/-1"><label>Reserva</label>
              <select class="input" name="booking_id" required>
                ${activeBookings.map((b) => `<option value="${b.id}">${escapeHtml(b.code)} — ${escapeHtml(b.destination)} (${formatMoney(b.total_sell_cents)})</option>`).join('')}
              </select>
            </div>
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
        footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="f-fin-gen-rec">Gerar Parcelas</button>`,
        onMount(box) {
          box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
          box.querySelector('#f-fin-gen-rec')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const fd = new FormData(ev.currentTarget as HTMLFormElement);
            try {
              await apiRequest('POST', `/api/bookings/${fd.get('booking_id')}/receivables`, {
                num_installments: Number(fd.get('num_installments')),
                method: String(fd.get('method')),
                first_due_date: String(fd.get('first_due_date')),
                fee_pct: Number(fd.get('fee_pct')),
              });
              closeOverlay();
              showToast('Parcelamento criado', 'success');
              await draw();
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Erro ao gerar parcelamento', 'error');
            }
          });
        },
      });
    });

    container.querySelectorAll('[data-pay-rec]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const el = btn as HTMLElement;
        const recId = Number(el.dataset.payRec);
        const saldo = Number(el.dataset.recSaldo ?? 0);
        const walletCents = Number(el.dataset.recWallet ?? 0);
        const custName = el.dataset.recCust ?? '';
        openModal({
          title: `Receber Parcela #${recId}`,
          bodyHtml: `
            ${custName ? `<div class="alert-banner ${walletCents > 0 ? 'success' : ''}" style="margin-bottom:10px">Cliente: <strong>${escapeHtml(custName)}</strong> — Crédito em carteira disponível: <strong class="mono">${formatMoney(walletCents)}</strong></div>` : ''}
            <form id="f-fin-rec" class="form-grid">
              <div class="field"><label>Valor R$ (saldo restante: ${formatMoney(saldo)})</label><input class="input" name="amount" value="${(saldo / 100).toFixed(2)}" /></div>
              <div class="field"><label>Meio de Pagamento</label>
                <select class="input" name="method">
                  <option value="">Manter da parcela</option>
                  <option value="pix">pix</option>
                  <option value="cartao_credito">cartao_credito</option>
                  <option value="boleto">boleto</option>
                  <option value="transferencia">transferencia</option>
                  <option value="faturado_pj">faturado_pj</option>
                  <option value="credito_carteira">credito_carteira</option>
                </select>
              </div>
            </form>
          `,
          footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="f-fin-rec">Confirmar</button>`,
          onMount(box) {
            box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
            box.querySelector('#f-fin-rec')?.addEventListener('submit', async (ev) => {
              ev.preventDefault();
              const fd = new FormData(ev.currentTarget as HTMLFormElement);
              const amtRaw = String(fd.get('amount') ?? '').trim();
              const meth = String(fd.get('method') ?? '').trim();
              try {
                await apiRequest('POST', `/api/receivables/${recId}/pay`, {
                  amount_cents: amtRaw ? parseMoneyToCents(amtRaw) : undefined,
                  method: meth || undefined,
                });
                closeOverlay();
                showToast('Recebimento baixado', 'success');
                await draw();
              } catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao baixar parcela', 'error');
              }
            });
          },
        });
      });
    });

    container.querySelectorAll('[data-receipt-rec]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const recId = Number((btn as HTMLElement).dataset.receiptRec);
        try {
          const rec = await apiRequest<{
            receipt_number: string;
            issued_at: string;
            pix?: PixCharge | null;
            agency: { brand: string; support_channel: string | null };
            payer: { name: string; document: string; email: string; phone: string };
            booking: { code: string; title: string; destination: string; departure_date: string; return_date: string };
            payment: {
              installment_no: number;
              method: string;
              amount_cents: number;
              paid_cents: number;
              remaining_cents: number;
              status: string;
              paid_at: string | null;
            };
          }>('GET', `/api/receivables/${recId}/receipt`);

          openModal({
            title: `Recibo — ${rec.receipt_number}`,
            bodyHtml: `
              <div class="voucher-sheet" style="padding:14px">
                <div style="display:flex;justify-content:space-between;border-bottom:2px solid #0f4c81;padding-bottom:10px;margin-bottom:12px">
                  <div>
                    <strong>${escapeHtml(rec.agency.brand)}</strong>
                    <div class="muted">${escapeHtml(rec.agency.support_channel)}</div>
                  </div>
                  <div class="mono" style="text-align:right">
                    <strong>${escapeHtml(rec.receipt_number)}</strong>
                    <div class="muted">Emitido em ${formatDateTime(rec.issued_at)}</div>
                  </div>
                </div>
                <p>Recebemos de <strong>${escapeHtml(rec.payer.name)}</strong> (<span class="mono">${escapeHtml(rec.payer.document)}</span>) a importância de <strong>${formatMoney(rec.payment.paid_cents)}</strong> referente à parcela <strong>#${rec.payment.installment_no}</strong> da reserva <strong class="mono">${escapeHtml(rec.booking.code)}</strong> (${escapeHtml(rec.booking.title)} — ${escapeHtml(rec.booking.destination)}).</p>
                <div class="table-wrap" style="margin-top:10px">
                  <table class="data-table">
                    <tbody>
                      <tr><td>Meio de Pagamento</td><td>${escapeHtml(rec.payment.method)}</td></tr>
                      <tr><td>Valor da Parcela</td><td class="mono">${formatMoney(rec.payment.amount_cents)}</td></tr>
                      <tr><td>Valor Recebido</td><td class="mono text-success"><strong>${formatMoney(rec.payment.paid_cents)}</strong></td></tr>
                      <tr><td>Saldo Restante</td><td class="mono">${formatMoney(rec.payment.remaining_cents)}</td></tr>
                      <tr><td>Situação</td><td>${statusBadge(rec.payment.status)}</td></tr>
                    </tbody>
                  </table>
                </div>
                ${rec.pix ? pixPanel(rec.pix, rec.payer.phone) : ''}
              </div>
            `,
            footerHtml: `<button class="btn" type="button" id="m-c">Fechar</button><button class="btn" type="button" id="rec-wa">Enviar WhatsApp</button><button class="btn btn-primary" type="button" id="rec-print">Imprimir Recibo</button>`,
            onMount(box) {
              bindPixPanel(box);
              box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
              box.querySelector('#rec-print')?.addEventListener('click', () => window.print());
              box.querySelector('#rec-wa')?.addEventListener('click', () => {
                const msg = `Olá ${rec.payer.name}! Confirmamos o recebimento de ${formatMoney(rec.payment.paid_cents)} referente à parcela #${rec.payment.installment_no} da reserva ${rec.booking.code} (${rec.booking.destination}). Recibo ${rec.receipt_number}.`;
                window.open(buildWhatsAppUrl(rec.payer.phone, msg), '_blank', 'noopener');
              });
            },
          });
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao emitir recibo', 'error');
        }
      });
    });

    container.querySelectorAll('[data-pay-payable]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const payId = Number((btn as HTMLElement).dataset.payPayable);
        try {
          await apiRequest('POST', `/api/payables/${payId}/pay`, {});
          showToast('Repasse quitado', 'success');
          await draw();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao pagar fornecedor', 'error');
        }
      });
    });

    container.querySelector('#btn-fin-calc-comm')?.addEventListener('click', async () => {
      const sel = container.querySelector('#comm-bk-sel') as HTMLSelectElement | null;
      if (!sel) return;
      try {
        await apiRequest('POST', `/api/bookings/${sel.value}/commissions/calculate`, {});
        showToast('Comissão calculada', 'success');
        await draw();
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Erro ao calcular', 'error');
      }
    });

    container.querySelectorAll('[data-pay-comm]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const cid = Number((btn as HTMLElement).dataset.payComm);
        try {
          await apiRequest('POST', `/api/commissions/${cid}/pay`, {});
          showToast('Comissão paga', 'success');
          await draw();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao pagar comissão', 'error');
        }
      });
    });

    container.querySelector('#dre-bk-sel')?.addEventListener('change', (ev) => {
      selectedBookingId = Number((ev.target as HTMLSelectElement).value);
      void draw();
    });

    container.querySelector('#btn-print-dre')?.addEventListener('click', () => window.print());

    container.querySelector('#btn-dre-cancel')?.addEventListener('click', async () => {
      if (selectedBookingId === null) return;
      const bId = selectedBookingId;
      let preview: { as_of_date: string; total_paid_cents: number; penalty_cents: number; commission_cancelled_cents: number };
      try {
        preview = await apiRequest('GET', `/api/bookings/${bId}/cancel-preview`);
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Não foi possível calcular o cancelamento.', 'error');
        return;
      }
      openModal({
        title: 'Revisar cancelamento',
        bodyHtml: `
          <form id="f-dre-cancel" class="form-grid">
            <div id="cancel-impact" class="impact-preview" aria-live="polite"></div>
            <div class="field" style="grid-column:1/-1"><label for="cancel-reason">Motivo do cancelamento</label>
              <input class="input" id="cancel-reason" name="reason" minlength="5" aria-describedby="cancel-reason-error" required />
              <p id="cancel-reason-error" class="field-error" aria-live="polite"></p></div>
            <div class="field"><label for="cancel-refund">Como devolver o saldo</label>
              <select class="input" id="cancel-refund" name="refund_mode">
                <option value="credito">Crédito na Carteira</option>
                <option value="reembolso">Reembolso Financeiro</option>
              </select>
            </div>
            <div class="field"><label for="cancel-penalty">Multa ajustada em reais (opcional)</label>
              <input class="input" id="cancel-penalty" name="override_penalty" inputmode="decimal" aria-describedby="cancel-penalty-error" />
              <p id="cancel-penalty-error" class="field-error" aria-live="polite"></p></div>
          </form>
        `,
        footerHtml: `<button class="btn" type="button" id="m-c">Voltar</button><button class="btn btn-danger" type="submit" form="f-dre-cancel">Confirmar Cancelamento</button>`,
        onMount(box) {
          const reason = box.querySelector<HTMLInputElement>('#cancel-reason')!;
          const penalty = box.querySelector<HTMLInputElement>('#cancel-penalty')!;
          const mode = box.querySelector<HTMLSelectElement>('#cancel-refund')!;
          const validate = (announceReason = true) => {
            const goodReason = reason.value.trim().length >= 5;
            const raw = penalty.value.trim();
            const goodPenalty = !raw || /^\d+(?:[.,]\d{1,2})?$/.test(raw);
            const amount = raw && goodPenalty ? parseMoneyToCents(raw) : preview.penalty_cents;
            if (announceReason) {
              box.querySelector('#cancel-reason-error')!.textContent = goodReason ? '' : 'Informe um motivo com pelo menos cinco caracteres.';
              reason.setAttribute('aria-invalid', String(!goodReason));
            }
            box.querySelector('#cancel-penalty-error')!.textContent = goodPenalty ? '' : 'Use um valor como 150,00.';
            const returned = Math.max(0, preview.total_paid_cents - amount);
            box.querySelector('#cancel-impact')!.innerHTML = `<div><span>Valor recebido</span><strong class="money">${formatMoney(preview.total_paid_cents)}</strong></div>
              <div><span>Multa aplicada</span><strong class="money">${formatMoney(amount)}</strong></div>
              <div><span>${mode.value === 'credito' ? 'Crédito ao cliente' : 'Valor a devolver'}</span><strong class="money">${formatMoney(returned)}</strong></div>
              <div><span>Comissão a cancelar</span><strong class="money">${formatMoney(preview.commission_cancelled_cents)}</strong></div>`;
            return goodReason && goodPenalty;
          };
          validate(false);
          reason.addEventListener('blur', () => validate());
          reason.addEventListener('input', () => validate());
          penalty.addEventListener('input', () => validate(false));
          mode.addEventListener('change', () => validate(false));
          box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
          box.querySelector('#f-dre-cancel')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            if (!validate()) return;
            const fd = new FormData(ev.currentTarget as HTMLFormElement);
            const ovRaw = String(fd.get('override_penalty') ?? '').trim();
            try {
              const res = await apiRequest<{
                cancellation_summary: {
                  penalty_cents: number;
                  credit_issued_cents: number;
                  refund_amount_cents: number;
                };
              }>('POST', `/api/bookings/${bId}/cancel`, {
                reason: String(fd.get('reason')),
                refund_mode: String(fd.get('refund_mode')),
                override_penalty_cents: ovRaw ? parseMoneyToCents(ovRaw) : undefined,
                as_of_date: preview.as_of_date,
                expected_paid_cents: preview.total_paid_cents,
                expected_penalty_cents: ovRaw ? parseMoneyToCents(ovRaw) : preview.penalty_cents,
              });
              closeOverlay();
              showToast(
                `Cancelada! Multa: ${formatMoney(res.cancellation_summary.penalty_cents)} | Crédito: ${formatMoney(res.cancellation_summary.credit_issued_cents)}`,
                'info',
              );
              await draw();
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Erro ao cancelar', 'error');
            }
          });
        },
      });
    });

    container.querySelectorAll('[data-redeem-rec]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const el = btn as HTMLElement;
        const recId = Number(el.dataset.redeemRec);
        const saldo = Number(el.dataset.recSaldo ?? 0);
        openModal({
          title: `Resgatar Gift Voucher — Parcela #${recId}`,
          bodyHtml: `
            <form id="f-redeem-gv" class="form-grid">
              <div class="field"><label>Código do Gift Voucher</label><input class="input" name="voucher_code" placeholder="GV-..." required /></div>
              <div class="field"><label>Valor R$ (saldo parcela: ${formatMoney(saldo)})</label><input class="input" name="amount" value="${(saldo / 100).toFixed(2)}" /></div>
            </form>
          `,
          footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="f-redeem-gv">Resgatar</button>`,
          onMount(box) {
            box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
            box.querySelector('#f-redeem-gv')?.addEventListener('submit', async (ev) => {
              ev.preventDefault();
              const fd = new FormData(ev.currentTarget as HTMLFormElement);
              const amtRaw = String(fd.get('amount') ?? '').trim();
              try {
                await apiRequest('POST', `/api/receivables/${recId}/redeem-voucher`, {
                  voucher_code: String(fd.get('voucher_code')),
                  amount_cents: amtRaw ? parseMoneyToCents(amtRaw) : undefined,
                });
                closeOverlay();
                showToast('Gift Voucher resgatado na parcela!', 'success');
                await draw();
              } catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao resgatar gift voucher', 'error');
              }
            });
          },
        });
      });
    });

    container.querySelectorAll('[data-rf-act]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const el = btn as HTMLElement;
        const rfId = Number(el.dataset.rfAct);
        const nextStatus = String(el.dataset.rfSt);
        try {
          await apiRequest('PATCH', `/api/refund-requests/${rfId}`, {
            status: nextStatus,
          });
          showToast(`Reembolso atualizado para '${nextStatus}'`, 'success');
          await draw();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Erro ao atualizar reembolso', 'error');
        }
      });
    });

    container.querySelector('#btn-new-gv')?.addEventListener('click', async () => {
      try {
        const custPage = await apiRequest<{ items: Array<{ id: number; name: string }> }>(
          'GET',
          '/api/customers?limit=100',
        );
        openModal({
          title: 'Emitir Gift Voucher / Carta de Crédito',
          bodyHtml: `
            <form id="f-new-gv" class="form-grid">
              <div class="field"><label>Código (opcional, gera automático)</label><input class="input" name="code" placeholder="GV-2026-VIP" /></div>
              <div class="field"><label>Valor (R$)</label><input class="input" name="amount" value="500.00" required /></div>
              <div class="field"><label>Cliente Vinculado (opcional)</label>
                <select class="input" name="customer_id">
                  <option value="">Portador Livre (qualquer cliente)</option>
                  ${custPage.items.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')}
                </select>
              </div>
              <div class="field"><label>Validade (opcional)</label><input class="input" name="expires_at" type="date" /></div>
              <div class="field" style="grid-column:1/-1"><label>Notas</label><input class="input" name="notes" /></div>
            </form>
          `,
          footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="f-new-gv">Emitir Voucher</button>`,
          onMount(box) {
            box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
            box.querySelector('#f-new-gv')?.addEventListener('submit', async (ev) => {
              ev.preventDefault();
              const fd = new FormData(ev.currentTarget as HTMLFormElement);
              const cidRaw = String(fd.get('customer_id') ?? '').trim();
              try {
                await apiRequest('POST', '/api/gift-vouchers', {
                  code: String(fd.get('code') ?? '').trim() || undefined,
                  initial_amount_cents: parseMoneyToCents(String(fd.get('amount'))),
                  customer_id: cidRaw ? Number(cidRaw) : undefined,
                  expires_at: String(fd.get('expires_at') ?? '') || undefined,
                  notes: String(fd.get('notes') ?? '') || undefined,
                });
                closeOverlay();
                showToast('Gift Voucher emitido!', 'success');
                await draw();
              } catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao emitir voucher', 'error');
              }
            });
          },
        });
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Erro ao carregar clientes', 'error');
      }
    });
  };

  await draw();
}
