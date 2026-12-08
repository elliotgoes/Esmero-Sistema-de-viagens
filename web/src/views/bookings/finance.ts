import { escapeHtml, formatDate, formatMoney, statusBadge } from '../../ui.js';
import type { BookingDetail } from './types.js';

export function renderBookingFinance(b: BookingDetail, dre: Record<string, unknown>, canFinance: boolean, canPayOrCancel: boolean): string {
  return `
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
}
