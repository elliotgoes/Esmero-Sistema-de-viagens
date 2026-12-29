import { ApiClientError, apiRequest } from '../api.js';
import { getCurrentUser, hasAnyRole } from '../state.js';
import { buildWhatsAppUrl, closeOverlay, confirmDialog, convertCents, escapeHtml, formatDate, formatDateTime, formatMoney, openModal, openShareLinkModal, parseMoneyToCents, pctOfCents, proposalTotalsHtml, showToast, statusBadge, } from '../ui.js';
function collectVersionChain(quotes, startId) {
    const byId = new Map();
    const adj = new Map();
    const link = (a, b) => {
        if (!adj.has(a))
            adj.set(a, new Set());
        if (!adj.has(b))
            adj.set(b, new Set());
        adj.get(a)?.add(b);
        adj.get(b)?.add(a);
    };
    for (const row of quotes) {
        byId.set(row.id, row);
        if (row.parent_quote_id !== null) {
            link(row.id, row.parent_quote_id);
        }
    }
    const visited = new Set([startId]);
    const queue = [startId];
    while (queue.length > 0) {
        const cur = queue.shift();
        for (const nxt of adj.get(cur) ?? []) {
            if (!visited.has(nxt)) {
                visited.add(nxt);
                queue.push(nxt);
            }
        }
    }
    return Array.from(visited)
        .map((id) => byId.get(id))
        .filter((x) => Boolean(x))
        .sort((a, b) => (a.version !== b.version ? a.version - b.version : a.id - b.id));
}
export async function renderQuotesListPage(container, router) {
    let statusFilter = '';
    let viewMode = 'list';
    const canCreate = hasAnyRole(['admin', 'gerente', 'consultor']);
    const KANBAN_COLS = [
        'rascunho',
        'aguardando_aprovacao',
        'enviada',
        'aprovada',
        'convertida',
        'expirada',
        'rejeitada',
    ];
    const draw = async () => {
        const qs = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : '';
        const [quotes, custRes, pkgList, policies] = await Promise.all([
            apiRequest('GET', `/api/quotes${qs}`),
            apiRequest('GET', '/api/customers?limit=100'),
            apiRequest('GET', '/api/packages'),
            apiRequest('GET', '/api/corporate/policies'),
        ]);
        const custMap = new Map(custRes.items.map((c) => [c.id, c.name]));
        const contentBody = viewMode === 'kanban'
            ? `<div class="kanban-board">
            ${KANBAN_COLS.map((colStatus) => {
                const colItems = quotes.filter((q) => q.status === colStatus);
                const colSum = colItems.reduce((acc, q) => acc + q.total_sell_cents, 0);
                return `
                <div class="kanban-col">
                  <div class="kanban-col-head">
                    <span>${statusBadge(colStatus)} (${colItems.length})</span>
                    <span class="mono muted">${formatMoney(colSum)}</span>
                  </div>
                  ${colItems.length === 0
                    ? '<div class="muted" style="font-size:12px;padding:6px 0">Sem cotações</div>'
                    : colItems
                        .map((q) => `
                        <button type="button" class="kanban-card" data-open-qt="${q.id}">
                          <div style="display:flex;justify-content:space-between;width:100%;font-size:12px">
                            <strong class="mono">${escapeHtml(q.code)}</strong>
                            <span class="badge badge-neutral">v${q.version}</span>
                          </div>
                          <div style="font-weight:600;font-size:13px">${escapeHtml(q.title)}</div>
                          <div class="muted" style="font-size:12px">${escapeHtml(custMap.get(q.customer_id) ?? '')} · ${escapeHtml(q.destination)}</div>
                          <div style="display:flex;justify-content:space-between;width:100%;margin-top:4px;font-size:12px">
                            <span class="mono text-success"><strong>${formatMoney(q.total_sell_cents)}</strong></span>
                            <span class="mono muted">Val. ${formatDate(q.valid_until)}</span>
                          </div>
                        </button>`)
                        .join('')}
                </div>
              `;
            }).join('')}
          </div>`
            : `<div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Código</th>
                  <th>Cliente</th>
                  <th>Título / Destino</th>
                  <th>Período</th>
                  <th>Validade</th>
                  <th class="text-right">Total Venda</th>
                  <th class="text-right">Margem Est.</th>
                  <th>Status</th>
                  <th>Ações</th>
                </tr>
              </thead>
              <tbody>
                ${quotes.length === 0
                ? `<tr><td colspan="9" class="empty-state">${custRes.items.length
                    ? `Nenhuma cotação neste filtro. ${canCreate ? '<button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-new-quote">Criar cotação</button>' : ''}`
                    : 'Cadastre o primeiro cliente para preparar a cotação. <a class="btn btn-primary btn-sm" href="#/crm">Abrir cadastro de clientes</a>'}</td></tr>`
                : quotes
                    .map((q) => `<tr>
                            <td class="mono"><strong>${escapeHtml(q.code)}</strong> <span class="badge badge-neutral">v${q.version}</span></td>
                            <td>${escapeHtml(custMap.get(q.customer_id) ?? `#${q.customer_id}`)}</td>
                            <td><strong>${escapeHtml(q.title)}</strong><div class="muted">${escapeHtml(q.destination)} (${escapeHtml(q.country)})</div></td>
                            <td class="mono">${formatDate(q.departure_date)} → ${formatDate(q.return_date)}</td>
                            <td class="mono">${formatDate(q.valid_until)}</td>
                            <td class="text-right mono">${formatMoney(q.total_sell_cents)}</td>
                            <td class="text-right mono">${formatMoney(q.estimated_margin_cents)}</td>
                            <td>${statusBadge(q.status)}</td>
                            <td><button type="button" class="btn btn-sm btn-primary" data-open-qt="${q.id}">Abrir Workspace</button></td>
                          </tr>`)
                    .join('')}
              </tbody>
            </table>
          </div>`;
        container.innerHTML = `
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Cotações & Propostas Comerciais (${quotes.length})</h2>
          <div class="btn-group">
            <button type="button" class="btn btn-sm ${viewMode === 'list' ? 'btn-primary' : ''}" data-qt-view="list">Lista</button>
            <button type="button" class="btn btn-sm ${viewMode === 'kanban' ? 'btn-primary' : ''}" data-qt-view="kanban">Kanban</button>
            <button type="button" class="btn" id="btn-expire-sweep">Expirar Vencidas</button>
            ${canCreate ? '<button type="button" class="btn btn-primary" id="btn-new-quote">+ Nova Cotação</button>' : ''}
          </div>
        </div>
        <div class="toolbar">
          <div class="toolbar-filters">
            <select id="qt-status" class="input" style="width:200px">
              <option value="">Todos os status</option>
              ${['rascunho', 'aguardando_aprovacao', 'enviada', 'aprovada', 'convertida', 'expirada', 'rejeitada', 'substituida']
            .map((s) => `<option value="${s}" ${statusFilter === s ? 'selected' : ''}>${s}</option>`)
            .join('')}
            </select>
          </div>
        </div>
        ${contentBody}
      </div>
    `;
        container.querySelectorAll('[data-qt-view]').forEach((btn) => {
            btn.addEventListener('click', () => {
                viewMode = btn.dataset.qtView;
                void draw();
            });
        });
        container.querySelector('#qt-status')?.addEventListener('change', (ev) => {
            statusFilter = ev.target.value;
            void draw();
        });
        container.querySelector('#btn-expire-sweep')?.addEventListener('click', async () => {
            try {
                const res = await apiRequest('POST', '/api/quotes/expire-overdue', {});
                showToast(`${res.count} cotação(ões) expirada(s)`, 'info');
                await draw();
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro na varredura', 'error');
            }
        });
        container.querySelectorAll('[data-open-qt]').forEach((btn) => {
            btn.addEventListener('click', () => {
                router.navigate(`/quotes/${btn.dataset.openQt}`);
            });
        });
        container.querySelector('#btn-new-quote')?.addEventListener('click', () => {
            if (!custRes.items.length) {
                router.navigate('/crm');
                return;
            }
            openModal({
                title: 'Nova Cotação de Viagem',
                bodyHtml: `
          <form id="form-new-quote" class="form-grid">
            <div class="field"><label>Cliente</label>
              <select class="input" name="customer_id" required>
                ${custRes.items.map((c) => `<option value="${c.id}">${escapeHtml(c.name)} (${c.type})</option>`).join('')}
              </select>
            </div>
            <div class="field"><label>Pacote em Grupo (opcional)</label>
              <select class="input" name="package_id">
                <option value="">Roteiro Sob Medida</option>
                ${pkgList.map((p) => `<option value="${p.id}">${escapeHtml(p.title)}</option>`).join('')}
              </select>
            </div>
            <div class="field"><label>Centro de Custo Corp. (opcional)</label>
              <select class="input" name="cost_center_code">
                <option value="">Nenhum (Lazer/Direto)</option>
                ${policies.map((p) => `<option value="${escapeHtml(p.cost_center_code)}">${escapeHtml(p.cost_center_code)} - ${escapeHtml(p.cost_center_name)}</option>`).join('')}
              </select>
            </div>
            <div class="field"><label>Título da Proposta</label><input class="input" name="title" required /></div>
            <div class="field"><label>Destino</label><input class="input" name="destination" required /></div>
            <div class="field"><label>País</label><input class="input" name="country" value="Brasil" /></div>
            <div class="field"><label>Viagem Internacional?</label>
              <select class="input" name="is_international"><option value="0">Não</option><option value="1">Sim</option></select>
            </div>
            <div class="field"><label>Partida</label><input class="input" name="departure_date" type="date" required /></div>
            <div class="field"><label>Retorno</label><input class="input" name="return_date" type="date" required /></div>
            <div class="field"><label>Viajantes</label><input class="input" name="travelers_count" type="number" min="1" value="1" /></div>
            <div class="field"><label>Validade</label><input class="input" name="valid_until" type="date" /></div>
          </form>
        `,
                footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-new-quote">Criar Cotação</button>`,
                onMount(box) {
                    const custSel = box.querySelector('select[name="customer_id"]');
                    const ccSel = box.querySelector('select[name="cost_center_code"]');
                    const syncCostCenters = () => {
                        const cid = Number(custSel.value);
                        const matching = policies.filter((p) => p.customer_id === cid && p.active !== 0);
                        ccSel.innerHTML =
                            '<option value="">Nenhum (Lazer/Direto)</option>' +
                                matching
                                    .map((p) => `<option value="${escapeHtml(p.cost_center_code)}">${escapeHtml(p.cost_center_code)} - ${escapeHtml(p.cost_center_name)}</option>`)
                                    .join('');
                    };
                    syncCostCenters();
                    custSel.addEventListener('change', syncCostCenters);
                    box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
                    box.querySelector('#form-new-quote')?.addEventListener('submit', async (ev) => {
                        ev.preventDefault();
                        const fd = new FormData(ev.currentTarget);
                        try {
                            const created = await apiRequest('POST', '/api/quotes', {
                                customer_id: Number(fd.get('customer_id')),
                                package_id: fd.get('package_id') ? Number(fd.get('package_id')) : undefined,
                                cost_center_code: String(fd.get('cost_center_code')) || undefined,
                                title: String(fd.get('title')),
                                destination: String(fd.get('destination')),
                                country: String(fd.get('country')),
                                is_international: fd.get('is_international') === '1',
                                departure_date: String(fd.get('departure_date')),
                                return_date: String(fd.get('return_date')),
                                travelers_count: Number(fd.get('travelers_count')),
                                valid_until: String(fd.get('valid_until')) || undefined,
                            });
                            closeOverlay();
                            showToast(`Cotação ${created.code} criada`, 'success');
                            router.navigate(`/quotes/${created.id}`);
                        }
                        catch (err) {
                            showToast(err instanceof Error ? err.message : 'Erro ao criar cotação', 'error');
                        }
                    });
                },
            });
        });
    };
    await draw();
}
export async function renderQuoteDetailPage(container, quoteId, router) {
    const user = getCurrentUser();
    const canEditRole = hasAnyRole(['admin', 'gerente', 'consultor']);
    const canApproveDiscount = hasAnyRole(['admin', 'gerente']);
    let printCommercialMode = false;
    const draw = async () => {
        const [q, suppliers, products, allQuotes, fxRates, customersPage] = await Promise.all([
            apiRequest('GET', `/api/quotes/${quoteId}`),
            apiRequest('GET', '/api/suppliers?active_only=true'),
            apiRequest('GET', '/api/catalog/products'),
            apiRequest('GET', '/api/quotes'),
            apiRequest('GET', '/api/fx-rates'),
            apiRequest('GET', '/api/customers?limit=100'),
        ]);
        const quoteCustomer = customersPage.items.find((c) => c.id === q.customer_id);
        const latestFxMap = new Map();
        for (const r of fxRates) {
            const code = r.currency_code.toUpperCase();
            if (!latestFxMap.has(code)) {
                latestFxMap.set(code, r);
            }
        }
        const items = q.items ?? [];
        const itinerary = q.itinerary ?? [];
        const clientFeedback = q.client_feedback ?? [];
        const editable = q.status === 'rascunho' || q.status === 'aguardando_aprovacao';
        const relatedVersions = collectVersionChain(allQuotes, q.id);
        if (printCommercialMode) {
            container.innerHTML = `
        <div class="toolbar no-print">
          <button type="button" class="btn" id="btn-exit-print-comm">← Voltar ao Workspace</button>
          <button type="button" class="btn btn-primary" id="btn-do-print-comm">Imprimir / Salvar PDF</button>
        </div>
        <div class="voucher-sheet">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #0f4c81;padding-bottom:12px;margin-bottom:16px">
            <div>
              <h2 style="margin:0;color:#0f4c81">${escapeHtml(q.title)}</h2>
              <div class="muted">${escapeHtml(q.destination)} (${escapeHtml(q.country)})</div>
            </div>
            <div style="text-align:right">
              <div class="mono" style="font-weight:700">${escapeHtml(q.code)} (v${q.version})</div>
              <div class="muted">Válida até ${formatDate(q.valid_until)}</div>
            </div>
          </div>
          <div class="kpi-grid">
            <div class="kpi-card">
              <div class="kpi-label">Período & Viajantes</div>
              <div class="kpi-value" style="font-size:16px">${formatDate(q.departure_date)} → ${formatDate(q.return_date)}</div>
              <div class="kpi-sub">${q.travelers_count} viajante(s)</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-label">Valor Total da Proposta</div>
              <div class="kpi-value text-success">${formatMoney(q.total_sell_cents)}</div>
              <div class="kpi-sub">${q.discount_cents > 0 ? `Desconto: ${formatMoney(q.discount_cents)}` : 'Valores finais em BRL'}</div>
            </div>
          </div>
          <h4 style="margin:14px 0 6px">Serviços Incluídos</h4>
          <div class="table-wrap" style="margin-bottom:16px">
            <table class="data-table">
              <thead><tr><th>Tipo</th><th>Descrição</th><th class="text-right">Qtd</th><th class="text-right">Valor Final BRL</th></tr></thead>
              <tbody>
                ${items
                .map((it) => `<tr>
                      <td>${escapeHtml(it.service_type)}</td>
                      <td>${escapeHtml(it.description)}</td>
                      <td class="text-right mono">${it.quantity}</td>
                      <td class="text-right mono"><strong>${formatMoney(it.sell_brl_cents + it.discount_cents)}</strong></td>
                    </tr>`)
                .join('')}
              </tbody>
              ${proposalTotalsHtml(q)}
            </table>
          </div>
          ${itinerary.length > 0
                ? `<h4 style="margin:14px 0 6px">Roteiro Dia a Dia</h4>
                 ${itinerary
                    .map((d) => `<div style="margin-bottom:6px"><strong>Dia ${d.day_number}${d.day_date ? ` (${formatDate(d.day_date)})` : ''}: ${escapeHtml(d.title)}</strong> — ${escapeHtml(d.description)}</div>`)
                    .join('')}`
                : ''}
        </div>
      `;
            container.querySelector('#btn-exit-print-comm')?.addEventListener('click', () => {
                printCommercialMode = false;
                void draw();
            });
            container.querySelector('#btn-do-print-comm')?.addEventListener('click', () => window.print());
            return;
        }
        container.innerHTML = `
      <div class="toolbar no-print">
        <button type="button" class="btn" id="btn-back-qt">← Voltar às Cotações</button>
        <div class="btn-group">
          <a class="btn" href="#/teamtalk?quote_id=${quoteId}">Chat TeamTalk</a>
          <button type="button" class="btn" id="btn-print-commercial">Proposta Comercial (Imprimir)</button>
          ${q.status !== 'substituida' && canEditRole ? `<button type="button" class="btn" id="btn-share-qt">${q.active_share_link ? 'Ver Link do Cliente' : 'Gerar Link p/ Cliente'}</button>` : ''}
          ${q.status !== 'substituida' && canEditRole ? '<button type="button" class="btn" id="btn-wa-qt">Enviar WhatsApp</button>' : ''}
          ${canEditRole ? '<button type="button" class="btn" id="btn-dup-qt">Duplicar</button>' : ''}
          ${q.status !== 'convertida' && q.status !== 'substituida' && canEditRole ? '<button type="button" class="btn" id="btn-revise">Gerar Nova Versão (v' + (q.version + 1) + ')</button>' : ''}
          ${editable && canEditRole ? '<button type="button" class="btn" id="btn-apply-promo">Aplicar Promo Code</button>' : ''}
          ${editable && canEditRole ? '<button type="button" class="btn btn-primary" id="btn-submit-qt">Enviar Proposta</button>' : ''}
          ${q.status === 'aguardando_aprovacao' && canApproveDiscount ? '<button type="button" class="btn btn-primary" id="btn-approve-disc">Aprovar Desconto (Gerente)</button>' : ''}
          ${q.status === 'enviada' && canEditRole ? '<button type="button" class="btn btn-primary" id="btn-approve-client">Cliente Aprovou</button>' : ''}
          ${(q.status === 'enviada' || q.status === 'aguardando_aprovacao') && canEditRole ? '<button type="button" class="btn btn-danger" id="btn-reject-qt">Rejeitar</button>' : ''}
          ${q.status === 'aprovada' && canEditRole ? '<button type="button" class="btn btn-primary" id="btn-convert-bk">Converter em Reserva</button>' : ''}
        </div>
      </div>

      ${q.status === 'aguardando_aprovacao' ? `<div class="alert-banner warning">Desconto manual de <strong>${q.manual_discount_pct}%</strong> acima da alçada de quem enviou. Aguardando aprovação de Gerente/Admin.</div>` : ''}
      ${q.rejection_reason ? `<div class="alert-banner danger">Motivo da rejeição: ${escapeHtml(q.rejection_reason)}</div>` : ''}
      ${clientFeedback.length > 0
            ? `<div class="card">
               <div class="card-header"><h3 class="card-title">Feedback Recente do Cliente (Portal Público)</h3></div>
               ${clientFeedback
                .map((fb) => `<div style="border-left:3px solid var(--brand-primary);padding:6px 10px;margin-bottom:6px">
                     <strong>${escapeHtml(fb.action === 'aprovar' ? 'Aprovada pelo cliente' : 'Ajuste solicitado')}</strong>
                     por ${escapeHtml(fb.client_name ?? 'Cliente')} em <span class="mono">${formatDateTime(fb.created_at)}</span>
                     ${fb.comment ? `<div class="muted">${escapeHtml(fb.comment)}</div>` : ''}
                   </div>`)
                .join('')}
             </div>`
            : ''}

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Cotação / Versão</div>
          <div class="kpi-value mono">${escapeHtml(q.code)}</div>
          <div class="kpi-sub">Versão ${q.version} | ${statusBadge(q.status)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Custo Net BRL</div>
          <div class="kpi-value">${formatMoney(q.subtotal_cost_cents)}</div>
          <div class="kpi-sub">${q.travelers_count} viajante(s) | Validade ${formatDate(q.valid_until)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Venda Líquida (${q.discount_pct}% desc.)</div>
          <div class="kpi-value">${formatMoney(q.total_sell_cents)}</div>
          <div class="kpi-sub">Bruto: ${formatMoney(q.subtotal_sell_cents)} | Desc.: ${formatMoney(q.discount_cents)}${q.promo_code ? ` (Promo <strong>${escapeHtml(q.promo_code)}</strong>)` : ''}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Margem Estimada</div>
          <div class="kpi-value ${q.estimated_margin_cents < 0 ? 'text-danger' : 'text-success'}">${formatMoney(q.estimated_margin_cents)}</div>
          <div class="kpi-sub">${escapeHtml(q.destination)} (${escapeHtml(q.country)})</div>
        </div>
      </div>

      ${relatedVersions.length > 1
            ? `<div class="card"><div class="card-header"><h3 class="card-title">Histórico de Versões</h3></div>
             <div class="btn-group">${relatedVersions.map((rv) => `<button type="button" class="btn btn-sm ${rv.id === q.id ? 'btn-primary' : ''}" data-go-qt="${rv.id}">${escapeHtml(rv.code)} (v${rv.version}) - ${escapeHtml(rv.status)}</button>`).join('')}</div></div>`
            : ''}

      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Composição Multi-Item & Precificação (${items.length})</h2>
          ${editable && canEditRole ? '<button type="button" class="btn btn-primary" id="btn-add-item">+ Adicionar Serviço</button>' : ''}
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Serviço</th>
                <th>Descrição</th>
                <th class="text-right">Qtd</th>
                <th class="text-right">Custo Orig.</th>
                <th class="text-right">Câmbio/IOF</th>
                <th class="text-right">Custo BRL</th>
                <th class="text-right">Markup / Fee</th>
                <th class="text-right">Venda BRL</th>
                <th class="text-right">Margem</th>
                ${editable && canEditRole ? '<th>Ação</th>' : ''}
              </tr>
            </thead>
            <tbody>
              ${items.length === 0
            ? `<tr><td colspan="10" class="empty-state">Adicione um serviço para calcular o preço da viagem. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-add-item">Adicionar serviço</button></td></tr>`
            : items
                .map((it) => `<tr>
                          <td>${statusBadge(it.service_type)}</td>
                          <td><strong>${escapeHtml(it.description)}</strong></td>
                          <td class="text-right">${it.quantity}</td>
                          <td class="text-right mono">${formatMoney(it.unit_cost_orig_cents, it.currency_code)}</td>
                          <td class="text-right mono">${it.fx_rate_used} / ${it.iof_pct}%</td>
                          <td class="text-right mono">${formatMoney(it.cost_brl_cents)}</td>
                          <td class="text-right mono">${it.markup_pct}% + ${formatMoney(it.fixed_fee_cents)}</td>
                          <td class="text-right mono"><strong>${formatMoney(it.sell_brl_cents)}</strong></td>
                          <td class="text-right mono ${it.margin_brl_cents < 0 ? 'text-danger' : 'text-success'}">${formatMoney(it.margin_brl_cents)}</td>
                          ${editable && canEditRole ? `<td><button type="button" class="btn btn-sm btn-danger" data-del-item="${it.id}">Remover</button></td>` : ''}
                        </tr>`)
                .join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Roteiro Dia a Dia (${itinerary.length} dias)</h2>
          ${hasAnyRole(['admin', 'gerente', 'consultor', 'operacional']) ? '<button type="button" class="btn btn-primary" id="btn-edit-itinerary">Editar Roteiro</button>' : ''}
        </div>
        ${itinerary.length === 0
            ? '<div class="empty-state">Organize os dias da viagem para apresentar ao cliente. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-edit-itinerary">Preparar roteiro</button></div>'
            : `<div class="table-wrap"><table class="data-table">
                <thead><tr><th>Dia</th><th>Data</th><th>Título</th><th>Descrição</th><th>Local</th></tr></thead>
                <tbody>
                  ${itinerary
                .map((d) => `<tr>
                        <td class="mono"><strong>Dia ${d.day_number}</strong></td>
                        <td class="mono">${formatDate(d.day_date)}</td>
                        <td><strong>${escapeHtml(d.title)}</strong></td>
                        <td>${escapeHtml(d.description)}</td>
                        <td>${escapeHtml(d.location ?? '-')}</td>
                      </tr>`)
                .join('')}
                </tbody>
              </table></div>`}
      </div>
    `;
        container.querySelector('#btn-back-qt')?.addEventListener('click', () => router.navigate('/quotes'));
        container.querySelector('#btn-print-commercial')?.addEventListener('click', () => {
            printCommercialMode = true;
            void draw();
        });
        container.querySelector('#btn-share-qt')?.addEventListener('click', async () => {
            try {
                const link = await apiRequest('POST', `/api/quotes/${quoteId}/share-link`, {});
                openShareLinkModal(`Portal Público — ${q.code}`, link, () => draw(), async (token) => {
                    await apiRequest('DELETE', `/api/share-links/${encodeURIComponent(token)}`);
                });
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao gerar link', 'error');
            }
        });
        container.querySelector('#btn-wa-qt')?.addEventListener('click', async () => {
            try {
                const link = await apiRequest('POST', `/api/quotes/${quoteId}/share-link`, {});
                const cleanHash = link.public_hash.startsWith('#') ? link.public_hash : `#${link.public_hash}`;
                const url = `${window.location.origin}/${cleanHash}`;
                const msg = `Olá${quoteCustomer ? ` ${quoteCustomer.name}` : ''}! Segue sua proposta ${q.code} (${q.title} — ${q.destination}), total ${formatMoney(q.total_sell_cents)}, válida até ${formatDate(q.valid_until)}. Acesse e responda online: ${url}`;
                window.open(buildWhatsAppUrl(quoteCustomer?.phone, msg), '_blank', 'noopener');
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao preparar WhatsApp', 'error');
            }
        });
        container.querySelector('#btn-dup-qt')?.addEventListener('click', () => {
            openModal({
                title: `Duplicar Cotação — ${q.code}`,
                bodyHtml: `
          <form id="form-dup-qt" class="form-grid">
            <div class="field" style="grid-column:1/-1"><label>Cliente Destino</label>
              <select class="input" name="customer_id">
                ${customersPage.items.map((c) => `<option value="${c.id}" ${c.id === q.customer_id ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
              </select>
            </div>
            <div class="field" style="grid-column:1/-1"><label>Novo Título</label><input class="input" name="title" value="${escapeHtml(q.title)} (Cópia)" required /></div>
            <div class="field"><label>Partida</label><input class="input" name="departure_date" type="date" value="${escapeHtml(q.departure_date)}" required /></div>
            <div class="field"><label>Retorno</label><input class="input" name="return_date" type="date" value="${escapeHtml(q.return_date)}" required /></div>
          </form>
        `,
                footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-dup-qt">Duplicar Proposta</button>`,
                onMount(box) {
                    box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
                    box.querySelector('#form-dup-qt')?.addEventListener('submit', async (ev) => {
                        ev.preventDefault();
                        const fd = new FormData(ev.currentTarget);
                        try {
                            const dup = await apiRequest('POST', `/api/quotes/${quoteId}/duplicate`, {
                                customer_id: Number(fd.get('customer_id')),
                                title: String(fd.get('title')),
                                departure_date: String(fd.get('departure_date')),
                                return_date: String(fd.get('return_date')),
                            });
                            closeOverlay();
                            showToast(`Cotação ${dup.code} duplicada`, 'success');
                            router.navigate(`/quotes/${dup.id}`);
                        }
                        catch (err) {
                            showToast(err instanceof Error ? err.message : 'Erro ao duplicar cotação', 'error');
                        }
                    });
                },
            });
        });
        container.querySelector('#btn-apply-promo')?.addEventListener('click', async () => {
            try {
                const promos = await apiRequest('GET', '/api/promo-codes?active_only=true');
                openModal({
                    title: `Aplicar Promo Code — ${q.code}`,
                    bodyHtml: `
            <form id="form-apply-promo" class="form-grid">
              <div class="field" style="grid-column:1/-1">
                <label>Código Promocional</label>
                <input class="input" name="code" list="promo-datalist" placeholder="Ex: VERAO10" required />
                <datalist id="promo-datalist">
                  ${promos.map((p) => `<option value="${escapeHtml(p.code)}">${p.discount_type === 'percent' ? `${p.discount_value}%` : formatMoney(p.discount_value)} (mín ${formatMoney(p.min_total_cents)})</option>`).join('')}
                </datalist>
              </div>
            </form>
          `,
                    footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-apply-promo">Aplicar Cupom</button>`,
                    onMount(box) {
                        box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
                        box.querySelector('#form-apply-promo')?.addEventListener('submit', async (ev) => {
                            ev.preventDefault();
                            const fd = new FormData(ev.currentTarget);
                            try {
                                await apiRequest('POST', `/api/quotes/${quoteId}/apply-promo`, {
                                    code: String(fd.get('code')),
                                });
                                closeOverlay();
                                showToast('Promo code aplicado com sucesso', 'success');
                                await draw();
                            }
                            catch (err) {
                                showToast(err instanceof Error ? err.message : 'Erro ao aplicar promo code', 'error');
                            }
                        });
                    },
                });
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao carregar promo codes', 'error');
            }
        });
        container.querySelectorAll('[data-go-qt]').forEach((btn) => {
            btn.addEventListener('click', () => router.navigate(`/quotes/${btn.dataset.goQt}`));
        });
        container.querySelector('#btn-add-item')?.addEventListener('click', () => {
            const currencyList = Array.from(new Set(['BRL', 'USD', 'EUR', 'GBP', ...latestFxMap.keys()])).sort((a, b) => a.localeCompare(b));
            const supCurrencyMap = new Map(suppliers.map((s) => [s.id, s.default_currency.toUpperCase()]));
            const defaultCurrency = suppliers[0]?.default_currency.toUpperCase() ?? 'BRL';
            const needsSupplier = suppliers.length === 0;
            openModal({
                title: 'Adicionar Serviço à Cotação',
                bodyHtml: `
          ${needsSupplier ? '<div id="quote-supplier-missing" class="alert-banner warning">Cadastre um fornecedor abaixo para adicionar serviços à cotação.</div>' : ''}
          <details id="quote-quick-supplier" ${needsSupplier ? 'open' : ''} style="margin-bottom:12px;padding:10px;border:1px solid var(--border-color);border-radius:var(--radius-sm)">
            <summary style="cursor:pointer;font-weight:600">+ Cadastrar fornecedor rápido</summary>
            <form id="quote-supplier-form" class="form-grid" style="margin-top:10px">
              <div class="field"><label for="qs-name">Nome do fornecedor</label><input id="qs-name" class="input" name="name" required /></div>
              <div class="field"><label for="qs-cat">Categoria</label>
                <select id="qs-cat" class="input" name="category">
                  ${['aereo', 'hospedagem', 'transporte', 'passeio', 'seguro', 'cruzeiro', 'visto', 'pacote'].map((t) => `<option value="${t}">${t}</option>`).join('')}
                </select>
              </div>
              <div id="quote-supplier-error" role="alert" class="alert-banner danger" style="grid-column:1/-1" hidden></div>
              <div class="field" style="grid-column:1/-1"><button type="submit" class="btn btn-sm btn-primary">Salvar e selecionar fornecedor</button></div>
            </form>
          </details>
          <form id="form-qt-item" class="form-grid">
            <div class="field" style="grid-column:1/-1"><label>Preencher do Catálogo (opcional)</label>
              <select class="input" id="sel-catalog-prod">
                <option value="">Item manual personalizado</option>
                ${products.map((p) => `<option value="${p.id}">${escapeHtml(p.title)} (${p.service_type} - ${formatMoney(p.default_cost_cents, p.base_currency)})</option>`).join('')}
              </select>
            </div>
            <div class="field"><label>Fornecedor</label>
              <select class="input" name="supplier_id" required>
                ${needsSupplier ? '<option value="">Cadastre um fornecedor acima</option>' : ''}
                ${suppliers.map((s) => `<option value="${s.id}">${escapeHtml(s.name)} (${escapeHtml(s.default_currency)})</option>`).join('')}
              </select>
            </div>
            <div class="field"><label>Tipo de Serviço</label>
              <select class="input" name="service_type">
                ${['aereo', 'hospedagem', 'transporte', 'passeio', 'seguro', 'cruzeiro', 'visto', 'pacote'].map((t) => `<option value="${t}">${t}</option>`).join('')}
              </select>
            </div>
            <div class="field" style="grid-column:1/-1"><label>Descrição</label><input class="input" name="description" required /></div>
            <div class="field"><label>Quantidade</label><input class="input" name="quantity" type="number" min="1" value="1" required /></div>
            <div class="field"><label>Moeda Custo</label>
              <select class="input" name="currency_code">
                ${currencyList.map((c) => `<option value="${escapeHtml(c)}" ${c === defaultCurrency ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}
              </select>
            </div>
            <div class="field"><label>Custo Unitário (moeda orig.)</label><input class="input" name="unit_cost" value="500.00" required /></div>
            <div class="field"><label>Markup (%)</label><input class="input" name="markup_pct" type="number" step="0.5" min="0" value="15" /></div>
            <div class="field"><label>Taxa Fixa / DU (R$)</label><input class="input" name="fixed_fee" value="0.00" /></div>
            <div class="field"><label>Desconto Item (R$)</label><input class="input" name="discount" value="0.00" /></div>
            <div id="qt-item-preview" class="alert-banner success" style="grid-column:1/-1;margin-bottom:0">
              Calculando prévia BRL...
            </div>
          </form>
        `,
                footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-qt-item">Adicionar Item</button>`,
                onMount(box) {
                    box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
                    const form = box.querySelector('#form-qt-item');
                    const previewEl = box.querySelector('#qt-item-preview');
                    const safeCents = (raw) => {
                        try {
                            return raw.trim() ? parseMoneyToCents(raw) : 0;
                        }
                        catch {
                            return 0;
                        }
                    };
                    const updatePreview = () => {
                        const fd = new FormData(form);
                        const qty = Math.max(1, Number(fd.get('quantity') || 1));
                        const curr = String(fd.get('currency_code') || 'BRL').toUpperCase();
                        const unitOrigCents = safeCents(String(fd.get('unit_cost') ?? '0'));
                        const markup = Number(fd.get('markup_pct') || 0);
                        const fixedFee = safeCents(String(fd.get('fixed_fee') ?? '0'));
                        const discount = safeCents(String(fd.get('discount') ?? '0'));
                        const totalOrig = unitOrigCents * qty;
                        if (curr === 'BRL') {
                            const costBrl = totalOrig;
                            const sellBrl = Math.max(0, costBrl + pctOfCents(costBrl, markup) + fixedFee - discount);
                            const margin = sellBrl - costBrl;
                            previewEl.className = 'alert-banner success';
                            previewEl.innerHTML = `Custo BRL: <strong>${formatMoney(costBrl)}</strong> | Venda: <strong>${formatMoney(sellBrl)}</strong> | Margem est.: <strong>${formatMoney(margin)}</strong>`;
                            return;
                        }
                        const fx = latestFxMap.get(curr);
                        if (!fx) {
                            previewEl.className = 'alert-banner warning';
                            previewEl.textContent = `Sem taxa cambial publicada para ${curr}. Cadastre em Catálogo > Câmbio antes de salvar.`;
                            return;
                        }
                        const effRate = Number((fx.rate_to_brl * (1 + fx.spread_pct / 100)).toFixed(6));
                        const baseBrl = convertCents(totalOrig, effRate);
                        const iofBrl = pctOfCents(baseBrl, fx.iof_pct);
                        const costBrl = baseBrl + iofBrl;
                        const sellBrl = Math.max(0, costBrl + pctOfCents(costBrl, markup) + fixedFee - discount);
                        const margin = sellBrl - costBrl;
                        previewEl.className = 'alert-banner success';
                        previewEl.innerHTML = `FX ${escapeHtml(curr)} ${escapeHtml(effRate)} + IOF ${escapeHtml(fx.iof_pct)}% (${formatMoney(iofBrl)}) → Custo BRL: <strong>${formatMoney(costBrl)}</strong> | Venda: <strong>${formatMoney(sellBrl)}</strong> | Margem est.: <strong>${formatMoney(margin)}</strong>`;
                    };
                    const supSelect = form.elements.namedItem('supplier_id');
                    const currSelect = form.elements.namedItem('currency_code');
                    const quickForm = box.querySelector('#quote-supplier-form');
                    const supplierError = box.querySelector('#quote-supplier-error');
                    quickForm?.addEventListener('submit', async (event) => {
                        event.preventDefault();
                        const saveSupplier = quickForm.querySelector('button');
                        if (!saveSupplier || saveSupplier.disabled)
                            return;
                        const fields = new FormData(quickForm);
                        const name = String(fields.get('name') ?? '').trim();
                        const category = String(fields.get('category') ?? '');
                        saveSupplier.disabled = true;
                        if (supplierError)
                            supplierError.hidden = true;
                        try {
                            const supplier = await apiRequest('POST', `/api/quotes/${quoteId}/suppliers`, { name, category });
                            suppliers.push(supplier);
                            supCurrencyMap.set(supplier.id, supplier.default_currency.toUpperCase());
                            supSelect.querySelector('option[value=""]')?.remove();
                            supSelect.add(new Option(`${supplier.name} (${supplier.default_currency})`, String(supplier.id)));
                            supSelect.value = String(supplier.id);
                            form.elements.namedItem('service_type').value = category;
                            const missingBanner = box.querySelector('#quote-supplier-missing');
                            if (missingBanner)
                                missingBanner.hidden = true;
                            const details = box.querySelector('#quote-quick-supplier');
                            if (details)
                                details.open = false;
                            quickForm.reset();
                            supSelect.dispatchEvent(new Event('change'));
                            showToast('Fornecedor cadastrado e selecionado.', 'success');
                        }
                        catch (error) {
                            if (supplierError) {
                                supplierError.textContent = error instanceof Error ? error.message : 'Não foi possível cadastrar o fornecedor.';
                                supplierError.hidden = false;
                            }
                        }
                        finally {
                            saveSupplier.disabled = false;
                        }
                    });
                    supSelect.addEventListener('change', () => {
                        const defCur = supCurrencyMap.get(Number(supSelect.value));
                        if (defCur && Array.from(currSelect.options).some((o) => o.value === defCur)) {
                            currSelect.value = defCur;
                        }
                        updatePreview();
                    });
                    form.addEventListener('input', updatePreview);
                    form.addEventListener('change', updatePreview);
                    box.querySelector('#sel-catalog-prod')?.addEventListener('change', (ev) => {
                        const pid = Number(ev.target.value);
                        const p = products.find((x) => x.id === pid);
                        if (!p)
                            return;
                        supSelect.value = String(p.supplier_id);
                        form.elements.namedItem('service_type').value = p.service_type;
                        form.elements.namedItem('description').value = p.title;
                        currSelect.value = p.base_currency.toUpperCase();
                        form.elements.namedItem('unit_cost').value = (p.default_cost_cents / 100).toFixed(2);
                        form.elements.namedItem('markup_pct').value = String(p.default_markup_pct);
                        updatePreview();
                    });
                    updatePreview();
                    form.addEventListener('submit', async (ev) => {
                        ev.preventDefault();
                        const fd = new FormData(form);
                        const prodIdRaw = box.querySelector('#sel-catalog-prod').value;
                        try {
                            await apiRequest('POST', `/api/quotes/${quoteId}/items`, {
                                product_id: prodIdRaw ? Number(prodIdRaw) : undefined,
                                supplier_id: Number(fd.get('supplier_id')),
                                service_type: String(fd.get('service_type')),
                                description: String(fd.get('description')),
                                quantity: Number(fd.get('quantity')),
                                currency_code: String(fd.get('currency_code')),
                                unit_cost_orig_cents: parseMoneyToCents(String(fd.get('unit_cost'))),
                                markup_pct: Number(fd.get('markup_pct')),
                                fixed_fee_cents: parseMoneyToCents(String(fd.get('fixed_fee'))),
                                discount_cents: parseMoneyToCents(String(fd.get('discount'))),
                            });
                            closeOverlay();
                            showToast('Item adicionado', 'success');
                            await draw();
                        }
                        catch (err) {
                            showToast(err instanceof Error ? err.message : 'Erro ao adicionar item', 'error');
                        }
                    });
                },
            });
        });
        container.querySelectorAll('[data-del-item]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const itemId = Number(btn.dataset.delItem);
                try {
                    await apiRequest('DELETE', `/api/quotes/${quoteId}/items/${itemId}`);
                    showToast('Item removido', 'info');
                    await draw();
                }
                catch (err) {
                    showToast(err instanceof Error ? err.message : 'Erro ao remover', 'error');
                }
            });
        });
        container.querySelector('#btn-submit-qt')?.addEventListener('click', () => {
            openModal({
                title: 'Enviar Proposta (Avaliação de Desconto)',
                bodyHtml: `
          <form id="form-sub-qt" class="form-grid">
            <div class="field" style="grid-column:1/-1">
              <label>Desconto Extra na Cotação (R$)</label>
              <input class="input" name="extra_discount" value="${(q.manual_discount_cents / 100).toFixed(2)}" />
              <span class="muted" style="font-size:12px">Soma com o desconto dado nos itens. Acima da sua alçada (${user?.max_discount_pct ?? 5}%), vai para aprovação gerencial. Faixa do pacote e cupom não contam.</span>
            </div>
          </form>
        `,
                footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-sub-qt">Enviar Proposta</button>`,
                onMount(box) {
                    box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
                    box.querySelector('#form-sub-qt')?.addEventListener('submit', async (ev) => {
                        ev.preventDefault();
                        const fd = new FormData(ev.currentTarget);
                        try {
                            const res = await apiRequest('POST', `/api/quotes/${quoteId}/submit`, {
                                extra_discount_cents: parseMoneyToCents(String(fd.get('extra_discount'))),
                            });
                            closeOverlay();
                            showToast(`Cotação atualizada para '${res.status}'`, 'success');
                            await draw();
                        }
                        catch (err) {
                            showToast(err instanceof Error ? err.message : 'Erro ao enviar', 'error');
                        }
                    });
                },
            });
        });
        container.querySelector('#btn-approve-disc')?.addEventListener('click', async () => {
            try {
                await apiRequest('POST', `/api/quotes/${quoteId}/approve-discount`, {});
                showToast('Desconto aprovado pela gerência', 'success');
                await draw();
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro', 'error');
            }
        });
        container.querySelector('#btn-approve-client')?.addEventListener('click', async () => {
            try {
                await apiRequest('POST', `/api/quotes/${quoteId}/approve`, {});
                showToast('Cotação aprovada pelo cliente!', 'success');
                await draw();
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro', 'error');
            }
        });
        container.querySelector('#btn-reject-qt')?.addEventListener('click', () => {
            openModal({
                title: 'Rejeitar Cotação',
                bodyHtml: `<form id="form-rej"><div class="field"><label>Motivo</label><input class="input" name="reason" required /></div></form>`,
                footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-danger" type="submit" form="form-rej">Confirmar Rejeição</button>`,
                onMount(box) {
                    box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
                    box.querySelector('#form-rej')?.addEventListener('submit', async (ev) => {
                        ev.preventDefault();
                        const fd = new FormData(ev.currentTarget);
                        try {
                            await apiRequest('POST', `/api/quotes/${quoteId}/reject`, {
                                reason: String(fd.get('reason')),
                            });
                            closeOverlay();
                            showToast('Cotação rejeitada', 'info');
                            await draw();
                        }
                        catch (err) {
                            showToast(err instanceof Error ? err.message : 'Erro', 'error');
                        }
                    });
                },
            });
        });
        container.querySelector('#btn-revise')?.addEventListener('click', async () => {
            try {
                const revised = await apiRequest('POST', `/api/quotes/${quoteId}/revise`, {});
                showToast(`Nova revisão ${revised.code} gerada`, 'success');
                router.navigate(`/quotes/${revised.id}`);
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao revisar', 'error');
            }
        });
        container.querySelector('#btn-convert-bk')?.addEventListener('click', async () => {
            const ok = await confirmDialog('Converter esta cotação aprovada em Reserva operacional?');
            if (!ok)
                return;
            const runConvert = async (override) => apiRequest('POST', `/api/quotes/${quoteId}/convert`, {
                override_corporate_policy: override,
            });
            try {
                const booking = await runConvert(false);
                showToast(`Reserva ${booking.code} criada com sucesso!`, 'success');
                router.navigate(`/bookings/${booking.id}`);
            }
            catch (err) {
                if (err instanceof ApiClientError && err.code === 'POLICY_VIOLATION' && canApproveDiscount) {
                    const overrideOk = await confirmDialog(`Política corporativa violada: ${err.message}\n\nDeseja aplicar override gerencial (Admin/Gerente) e converter mesmo assim?`);
                    if (!overrideOk)
                        return;
                    try {
                        const booking = await runConvert(true);
                        showToast(`Reserva ${booking.code} criada com override corporativo!`, 'success');
                        router.navigate(`/bookings/${booking.id}`);
                        return;
                    }
                    catch (retryErr) {
                        showToast(retryErr instanceof Error ? retryErr.message : 'Erro na conversão', 'error');
                        return;
                    }
                }
                showToast(err instanceof Error ? err.message : 'Erro na conversão', 'error');
            }
        });
        container.querySelector('#btn-edit-itinerary')?.addEventListener('click', () => {
            const currentDays = itinerary.length > 0
                ? itinerary
                : [{ day_number: 1, title: 'Embarque', description: 'Check-in e deslocamento', location: q.destination }];
            openModal({
                title: 'Construtor de Roteiro Dia a Dia',
                bodyHtml: `
          <div id="itin-rows" style="display:flex;flex-direction:column;gap:10px"></div>
          <button type="button" class="btn btn-sm" id="itin-add-row" style="margin-top:10px">+ Adicionar Dia</button>
        `,
                footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="button" id="itin-save">Salvar Roteiro</button>`,
                onMount(box) {
                    const rowsDiv = box.querySelector('#itin-rows');
                    const addRow = (d) => {
                        const div = document.createElement('div');
                        div.className = 'form-grid';
                        div.style.padding = '8px';
                        div.style.border = '1px solid var(--border-color)';
                        div.style.borderRadius = '6px';
                        div.innerHTML = `
              <div class="field"><label>Dia</label><input class="input" data-k="day_number" type="number" min="1" value="${d.day_number}" /></div>
              <div class="field"><label>Título</label><input class="input" data-k="title" value="${escapeHtml(d.title)}" /></div>
              <div class="field"><label>Local</label><input class="input" data-k="location" value="${escapeHtml(d.location ?? '')}" /></div>
              <div class="field" style="grid-column:1/-1"><label>Descrição</label><input class="input" data-k="description" value="${escapeHtml(d.description)}" /></div>
            `;
                        rowsDiv.appendChild(div);
                    };
                    for (const d of currentDays)
                        addRow(d);
                    box.querySelector('#itin-add-row')?.addEventListener('click', () => {
                        addRow({ day_number: rowsDiv.children.length + 1, title: '', description: '', location: q.destination });
                    });
                    box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
                    box.querySelector('#itin-save')?.addEventListener('click', async () => {
                        const days = Array.from(rowsDiv.children).map((rowEl) => ({
                            day_number: Number(rowEl.querySelector('[data-k="day_number"]').value),
                            title: rowEl.querySelector('[data-k="title"]').value,
                            description: rowEl.querySelector('[data-k="description"]').value,
                            location: rowEl.querySelector('[data-k="location"]').value || undefined,
                        }));
                        try {
                            await apiRequest('POST', `/api/quotes/${quoteId}/itinerary`, { days });
                            closeOverlay();
                            showToast('Roteiro salvo', 'success');
                            await draw();
                        }
                        catch (err) {
                            showToast(err instanceof Error ? err.message : 'Erro ao salvar roteiro', 'error');
                        }
                    });
                },
            });
        });
    };
    await draw();
}
