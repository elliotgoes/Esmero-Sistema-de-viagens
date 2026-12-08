import { apiRequest } from '../../api.js';
import { hasAnyRole } from '../../state.js';
import { escapeHtml, formatDate, formatDateTime, formatMoney, statusBadge } from '../../ui.js';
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
