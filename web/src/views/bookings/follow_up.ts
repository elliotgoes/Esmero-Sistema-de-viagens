import { apiRequest } from '../../api.js';
import { hasAnyRole } from '../../state.js';
import {
  closeOverlay,
  escapeHtml,
  formatDate,
  formatDateTime,
  formatMoney,
  openModal,
  parseMoneyToCents,
  showToast,
  statusBadge,
} from '../../ui.js';
import type { BookingDetail } from './types.js';

export async function renderBookingPostSale(bookingId: number, b: BookingDetail): Promise<string> {
  const [allIncidents, npsReport] = await Promise.all([
    apiRequest<Array<{ id: number; booking_id: number; category: string; severity: string; description: string; status: string; compensation_cents: number; resolution_notes: string | null }>>('GET', '/api/incidents'),
    apiRequest<{ responses: Array<{ booking_id: number; score: number; comment: string | null }> }>('GET', '/api/reports/nps'),
  ]);
  const bkIncidents = allIncidents.filter((i) => i.booking_id === bookingId);
  const bkNps = npsReport.responses.find((n) => n.booking_id === bookingId);

  return `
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
}

export async function renderBookingCare(bookingId: number, b: BookingDetail, canAssignTraveler: boolean): Promise<string> {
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

  // Mesmo teto do servidor: recebido menos multa, o que já voltou ao cliente e os pedidos em análise.
  const requested = refunds
    .filter((rf) => ['solicitado', 'em_analise', 'aprovado'].includes(rf.status))
    .reduce((sum, rf) => sum + rf.amount_cents, 0);
  const refundable =
    b.total_paid_cents - b.cancellation_penalty_cents - b.refund_amount_cents - b.credit_issued_cents - requested;

  return `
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
              ${refundable > 0 ? `<button type="button" class="btn btn-sm btn-danger" id="btn-req-refund" data-refundable="${refundable}">+ Solicitar Reembolso</button>` : ''}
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

export function bindBookingFollowUpActions(
  container: HTMLElement,
  bookingId: number,
  b: BookingDetail,
  draw: () => Promise<void>,
): void {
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

  container.querySelector<HTMLElement>('#btn-req-refund')?.addEventListener('click', (event) => {
    const refundable = Number((event.currentTarget as HTMLElement).dataset.refundable);
    openModal({
      title: `Solicitar Reembolso — ${b.code}`,
      bodyHtml: `
          <form id="form-bk-refund" class="form-grid">
            <div class="field"><label>Valor (R$, saldo reembolsável: ${formatMoney(refundable)})</label><input class="input" name="amount" value="${(refundable / 100).toFixed(2)}" required /></div>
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
}
