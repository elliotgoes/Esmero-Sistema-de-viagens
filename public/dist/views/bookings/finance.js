import { apiRequest } from '../../api.js';
import { closeOverlay, escapeHtml, formatDate, formatMoney, openModal, parseMoneyToCents, showToast, statusBadge } from '../../ui.js';
export function renderBookingFinance(b, dre, canFinance, canPayOrCancel) {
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
                ${b.receivables.length === 0
        ? '<tr><td colspan="7" class="empty-state">Gere as parcelas para registrar pagamentos. <a class="btn btn-primary btn-sm" href="#/finance">Abrir financeiro</a></td></tr>'
        : b.receivables
            .map((r) => `<tr>
                            <td class="mono">#${r.installment_no}</td>
                            <td>${escapeHtml(r.method)}</td>
                            <td class="mono">${formatDate(r.due_date)}</td>
                            <td class="text-right mono">${formatMoney(r.amount_cents)}</td>
                            <td class="text-right mono">${formatMoney(r.paid_cents)}</td>
                            <td>${statusBadge(r.status)}</td>
                            ${canPayOrCancel && (r.status === 'pendente' || r.status === 'parcial' || r.status === 'atrasado') ? `<td><button type="button" class="btn btn-sm btn-primary" data-pay-rec="${r.id}">Baixar Pagamento</button></td>` : canPayOrCancel ? '<td>-</td>' : ''}
                          </tr>`)
            .join('')}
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
                ${b.payables.length === 0
        ? '<tr><td colspan="6" class="empty-state">Os repasses aparecem quando há serviços de fornecedores na reserva. <a class="btn btn-primary btn-sm" href="#/finance">Ver contas a pagar</a></td></tr>'
        : b.payables
            .map((p) => `<tr>
                            <td><strong>${escapeHtml(p.supplier_name ?? `Fornecedor #${p.supplier_id}`)}</strong></td>
                            <td>${escapeHtml(p.description)}</td>
                            <td class="mono">${formatDate(p.due_date)}</td>
                            <td class="text-right mono">${formatMoney(p.amount_cents)}</td>
                            <td>${statusBadge(p.status)}</td>
                            ${canPayOrCancel && (p.status === 'pendente' || p.status === 'atrasado')
            ? `<td><button type="button" class="btn btn-sm btn-primary" data-pay-payable="${p.id}">Quitar Repasse</button></td>`
            : canPayOrCancel
                ? `<td>${p.paid_at ? `<span class="mono muted">${formatDate(p.paid_at)}</span>` : '-'}</td>`
                : ''}
                          </tr>`)
            .join('')}
              </tbody>
            </table>
          </div>
        </div>` : ''}
      `;
}
export function bindBookingFinanceActions(container, bookingId, b, draw) {
    container.querySelectorAll('[data-pay-payable]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const payId = Number(btn.dataset.payPayable);
            try {
                await apiRequest('POST', `/api/payables/${payId}/pay`, {});
                showToast('Repasse ao fornecedor quitado', 'success');
                await draw();
            }
            catch (err) {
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
                    const fd = new FormData(ev.currentTarget);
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
                    }
                    catch (err) {
                        showToast(err instanceof Error ? err.message : 'Erro ao gerar parcelas', 'error');
                    }
                });
            },
        });
    });
    container.querySelectorAll('[data-pay-rec]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const recId = Number(btn.dataset.payRec);
            const rec = b.receivables.find((x) => x.id === recId);
            if (!rec)
                return;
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
                        const fd = new FormData(ev.currentTarget);
                        try {
                            await apiRequest('POST', `/api/receivables/${recId}/pay`, {
                                amount_cents: parseMoneyToCents(String(fd.get('amount'))),
                                method: String(fd.get('method')),
                            });
                            closeOverlay();
                            showToast('Recebimento registrado', 'success');
                            await draw();
                        }
                        catch (err) {
                            showToast(err instanceof Error ? err.message : 'Erro ao baixar parcela', 'error');
                        }
                    });
                },
            });
        });
    });
    container.querySelector('#btn-calc-comm')?.addEventListener('click', async () => {
        try {
            const comm = await apiRequest('POST', `/api/bookings/${bookingId}/commissions/calculate`, {});
            showToast(`Comissão calculada: ${formatMoney(comm.commission_cents)} (${comm.status})`, 'success');
            await draw();
        }
        catch (err) {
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
                    const fd = new FormData(ev.currentTarget);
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
                    }
                    catch (err) {
                        showToast(err instanceof Error ? err.message : 'Erro ao cancelar', 'error');
                    }
                });
            },
        });
    });
}
