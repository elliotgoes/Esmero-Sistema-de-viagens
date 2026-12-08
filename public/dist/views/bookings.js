import { apiDownload, apiRequest } from '../api.js';
import { hasAnyRole } from '../state.js';
import { buildWhatsAppUrl, closeOverlay, confirmDialog, escapeHtml, formatDate, formatMoney, openModal, openShareLinkModal, parseMoneyToCents, showToast, statusBadge, } from '../ui.js';
import { renderBookingFinance } from './bookings/finance.js';
import { renderBookingCare, renderBookingPostSale } from './bookings/follow_up.js';
import { renderBookingOperations, renderBookingReadiness, renderBookingVoucher } from './bookings/predeparture.js';
const BOOKING_FLOW = ['pendente', 'confirmada', 'emitida', 'em_viagem', 'concluida'];
function nextBookingStatus(current) {
    const idx = BOOKING_FLOW.indexOf(current);
    if (idx === -1 || idx >= BOOKING_FLOW.length - 1)
        return null;
    return BOOKING_FLOW[idx + 1] ?? null;
}
export async function renderBookingsListPage(container, router) {
    let statusFilter = '';
    let destFilter = '';
    const draw = async () => {
        const qs = new URLSearchParams();
        if (statusFilter)
            qs.set('status', statusFilter);
        if (destFilter)
            qs.set('destination', destFilter);
        const [bookings, custRes] = await Promise.all([
            apiRequest('GET', `/api/bookings?${qs.toString()}`),
            apiRequest('GET', '/api/customers?limit=100'),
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
              ${bookings.length === 0
            ? '<tr><td colspan="8" class="empty-state">Nenhuma reserva neste filtro. Veja as cotações para iniciar uma reserva. <a class="btn btn-primary btn-sm" href="#/quotes">Ver cotações</a></td></tr>'
            : bookings
                .map((b) => `<tr>
                          <td class="mono"><strong>${escapeHtml(b.code)}</strong></td>
                          <td>${escapeHtml(custMap.get(b.customer_id) ?? `#${b.customer_id}`)}</td>
                          <td><strong>${escapeHtml(b.title)}</strong><div class="muted">${escapeHtml(b.destination)} (${escapeHtml(b.country)})</div></td>
                          <td class="mono">${formatDate(b.departure_date)} → ${formatDate(b.return_date)}</td>
                          <td class="text-right mono">${formatMoney(b.total_sell_cents)}</td>
                          <td class="text-right mono">${formatMoney(b.total_paid_cents)}</td>
                          <td>${statusBadge(b.status)}</td>
                          <td><button type="button" class="btn btn-sm btn-primary" data-open-bk="${b.id}">Gerenciar</button></td>
                        </tr>`)
                .join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
        container.querySelector('#bk-apply')?.addEventListener('click', () => {
            statusFilter = container.querySelector('#bk-status').value;
            destFilter = container.querySelector('#bk-dest').value.trim();
            void draw();
        });
        container.querySelectorAll('[data-open-bk]').forEach((btn) => {
            btn.addEventListener('click', () => {
                router.navigate(`/bookings/${btn.dataset.openBk}`);
            });
        });
    };
    await draw();
}
export async function renderBookingDetailPage(container, bookingId, router) {
    let activeTab = 'ops';
    let latestDraw = 0;
    const canPnr = hasAnyRole(['admin', 'gerente', 'operacional']);
    const canStatus = hasAnyRole(['admin', 'gerente', 'operacional', 'consultor']);
    const canAssignTraveler = hasAnyRole(['admin', 'gerente', 'consultor', 'operacional']);
    const canFinance = hasAnyRole(['admin', 'gerente', 'financeiro', 'consultor']);
    const canPayOrCancel = hasAnyRole(['admin', 'gerente', 'financeiro']);
    const draw = async () => {
        const drawId = ++latestDraw;
        const tab = activeTab;
        const [b, rooming, readiness, dre, allTravelers] = await Promise.all([
            apiRequest('GET', `/api/bookings/${bookingId}`),
            tab === 'ops'
                ? apiRequest('GET', `/api/bookings/${bookingId}/rooms`)
                : { rooms: [], unassigned_travelers: [] },
            apiRequest('GET', `/api/bookings/${bookingId}/readiness`),
            tab === 'finance' && canPayOrCancel
                ? apiRequest('GET', `/api/bookings/${bookingId}/dre`)
                : {},
            tab === 'ops'
                ? apiRequest('GET', '/api/travelers')
                : [],
        ]);
        if (drawId !== latestDraw)
            return;
        const nextSt = nextBookingStatus(b.status);
        const currentIdx = BOOKING_FLOW.indexOf(b.status);
        const stepperHtml = b.status === 'cancelada'
            ? '<div class="stepper"><span class="step-pill cancelled">CANCELADA</span></div>'
            : `<div class="stepper">
            ${BOOKING_FLOW.map((st, idx) => {
                const cls = idx < currentIdx ? 'done' : idx === currentIdx ? 'current' : '';
                return `<span class="step-pill ${cls}">${st.replace(/_/g, ' ').toUpperCase()}</span>`;
            }).join('')}
          </div>`;
        let tabBodyHtml;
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
        if (drawId !== latestDraw)
            return;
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
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao exportar .ics', 'error');
            }
        });
        container.querySelector('#btn-share-bk')?.addEventListener('click', async () => {
            try {
                const link = await apiRequest('POST', `/api/bookings/${bookingId}/share-link`, {});
                openShareLinkModal(`Voucher Público — ${b.code}`, link, () => draw(), async (token) => {
                    await apiRequest('DELETE', `/api/share-links/${encodeURIComponent(token)}`);
                });
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao gerar link de voucher', 'error');
            }
        });
        container.querySelectorAll('[data-bk-tab]').forEach((btn) => {
            btn.addEventListener('click', () => {
                activeTab = btn.dataset.bkTab;
                const refresh = draw();
                const drawId = latestDraw;
                void refresh.catch((err) => {
                    if (drawId === latestDraw)
                        showToast(err instanceof Error ? err.message : 'Erro ao carregar a aba', 'error');
                });
            });
        });
        container.querySelector('#btn-next-st')?.addEventListener('click', async () => {
            if (!nextSt)
                return;
            try {
                await apiRequest('PATCH', `/api/bookings/${bookingId}/status`, { status: nextSt });
                showToast(`Reserva avançada para '${nextSt}'`, 'success');
                await draw();
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao alterar status', 'error');
            }
        });
        container.querySelector('#btn-print-voucher')?.addEventListener('click', () => window.print());
        container.querySelector('#btn-wa-voucher')?.addEventListener('click', async (ev) => {
            const el = ev.currentTarget;
            try {
                const link = await apiRequest('POST', `/api/bookings/${bookingId}/share-link`, {});
                const cleanHash = link.public_hash.startsWith('#') ? link.public_hash : `#${link.public_hash}`;
                const url = `${window.location.origin}/${cleanHash}`;
                const custName = el.dataset.custName ?? '';
                const msg = `Olá${custName ? ` ${custName}` : ''}! Seu voucher da reserva ${b.code} (${b.title} — ${b.destination}, embarque ${formatDate(b.departure_date)}) já está disponível online: ${url}`;
                window.open(buildWhatsAppUrl(el.dataset.custPhone, msg), '_blank', 'noopener');
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao gerar link de WhatsApp', 'error');
            }
        });
        container.querySelectorAll('[data-edit-pnr]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const itemId = Number(btn.dataset.editPnr);
                const item = b.items.find((x) => x.id === itemId);
                if (!item)
                    return;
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
                            const fd = new FormData(ev.currentTarget);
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
                            }
                            catch (err) {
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
                bodyHtml: customerFirst.length === 0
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
                footerHtml: customerFirst.length === 0
                    ? '<button class="btn" type="button" id="m-c">Fechar</button>'
                    : `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-assign-tr">Alocar</button>`,
                onMount(box) {
                    box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
                    box.querySelector('#form-assign-tr')?.addEventListener('submit', async (ev) => {
                        ev.preventDefault();
                        const fd = new FormData(ev.currentTarget);
                        try {
                            await apiRequest('POST', `/api/bookings/${bookingId}/travelers`, {
                                traveler_id: Number(fd.get('traveler_id')),
                                room_label: String(fd.get('room_label')) || undefined,
                                room_type: String(fd.get('room_type')) || undefined,
                            });
                            closeOverlay();
                            showToast('Passageiro alocado', 'success');
                            await draw();
                        }
                        catch (err) {
                            showToast(err instanceof Error ? err.message : 'Erro ao alocar', 'error');
                        }
                    });
                },
            });
        });
        container.querySelectorAll('[data-edit-room]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const travelerId = Number(btn.dataset.editRoom);
                const tr = b.travelers.find((x) => x.traveler_id === travelerId);
                if (!tr)
                    return;
                openModal({
                    title: `Quarto (Rooming) — ${tr.full_name}`,
                    bodyHtml: `
            <form id="form-edit-room" class="form-grid">
              <div class="field"><label>Rótulo do Quarto</label><input class="input" name="room_label" placeholder="Ex: Quarto 101" value="${escapeHtml(tr.room_label ?? '')}" /></div>
              <div class="field"><label>Tipo de Quarto</label>
                <select class="input" name="room_type">
                  <option value="">Não definido</option>
                  ${['single', 'duplo', 'triplo', 'familia'].map((rt) => `<option value="${rt}" ${tr.room_type === rt ? 'selected' : ''}>${rt}</option>`).join('')}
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
                            const fd = new FormData(ev.currentTarget);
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
                            }
                            catch (err) {
                                showToast(err instanceof Error ? err.message : 'Erro ao atualizar quarto', 'error');
                            }
                        });
                    },
                });
            });
        });
        container.querySelectorAll('[data-rem-tr]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const travelerId = Number(btn.dataset.remTr);
                const ok = await confirmDialog('Remover este passageiro da reserva?');
                if (!ok)
                    return;
                try {
                    await apiRequest('DELETE', `/api/bookings/${bookingId}/travelers/${travelerId}`);
                    showToast('Passageiro removido da reserva', 'info');
                    await draw();
                }
                catch (err) {
                    showToast(err instanceof Error ? err.message : 'Erro ao remover passageiro', 'error');
                }
            });
        });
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
                        const fd = new FormData(ev.currentTarget);
                        try {
                            await apiRequest('POST', `/api/bookings/${bookingId}/incidents`, {
                                category: String(fd.get('category')),
                                severity: String(fd.get('severity')),
                                description: String(fd.get('description')),
                            });
                            closeOverlay();
                            showToast('Ocorrência aberta', 'success');
                            await draw();
                        }
                        catch (err) {
                            showToast(err instanceof Error ? err.message : 'Erro ao registrar', 'error');
                        }
                    });
                },
            });
        });
        container.querySelectorAll('[data-res-inc]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const incId = Number(btn.dataset.resInc);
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
                            const fd = new FormData(ev.currentTarget);
                            try {
                                await apiRequest('PATCH', `/api/incidents/${incId}`, {
                                    status: 'resolvida',
                                    resolution_notes: String(fd.get('resolution_notes')),
                                    compensation_cents: parseMoneyToCents(String(fd.get('compensation'))),
                                });
                                closeOverlay();
                                showToast('Ocorrência resolvida', 'success');
                                await draw();
                            }
                            catch (err) {
                                showToast(err instanceof Error ? err.message : 'Erro ao resolver', 'error');
                            }
                        });
                    },
                });
            });
        });
        container.querySelector('#form-nps')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const fd = new FormData(ev.currentTarget);
            try {
                await apiRequest('POST', `/api/bookings/${bookingId}/nps`, {
                    score: Number(fd.get('score')),
                    comment: String(fd.get('comment')) || undefined,
                });
                showToast('NPS registrado!', 'success');
                await draw();
            }
            catch (err) {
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
                        const fd = new FormData(ev.currentTarget);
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
                        }
                        catch (err) {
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
                        const fd = new FormData(ev.currentTarget);
                        try {
                            await apiRequest('POST', `/api/bookings/${bookingId}/refund-requests`, {
                                amount_cents: parseMoneyToCents(String(fd.get('amount'))),
                                refund_mode: String(fd.get('refund_mode')),
                                reason: String(fd.get('reason')),
                            });
                            closeOverlay();
                            showToast('Solicitação de reembolso enviada ao financeiro', 'success');
                            await draw();
                        }
                        catch (err) {
                            showToast(err instanceof Error ? err.message : 'Erro ao solicitar reembolso', 'error');
                        }
                    });
                },
            });
        });
        container.querySelector('#form-bk-note')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const fd = new FormData(ev.currentTarget);
            try {
                await apiRequest('POST', `/api/bookings/${bookingId}/notes`, {
                    visibility: String(fd.get('visibility')),
                    content: String(fd.get('content')),
                });
                showToast('Nota publicada', 'success');
                await draw();
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao salvar nota', 'error');
            }
        });
    };
    await draw();
}
