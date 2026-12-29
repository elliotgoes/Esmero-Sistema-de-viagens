import { apiRequest } from '../api.js';
import { bindPixPanel, pixPanel, type PixCharge } from '../pix.js';
import {
  buildWhatsAppUrl,
  escapeHtml,
  formatDate,
  formatDateTime,
  formatDocument,
  formatMoney,
  proposalTotalsHtml,
  showToast,
  statusBadge,
  type AgencySettingsDto,
} from '../ui.js';

interface PublicProposalResponse {
  share_token: string;
  expires_at: string;
  agency: AgencySettingsDto;
  inclusions?: string[];
  exclusions?: string[];
  pix?: PixCharge | null;
  proposal: {
    id: number;
    code: string;
    version: number;
    title: string;
    destination: string;
    country: string;
    is_international: boolean;
    departure_date: string;
    return_date: string;
    travelers_count: number;
    valid_until: string;
    status: string;
    customer_name: string;
    subtotal_sell_cents: number;
    discount_cents: number;
    discount_pct: number;
    total_sell_cents: number;
    notes: string | null;
  };
  items: Array<{
    id: number;
    service_type: string;
    description: string;
    quantity: number;
    discount_cents: number;
    sell_brl_cents: number;
  }>;
  itinerary: Array<{
    day_number: number;
    day_date: string | null;
    title: string;
    description: string;
    location: string | null;
  }>;
  feedback: Array<{
    id: number;
    action: string;
    client_name: string | null;
    comment: string | null;
    created_at: string;
  }>;
}

interface PublicVoucherResponse {
  share_token: string;
  expires_at: string;
  voucher_number: string;
  generated_at: string;
  agency: AgencySettingsDto;
  inclusions?: string[];
  exclusions?: string[];
  pix?: PixCharge | null;
  booking: {
    code: string;
    title: string;
    destination: string;
    country: string;
    is_international: boolean;
    departure_date: string;
    return_date: string;
    status: string;
  };
  customer: { name: string };
  services: Array<{
    service_type: string;
    supplier_name: string;
    description: string;
    quantity: number;
    pnr_code: string | null;
    ticket_number: string | null;
    status: string;
  }>;
  rooming: {
    rooms: Array<{
      room_label: string;
      room_type: string | null;
      travelers: Array<{
        full_name: string;
        category: string;
      }>;
    }>;
    unassigned_travelers: Array<{
      full_name: string;
      category: string;
    }>;
  };
  itinerary: Array<{
    day_number: number;
    day_date: string | null;
    title: string;
    description: string;
    location: string | null;
  }>;
  insurances?: Array<{
    insurer_name: string;
    plan_name: string;
    policy_number: string;
    coverage_start: string;
    coverage_end: string;
    medical_coverage_usd: number | null;
    emergency_phone: string | null;
  }>;
  notes?: Array<{
    author_name: string;
    content: string;
    created_at: string;
  }>;
}

interface TrackBookingResponse {
  agency: AgencySettingsDto;
  booking: {
    code: string;
    title: string;
    destination: string;
    country: string;
    is_international: boolean;
    departure_date: string;
    return_date: string;
    status: string;
  };
  customer: { name: string };
  checklist: { ready: boolean; pending_count: number; warning_count: number };
  voucher_share_token: string | null;
  services: PublicVoucherResponse['services'];
  itinerary: PublicVoucherResponse['itinerary'];
  insurances: NonNullable<PublicVoucherResponse['insurances']>;
  notes: NonNullable<PublicVoucherResponse['notes']>;
}

export function agencyMetaHtml(agency: AgencySettingsDto): string {
  const parts: string[] = [];
  if (agency.cnpj) parts.push(`CNPJ ${formatDocument(agency.cnpj)}`);
  if (agency.cadastur) parts.push(`CADASTUR ${agency.cadastur}`);
  const phone = agency.phone?.replace(/[^+\d]/g, '');
  return `<div class="agency-contact">
    ${parts.map((part) => `<span>${escapeHtml(part)}</span>`).join('')}
    ${phone ? `<a href="tel:${escapeHtml(phone)}">Ligar para a agência</a>` : ''}
  </div>`;
}

function publicTables(root: HTMLElement): void {
  for (const table of root.querySelectorAll('table')) {
    const labels = Array.from(table.querySelectorAll('thead th'), (th) => th.textContent ?? '');
    if (!labels.length) continue;
    table.setAttribute('role', 'table');
    for (const group of table.querySelectorAll('thead, tbody, tfoot')) group.setAttribute('role', 'rowgroup');
    for (const header of table.querySelectorAll('th')) header.scope = 'col';
    for (const row of table.rows) {
      row.setAttribute('role', 'row');
      for (let index = 0; index < row.cells.length; index++) {
        const cell = row.cells[index]!;
        if (cell.tagName !== 'TD') continue;
        cell.setAttribute('role', 'cell');
        if (cell.colSpan === 1 && !row.closest('tfoot')) cell.dataset.label = labels[index] ?? '';
      }
    }
  }
  bindPixPanel(root);
}

export function packageTerms(inclusions: string[] = [], exclusions: string[] = [], included = 'O que está incluso', excluded = 'O que não está incluso'): string {
  return `<div class="grid-2 trip-terms">
    <section><h3>${escapeHtml(included)}</h3>${inclusions.length
      ? `<ul>${inclusions.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`
      : '<p>Confira os serviços listados nesta página.</p>'}</section>
    <section><h3>${escapeHtml(excluded)}</h3>${exclusions.length
      ? `<ul>${exclusions.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`
      : '<p>Fale com a agência se precisar confirmar algum serviço adicional.</p>'}</section>
  </div>`;
}

function agencyFooterHtml(agency: AgencySettingsDto): string {
  const waBtn = agency.whatsapp
    ? `<a class="btn btn-primary public-whatsapp no-print" href="${escapeHtml(buildWhatsAppUrl(agency.whatsapp, `Olá ${agency.trade_name}, preciso de atendimento.`))}" target="_blank" rel="noopener">Falar no WhatsApp</a>`
    : '';
  return `
    <footer class="agency-footer">
      <div class="muted">
        ${escapeHtml(agency.footer_note ?? agency.trade_name)}
        ${agency.address ? `<div>${escapeHtml(agency.address)}</div>` : ''}
      </div>
      ${agencyMetaHtml(agency)}
      ${waBtn}
    </footer>
  `;
}

export async function renderPublicProposalPage(
  container: HTMLElement,
  token: string,
): Promise<void> {
  const draw = async (): Promise<void> => {
    try {
      const data = await apiRequest<PublicProposalResponse>(
        'GET',
        `/api/public/proposals/${encodeURIComponent(token)}`,
      );
      const p = data.proposal;
      const ag = data.agency;
      const brandColor = /^#[0-9a-fA-F]{6}$/.test(ag.brand_color ?? '') ? ag.brand_color : '#0f4c81';
      const locked = ['convertida', 'expirada', 'rejeitada', 'substituida'].includes(p.status);

      container.innerHTML = `
        <div class="public-wrap">
          <div class="toolbar no-print">
            <div><strong>${escapeHtml(ag.trade_name)}</strong> · Portal da Proposta</div>
            <button type="button" class="btn btn-primary" id="pub-print-prop">Imprimir / PDF</button>
          </div>

          <div class="voucher-sheet">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid ${escapeHtml(brandColor)};padding-bottom:14px;margin-bottom:18px;flex-wrap:wrap;gap:12px">
              <div>
                <div class="muted"><strong>${escapeHtml(ag.trade_name)}</strong></div>
                <h1 style="margin:2px 0 0;font-size:22px;color:${escapeHtml(brandColor)}">${escapeHtml(p.title)}</h1>
                <div class="muted" style="margin-top:4px">
                  Preparado para <strong>${escapeHtml(p.customer_name)}</strong> · ${escapeHtml(p.destination)} (${escapeHtml(p.country)})
                </div>
                ${agencyMetaHtml(ag)}
              </div>
              <div style="text-align:right">
                <div class="mono" style="font-weight:700">${escapeHtml(p.code)} (v${p.version})</div>
                <div style="margin-top:4px">${statusBadge(p.status)}</div>
                <div class="muted">Válida até ${formatDate(p.valid_until)}</div>
              </div>
            </div>

            <div class="kpi-grid">
              <div class="kpi-card">
                <div class="kpi-label">Período da Viagem</div>
                <div class="kpi-value">${formatDate(p.departure_date)} → ${formatDate(p.return_date)}</div>
                <div class="kpi-sub">${p.travelers_count} viajante(s)</div>
              </div>
              <div class="kpi-card">
                <div class="kpi-label">Investimento Total</div>
                <div class="kpi-value text-success">${formatMoney(p.total_sell_cents)}</div>
                <div class="kpi-sub">${p.discount_cents > 0 ? `Desconto aplicado: ${formatMoney(p.discount_cents)}` : 'Valores finais em BRL com taxas incluídas'}</div>
              </div>
            </div>

            ${p.notes ? `<div class="alert-banner" style="background:#f8fafc">${escapeHtml(p.notes)}</div>` : ''}

            ${packageTerms(data.inclusions, data.exclusions)}
            <h3>Serviços da proposta</h3>
            <div class="table-wrap" style="margin-bottom:18px">
              <table class="data-table">
                <thead><tr><th>Tipo</th><th>Descrição</th><th class="text-right">Qtd</th><th class="text-right">Valor</th></tr></thead>
                <tbody>
                  ${data.items
                    .map(
                      (it) => `<tr>
                        <td>${statusBadge(it.service_type)}</td>
                        <td>${escapeHtml(it.description)}</td>
                        <td class="text-right mono">${it.quantity}</td>
                        <td class="text-right mono"><strong>${formatMoney(it.sell_brl_cents + it.discount_cents)}</strong></td>
                      </tr>`,
                    )
                    .join('')}
                </tbody>
                ${proposalTotalsHtml(p)}
              </table>
            </div>

            ${
              data.itinerary.length > 0
                ? `<h3>Passo a passo da viagem</h3>
                   <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:18px">
                     ${data.itinerary
                       .map(
                         (d) => `<div style="border:1px solid #e2e8f0;border-radius:6px;padding:10px">
                           <strong>Dia ${escapeHtml(d.day_number)}: ${escapeHtml(d.title)}</strong>
                           ${d.day_date ? `<span class="mono muted"> (${formatDate(d.day_date)})</span>` : ''}
                           ${d.location ? `<span class="badge badge-neutral">${escapeHtml(d.location)}</span>` : ''}
                           <div class="muted" style="margin-top:4px">${escapeHtml(d.description)}</div>
                         </div>`,
                       )
                       .join('')}
                   </div>`
                : ''
            }

            ${
              data.feedback.length > 0
                ? `<h3 style="margin:18px 0 8px">Histórico de Respostas</h3>
                   ${data.feedback
                     .map(
                       (f) => `<div style="border-left:3px solid ${escapeHtml(brandColor)};padding:6px 10px;margin-bottom:6px;background:#f8fafc">
                         <strong>${escapeHtml(f.action === 'aprovar' ? 'Proposta aprovada' : 'Solicitação de ajuste')}</strong>
                         por ${escapeHtml(f.client_name ?? 'Cliente')} em <span class="mono">${formatDateTime(f.created_at)}</span>
                         ${f.comment ? `<div>${escapeHtml(f.comment)}</div>` : ''}
                       </div>`,
                     )
                     .join('')}`
                : ''
            }

            ${data.pix ? pixPanel(data.pix) : ''}
            <div class="no-print public-response">
              ${
                locked
                  ? `<div class="alert-banner warning">${p.status === 'convertida' ? 'Esta proposta já virou uma reserva.' : 'Fale com a agência para saber o que fazer a seguir.'}</div>`
                  : `<h3>Responder à proposta</h3>
                     ${agencyMetaHtml(ag)}
                     <form id="pub-prop-form" class="form-grid">
                       <div class="field"><label for="proposal-name">Seu nome</label><input class="input" id="proposal-name" name="client_name" autocomplete="name" value="${escapeHtml(p.customer_name)}" /></div>
                       <div class="field" style="grid-column:1/-1"><label for="proposal-comment">Comentário</label><textarea class="input" id="proposal-comment" name="comment" rows="2" aria-describedby="proposal-error"></textarea>
                         <p class="field-error" id="proposal-error" role="alert"></p></div>
                       <div class="btn-group" style="grid-column:1/-1">
                         ${p.status === 'aprovada' ? '' : '<button type="button" class="btn btn-primary" id="btn-pub-approve">Aprovar Proposta</button>'}
                         <button type="button" class="btn" id="btn-pub-adjust">Solicitar Ajuste</button>
                       </div>
                     </form>`
              }
            </div>
            ${agencyFooterHtml(ag)}
          </div>
        </div>
      `;

      publicTables(container);
      container.querySelector('#pub-print-prop')?.addEventListener('click', () => window.print());

      const sendReply = async (action: 'aprovar' | 'solicitar_ajuste'): Promise<void> => {
        const form = container.querySelector('#pub-prop-form') as HTMLFormElement | null;
        if (!form) return;
        const fd = new FormData(form);
        const comment = String(fd.get('comment') ?? '').trim();
        const errorText = form.querySelector<HTMLElement>('#proposal-error')!;
        if (action === 'solicitar_ajuste' && !comment) {
          errorText.textContent = 'Conte o que gostaria de ajustar na proposta.';
          form.querySelector<HTMLTextAreaElement>('#proposal-comment')?.focus();
          return;
        }
        errorText.textContent = '';
        try {
          await apiRequest('POST', `/api/public/proposals/${encodeURIComponent(token)}/respond`, {
            action,
            client_name: String(fd.get('client_name') ?? '').trim() || undefined,
            comment: comment || undefined,
          });
          showToast(
            action === 'aprovar' ? 'Proposta aprovada! Nossa equipe já foi notificada.' : 'Solicitação de ajuste enviada!',
            'success',
          );
          await draw();
        } catch (err) {
          errorText.textContent = err instanceof Error ? err.message : 'Não foi possível enviar a resposta.';
        }
      };

      container.querySelector('#btn-pub-approve')?.addEventListener('click', () => void sendReply('aprovar'));
      container.querySelector('#btn-pub-adjust')?.addEventListener('click', () => void sendReply('solicitar_ajuste'));
    } catch (err) {
      container.innerHTML = `
        <div class="public-wrap">
          <div class="card">
            <h2 class="card-title">Proposta Indisponível</h2>
            <div class="alert-banner danger" style="margin-top:12px">${escapeHtml(err instanceof Error ? err.message : 'Link inválido ou expirado')}</div>
          </div>
        </div>
      `;
    }
  };

  await draw();
}

export async function renderPublicVoucherPage(
  container: HTMLElement,
  token: string,
): Promise<void> {
  try {
    const v = await apiRequest<PublicVoucherResponse>(
      'GET',
      `/api/public/vouchers/${encodeURIComponent(token)}`,
    );
    const ag = v.agency;
    const brandColor = /^#[0-9a-fA-F]{6}$/.test(ag.brand_color ?? '') ? ag.brand_color : '#0f4c81';

    container.innerHTML = `
      <div class="public-wrap">
        <div class="toolbar no-print">
          <div><strong>${escapeHtml(ag.trade_name)}</strong> · Minha viagem</div>
          <div class="btn-group">
            <a class="btn" href="/api/public/vouchers/${encodeURIComponent(token)}/calendar.ics" download="${escapeHtml(v.booking.code.toLowerCase())}.ics">Adicionar ao Calendário (.ics)</a>
            <button type="button" class="btn btn-primary" id="pub-print-vch">Imprimir / Salvar PDF</button>
          </div>
        </div>

        <div class="voucher-sheet">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid ${escapeHtml(brandColor)};padding-bottom:12px;margin-bottom:16px;flex-wrap:wrap;gap:12px">
            <div>
              <h1 style="margin:0;color:${escapeHtml(brandColor)};font-size:22px">${escapeHtml(ag.trade_name)}</h1>
              ${ag.support_channel ? `<div class="muted">Contato: ${escapeHtml(ag.support_channel)}</div>` : ''}
              ${agencyMetaHtml(ag)}
            </div>
            <div style="text-align:right">
              <div class="mono"><strong>${escapeHtml(v.voucher_number)}</strong></div>
              <div class="muted">Emitido em ${formatDateTime(v.generated_at)}</div>
            </div>
          </div>

          <div class="grid-2" style="margin-bottom:16px">
            <div>
              <h4 style="margin:0 0 6px">Dados da Viagem</h4>
              <div><strong>${escapeHtml(v.booking.title)}</strong></div>
              <div>Destino: ${escapeHtml(v.booking.destination)} (${escapeHtml(v.booking.country)})</div>
              <div>Período: <span class="mono">${formatDate(v.booking.departure_date)} → ${formatDate(v.booking.return_date)}</span></div>
            </div>
            <div>
              <h4 style="margin:0 0 6px">Titular da Reserva</h4>
              <div><strong>${escapeHtml(v.customer.name)}</strong></div>
              <div>Status: ${statusBadge(v.booking.status)}</div>
            </div>
          </div>

          <h4 style="margin:12px 0 6px">Passageiros & Acomodação</h4>
          <div class="table-wrap" style="margin-bottom:16px">
            <table class="data-table">
              <thead><tr><th>Quarto</th><th>Tipo</th><th>Passageiros & Observações</th></tr></thead>
              <tbody>
                ${
                  v.rooming.rooms.length === 0 && v.rooming.unassigned_travelers.length === 0
                    ? '<tr><td colspan="3" class="empty-state">Sem passageiros cadastrados.</td></tr>'
                    : [
                        ...v.rooming.rooms.map(
                          (rm) => `<tr>
                            <td class="mono"><strong>${escapeHtml(rm.room_label)}</strong></td>
                            <td>${escapeHtml(rm.room_type ?? '-')}</td>
                            <td>${rm.travelers.map((t) => `${escapeHtml(t.full_name)} (${escapeHtml(t.category)})`).join(', ')}</td>
                          </tr>`,
                        ),
                        ...(v.rooming.unassigned_travelers.length > 0
                          ? [
                              `<tr><td class="muted">Sem quarto</td><td>-</td><td>${v.rooming.unassigned_travelers.map((t) => `${escapeHtml(t.full_name)} (${escapeHtml(t.category)})`).join(', ')}</td></tr>`,
                            ]
                          : []),
                      ].join('')
                }
              </tbody>
            </table>
          </div>

          ${packageTerms(v.inclusions, v.exclusions)}
          <h3>Serviços confirmados</h3>
          <div class="table-wrap" style="margin-bottom:16px">
            <table class="data-table">
              <thead><tr><th>Serviço</th><th>Fornecedor</th><th>Descrição</th><th>Código da passagem</th><th>Bilhete</th></tr></thead>
              <tbody>
                ${v.services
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
            v.itinerary.length > 0
              ? `<h3>Passo a passo da viagem</h3>
                 ${v.itinerary
                   .map(
                     (d) => `<div style="margin-bottom:6px"><strong>Dia ${escapeHtml(d.day_number)} (${formatDate(d.day_date)}): ${escapeHtml(d.title)}</strong> — ${escapeHtml(d.description)}</div>`,
                   )
                   .join('')}`
              : ''
          }
          ${
            (v.insurances?.length ?? 0) > 0
              ? `<h4 style="margin:12px 0 6px">Seguro Viagem Ativo</h4>
                 ${(v.insurances ?? [])
                   .map(
                     (ins) => `<div style="margin-bottom:4px"><strong>${escapeHtml(ins.insurer_name)} (${escapeHtml(ins.plan_name)})</strong> — Apólice <span class="mono">${escapeHtml(ins.policy_number)}</span> (${formatDate(ins.coverage_start)} → ${formatDate(ins.coverage_end)})${ins.emergency_phone ? ` · Emergência: ${escapeHtml(ins.emergency_phone)}` : ''}</div>`,
                   )
                   .join('')}`
              : ''
          }
          ${
            (v.notes?.length ?? 0) > 0
              ? `<h4 style="margin:12px 0 6px">Avisos & Orientações da Agência</h4>
                 ${(v.notes ?? [])
                   .map(
                     (n) => `<div style="margin-bottom:4px">${escapeHtml(n.content)} <span class="muted">(${formatDateTime(n.created_at)})</span></div>`,
                   )
                   .join('')}`
              : ''
          }
          ${v.pix ? pixPanel(v.pix) : ''}
          ${agencyFooterHtml(ag)}
        </div>
      </div>
    `;

    publicTables(container);
    container.querySelector('#pub-print-vch')?.addEventListener('click', () => window.print());
  } catch (err) {
    container.innerHTML = `
      <div class="public-wrap">
        <div class="card">
          <h2 class="card-title">Voucher Indisponível</h2>
          <div class="alert-banner danger" style="margin-top:12px">${escapeHtml(err instanceof Error ? err.message : 'Link inválido ou expirado')}</div>
        </div>
      </div>
    `;
  }
}

export async function renderPublicTrackPage(container: HTMLElement): Promise<void> {
  let result: TrackBookingResponse | null = null;
  let errorMsg = '';
  const initialAgency = await apiRequest<AgencySettingsDto>('GET', '/api/public/agency').catch(() => null);
  if (!window.location.hash.startsWith('#/public/track')) return;

  const draw = (): void => {
    const ag = result?.agency ?? initialAgency;
    const brandColor =
      ag && /^#[0-9a-fA-F]{6}$/.test(ag.brand_color ?? '') ? ag.brand_color : '#0f4c81';

    container.innerHTML = `
      <div class="public-wrap">
        <div class="toolbar no-print">
          <div><strong>${escapeHtml(ag?.trade_name ?? 'Minha Agência')}</strong> · Rastreio de Reserva</div>
          <a class="btn" href="#/login">Acesso da Equipe</a>
        </div>

        <div class="card no-print">
          <div class="card-header"><h2 class="card-title">Acompanhar Minha Reserva</h2></div>
          <form id="form-pub-track" class="form-grid">
            <div class="field">
              <label for="track-code">Código da reserva</label>
              <input class="input" id="track-code" name="booking_code" autocapitalize="characters" value="${escapeHtml(result?.booking.code ?? '')}" required />
            </div>
            <div class="field">
              <label for="track-verify">E-mail cadastrado ou últimos 4 dígitos do CPF/CNPJ</label>
              <input class="input" id="track-verify" name="verification" aria-describedby="track-error" required />
            </div>
            <div class="field" style="grid-column:1/-1">
              <button class="btn btn-primary" type="submit">Consultar Viagem</button>
            </div>
          </form>
          <p id="track-error" class="field-error" role="alert">${escapeHtml(errorMsg)}</p>
          ${ag ? agencyMetaHtml(ag) : ''}
        </div>

        ${
          result
            ? `<div class="voucher-sheet">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid ${escapeHtml(brandColor)};padding-bottom:12px;margin-bottom:16px;flex-wrap:wrap;gap:12px">
                  <div>
                    <h2 style="margin:0;color:${escapeHtml(brandColor)}">${escapeHtml(result.booking.title)}</h2>
                    <div class="muted">${escapeHtml(result.agency.trade_name)} · ${escapeHtml(result.booking.destination)} (${escapeHtml(result.booking.country)})</div>
                  </div>
                  <div style="text-align:right">
                    <div class="mono" style="font-weight:700">${escapeHtml(result.booking.code)}</div>
                    <div style="margin-top:4px">${statusBadge(result.booking.status)}</div>
                  </div>
                </div>

                <div class="grid-2" style="margin-bottom:14px">
                  <div><strong>Viajante Titular:</strong> ${escapeHtml(result.customer.name)}</div>
                  <div><strong>Período:</strong> <span class="mono">${formatDate(result.booking.departure_date)} → ${formatDate(result.booking.return_date)}</span></div>
                </div>

                <h4 style="margin:12px 0 6px">Checklist de embarque</h4>
                <p>${result.checklist.ready ? 'Sem pendências de embarque' : `Pendências: ${escapeHtml(result.checklist.pending_count)}`} · Avisos: ${escapeHtml(result.checklist.warning_count)}</p>

                ${
                  result.voucher_share_token
                    ? `<div class="btn-group no-print" style="margin-bottom:16px">
                        <a class="btn btn-primary" href="#/public/voucher/${encodeURIComponent(result.voucher_share_token)}">Abrir Voucher Completo</a>
                        <a class="btn" href="/api/public/vouchers/${encodeURIComponent(result.voucher_share_token)}/calendar.ics" download="${escapeHtml(result.booking.code.toLowerCase())}.ics">Baixar Calendário (.ics)</a>
                      </div>`
                    : ''
                }

                <h3>Serviços da reserva</h3>
                <div class="table-wrap" style="margin-bottom:14px">
                  <table class="data-table">
                    <thead><tr><th>Tipo</th><th>Fornecedor</th><th>Descrição</th><th>Código da passagem</th><th>Bilhete</th><th>Situação</th></tr></thead>
                    <tbody>
                      ${result.services
                        .map(
                          (s) => `<tr>
                            <td>${escapeHtml(s.service_type)}</td>
                            <td>${escapeHtml(s.supplier_name)}</td>
                            <td>${escapeHtml(s.description)}</td>
                            <td class="mono"><strong>${escapeHtml(s.pnr_code ?? '-')}</strong></td>
                            <td class="mono">${escapeHtml(s.ticket_number ?? '-')}</td>
                            <td>${statusBadge(s.status)}</td>
                          </tr>`,
                        )
                        .join('')}
                    </tbody>
                  </table>
                </div>

                ${
                  result.insurances.length > 0
                    ? `<h4 style="margin:12px 0 6px">Seguro Viagem</h4>
                       ${result.insurances
                         .map(
                           (ins) => `<div style="margin-bottom:4px"><strong>${escapeHtml(ins.insurer_name)} — ${escapeHtml(ins.plan_name)}</strong> | Apólice <span class="mono">${escapeHtml(ins.policy_number)}</span> (${formatDate(ins.coverage_start)} → ${formatDate(ins.coverage_end)})</div>`,
                         )
                         .join('')}`
                    : ''
                }

                ${
                  result.itinerary.length > 0
                    ? `<h4 style="margin:12px 0 6px">Roteiro</h4>
                       ${result.itinerary
                         .map(
                           (d) => `<div style="margin-bottom:4px"><strong>Dia ${escapeHtml(d.day_number)}${d.day_date ? ` (${formatDate(d.day_date)})` : ''}: ${escapeHtml(d.title)}</strong> — ${escapeHtml(d.description)}</div>`,
                         )
                         .join('')}`
                    : ''
                }

              </div>`
            : ''
        }
        ${ag ? agencyFooterHtml(ag) : ''}
      </div>
    `;

    publicTables(container);
    container.querySelector('#form-pub-track')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      errorMsg = '';
      const fd = new FormData(ev.currentTarget as HTMLFormElement);
      try {
        result = await apiRequest<TrackBookingResponse>('POST', '/api/public/track-booking', {
          booking_code: String(fd.get('booking_code')),
          verification: String(fd.get('verification')),
        });
      } catch (err) {
        result = null;
        errorMsg = err instanceof Error ? err.message : 'Reserva não encontrada';
      }
      draw();
    });
  };

  draw();
}
