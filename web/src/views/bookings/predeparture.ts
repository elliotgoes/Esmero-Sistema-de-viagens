import { apiRequest } from '../../api.js';
import { escapeHtml, formatDate, formatDateTime, formatDocument, formatMoney, statusBadge } from '../../ui.js';
import type { BookingDetail, ReadinessResult, VoucherResult } from './types.js';

export function renderBookingOperations(b: BookingDetail, rooming: VoucherResult['rooming'], canPnr: boolean, canAssignTraveler: boolean): string {
  return `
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
}

export function renderBookingReadiness(readiness: ReadinessResult): string {
  return `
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
}

export async function renderBookingVoucher(bookingId: number): Promise<string> {
  try {
    const vch = await apiRequest<VoucherResult>('GET', `/api/bookings/${bookingId}/voucher`);
    return `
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
    return `<div class="alert-banner warning">${escapeHtml(err instanceof Error ? err.message : 'Voucher indisponível neste status')}</div>`;
  }
}
