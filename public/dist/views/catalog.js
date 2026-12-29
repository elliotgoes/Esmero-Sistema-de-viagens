import { apiRequest } from '../api.js';
import { hasAnyRole } from '../state.js';
import { closeOverlay, confirmDialog, escapeHtml, formatDate, formatDateTime, formatMoney, openModal, parseMoneyToCents, parsePercent, showToast, statusBadge, } from '../ui.js';
const ORDER_STATUS = {
    novo: 'Novo', em_atendimento: 'Em atendimento', lista_espera: 'Lista de espera',
    convertido: 'Convertido', cancelado: 'Cancelado',
};
function storefrontFields(pkg) {
    return `<label><input type="checkbox" name="published" ${pkg?.published === 0 ? '' : 'checked'} /> Publicar na Vitrine</label>
    <label>Máx. parcelas <input name="installments_max" class="input" type="number" min="1" max="24" value="${escapeHtml(pkg?.installments_max ?? 1)}" required /></label>
    <label>Resumo comercial <textarea name="summary" class="input" rows="3" maxlength="1600">${escapeHtml(pkg?.summary ?? '')}</textarea></label>
    <label>Destaques (1 por linha) <textarea name="highlights" class="input" rows="3">${escapeHtml(pkg?.highlights.join('\n') ?? '')}</textarea></label>`;
}
function readStorefrontFields(fields) {
    return {
        published: fields.get('published') === 'on',
        summary: String(fields.get('summary') ?? '').trim(),
        highlights: parseLinesInput(String(fields.get('highlights') ?? '')),
        installments_max: Number(fields.get('installments_max')),
    };
}
async function copyStorefrontLink() {
    const url = new URL('#/public/packages', window.location.href).href;
    try {
        await navigator.clipboard.writeText(url);
        showToast('Link da vitrine copiado.', 'success');
    }
    catch {
        openModal({
            title: 'Link da vitrine',
            bodyHtml: `<label>Copie o endereço <input class="input" readonly id="storefront-url" value="${escapeHtml(url)}" /></label>`,
            onMount: (box) => box.querySelector('#storefront-url')?.select(),
        });
    }
}
async function renderStorefrontOrders(root) {
    let filter = '';
    root.innerHTML = `<section class="card">
    <div class="card-header"><h2 class="card-title">Pedidos da Vitrine <span class="badge badge-info" id="storefront-new-count" hidden></span></h2>
      <button class="btn" type="button" id="orders-copy-link">Copiar link da vitrine</button></div>
    <label class="field">Status <select class="input" id="order-status-filter">
      <option value="">Todos os pedidos</option>
      ${Object.entries(ORDER_STATUS).map(([value, title]) => `<option value="${value}">${title}</option>`).join('')}
    </select></label>
    <p id="storefront-orders-feedback" role="status"></p>
    <div id="storefront-orders-results"></div>
  </section>`;
    const result = root.querySelector('#storefront-orders-results');
    const badge = root.querySelector('#storefront-new-count');
    const feedback = root.querySelector('#storefront-orders-feedback');
    root.querySelector('#orders-copy-link')?.addEventListener('click', () => void copyStorefrontLink());
    const refresh = async () => {
        const requested = filter;
        try {
            const [orders, fresh] = await Promise.all([
                apiRequest('GET', '/api/package-orders' + (filter ? '?status=' + encodeURIComponent(filter) : '')),
                apiRequest('GET', '/api/package-orders?status=novo'),
            ]);
            if (requested !== filter || !root.isConnected)
                return;
            badge.hidden = !fresh.length;
            badge.textContent = `${fresh.length} ${fresh.length === 1 ? 'novo' : 'novos'}`;
            result.innerHTML = orders.length ? `<div class="table-wrap"><table class="data-table">
        <thead><tr><th>Pedido</th><th>Comprador</th><th>Total</th><th>Status</th><th>Ações</th></tr></thead>
        <tbody>${orders.map((order) => {
                const active = order.status !== 'convertido' && order.status !== 'cancelado';
                return `<tr>
            <td><strong>${escapeHtml(order.order_code)}</strong><div>${escapeHtml(order.package_name)}</div></td>
            <td><strong>${escapeHtml(order.buyer_name)}</strong>
              <div>${escapeHtml(order.buyer_email)} · ${escapeHtml(order.buyer_phone)}</div>
              ${order.notes ? `<div class="storefront-order-note">${escapeHtml(order.notes)}</div>` : ''}</td>
            <td class="money">${formatMoney(order.total_cents)}<div>${escapeHtml(order.seats_requested)} viajante(s)</div></td>
            <td><span class="badge ${order.status === 'novo' ? 'badge-info' : 'badge-neutral'}">${escapeHtml(ORDER_STATUS[order.status])}</span></td>
            <td><div class="btn-group">${active ? `
              <button class="btn btn-sm btn-primary" type="button" data-order-convert="${escapeHtml(order.id)}">Converter em reserva</button>
              ${order.status === 'em_atendimento' ? '' : `<button class="btn btn-sm" type="button" data-order-attend="${escapeHtml(order.id)}">Iniciar atendimento</button>`}
              <button class="btn btn-sm" type="button" data-order-cancel="${escapeHtml(order.id)}">Cancelar pedido</button>`
                    : order.booking_id ? `<a class="btn btn-sm" href="#/bookings/${encodeURIComponent(order.booking_id)}">Abrir reserva</a>` : ''}</div></td>
          </tr>`;
            }).join('')}</tbody></table></div>` : '<p class="empty-state">Nenhum pedido neste filtro.</p>';
        }
        catch (error) {
            feedback.textContent = error instanceof Error ? error.message : 'Não foi possível carregar os pedidos.';
        }
    };
    root.querySelector('#order-status-filter')?.addEventListener('change', (event) => {
        filter = event.currentTarget.value;
        feedback.textContent = '';
        void refresh();
    });
    result.addEventListener('click', async (event) => {
        if (!(event.target instanceof Element))
            return;
        const button = event.target.closest('button[data-order-convert], button[data-order-attend], button[data-order-cancel]');
        if (!button || button.disabled)
            return;
        const id = Number(button.dataset.orderConvert ?? button.dataset.orderAttend ?? button.dataset.orderCancel);
        if (button.dataset.orderCancel && !await confirmDialog('Cancelar o pedido e liberar as vagas comprometidas?'))
            return;
        button.disabled = true;
        feedback.textContent = '';
        try {
            if (button.dataset.orderConvert) {
                const booking = await apiRequest('POST', `/api/package-orders/${id}/convert`, {});
                showToast('Reserva criada.', 'success');
                window.location.hash = `#/bookings/${booking.booking_id}`;
            }
            else {
                await apiRequest('PATCH', `/api/package-orders/${id}/status`, {
                    status: button.dataset.orderCancel ? 'cancelado' : 'em_atendimento',
                });
                await refresh();
            }
        }
        catch (error) {
            feedback.textContent = error instanceof Error ? error.message : 'Não foi possível atualizar o pedido.';
        }
        finally {
            button.disabled = false;
        }
    });
    await refresh();
}
function parseLinesInput(raw) {
    return raw
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
}
/** Lê "4:7,5, 8:10". A vírgula separa faixas quando vem um espaço ou outra faixa depois; senão é decimal do percentual. */
export function parseDiscountTiersInput(raw) {
    return raw
        .split(/[\r\n;]+|,(?=\s|\d+\s*:|$)/)
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map((entry) => {
        const [, minPax, pct = ''] = /^(\d+)\s*:(.+)$/.exec(entry) ?? [];
        if (!minPax)
            throw new Error(`"${entry}" não é uma faixa. Escreva viajantes:desconto, como 4:5, 8:10.`);
        return { min_pax: Number(minPax), discount_pct: parsePercent(pct) };
    });
}
const SERVICE_TYPES = [
    'aereo',
    'hospedagem',
    'transporte',
    'passeio',
    'seguro',
    'cruzeiro',
    'visto',
    'pacote',
];
function openWaitlistModal(pkg, onPromoted) {
    const canAdd = hasAnyRole(['admin', 'gerente', 'consultor', 'operacional']);
    const canPromote = hasAnyRole(['admin', 'gerente', 'operacional']);
    const load = async (box) => {
        const [entries, custPage] = await Promise.all([
            apiRequest('GET', `/api/packages/${pkg.id}/waitlist`),
            apiRequest('GET', '/api/customers?limit=100'),
        ]);
        const body = box.querySelector('#wl-container');
        const avail = pkg.capacity_total - pkg.capacity_reserved;
        body.innerHTML = `
      <div class="alert-banner ${avail > 0 ? 'success' : 'warning'}">
        Vagas no pacote: <strong>${pkg.capacity_reserved}/${pkg.capacity_total}</strong> ocupadas (${avail} livres).
      </div>
      ${entries.length === 0
            ? '<div class="empty-state">Adicione quem deseja viajar quando uma vaga abrir. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#form-wl">Adicionar à fila</button></div>'
            : `<div class="table-wrap" style="margin-bottom:14px">
              <table class="data-table">
                <thead><tr><th>#</th><th>Cliente</th><th class="text-right">Assentos</th><th>Status</th><th>Data</th></tr></thead>
                <tbody>
                  ${entries
                .map((w) => `<tr>
                        <td class="mono">#${w.id}</td>
                        <td><strong>${escapeHtml(w.customer_name)}</strong><div class="muted">${escapeHtml(w.customer_email)}</div></td>
                        <td class="text-right">${w.seats_requested}</td>
                        <td>${statusBadge(w.status)}</td>
                        <td class="mono">${formatDateTime(w.created_at)}</td>
                      </tr>`)
                .join('')}
                </tbody>
              </table>
            </div>`}
      <div class="btn-group" style="margin-bottom:14px">
        ${canPromote && avail > 0 ? '<button type="button" class="btn btn-primary" id="wl-promote">Promover Próximo Compatível (FIFO)</button>' : ''}
      </div>
      ${canAdd && avail === 0
            ? `<form id="form-wl" class="form-grid" style="border-top:1px solid var(--border-color);padding-top:12px">
              <div class="field"><label>Cliente</label>
                <select class="input" name="customer_id" required>
                  ${custPage.items.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')}
                </select>
              </div>
              <div class="field"><label>Assentos</label><input class="input" name="seats_requested" type="number" min="1" value="1" required /></div>
              <div class="field"><label>Obs.</label><input class="input" name="notes" /></div>
              <div class="field" style="grid-column:1/-1"><button class="btn btn-primary" type="submit">+ Entrar na Fila</button></div>
            </form>`
            : avail > 0
                ? '<div class="muted">Como há vagas disponíveis, o cliente pode ir direto para cotação/reserva.</div>'
                : ''}
    `;
        body.querySelector('#wl-promote')?.addEventListener('click', async () => {
            try {
                await apiRequest('POST', `/api/packages/${pkg.id}/waitlist/promote`, {});
                showToast('Cliente promovido da lista de espera!', 'success');
                onPromoted();
                closeOverlay();
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro ao promover fila', 'error');
            }
        });
        body.querySelector('#form-wl')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const fd = new FormData(ev.currentTarget);
            try {
                await apiRequest('POST', `/api/packages/${pkg.id}/waitlist`, {
                    customer_id: Number(fd.get('customer_id')),
                    seats_requested: Number(fd.get('seats_requested')),
                    notes: String(fd.get('notes')) || undefined,
                });
                showToast('Adicionado à lista de espera', 'success');
                await load(box);
            }
            catch (err) {
                showToast(err instanceof Error ? err.message : 'Erro na lista de espera', 'error');
            }
        });
    };
    openModal({
        title: `Lista de Espera — ${pkg.title}`,
        bodyHtml: '<div id="wl-container">Carregando...</div>',
        onMount(box) {
            void load(box);
        },
    });
}
function openSupplierModal(existing, onSaved) {
    const isEdit = existing !== null;
    openModal({
        title: isEdit ? `Editar Fornecedor — ${existing.name}` : 'Novo Fornecedor',
        bodyHtml: `
      <form id="form-sup" class="form-grid">
        <div class="field"><label>Nome</label><input class="input" name="name" required value="${escapeHtml(existing?.name ?? '')}" /></div>
        <div class="field"><label>Categoria</label>
          <select class="input" name="category">
            ${SERVICE_TYPES.map((t) => `<option value="${t}" ${(existing?.category ?? SERVICE_TYPES[0]) === t ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
        </div>
        <div class="field"><label>Moeda Padrão</label><input class="input" name="default_currency" value="${escapeHtml(existing?.default_currency ?? 'BRL')}" maxlength="3" /></div>
        <div class="field"><label>Prazo Repasse (dias)</label><input class="input" name="payment_term_days" type="number" min="0" value="${existing?.payment_term_days ?? 15}" /></div>
        <div class="field"><label>SLA (horas)</label><input class="input" name="sla_hours" type="number" min="1" value="${existing?.sla_hours ?? 24}" /></div>
        <div class="field"><label>E-mail Contato</label><input class="input" name="contact_email" type="email" value="${escapeHtml(existing?.contact_email ?? '')}" /></div>
      </form>
    `,
        footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-sup">${isEdit ? 'Salvar Alterações' : 'Salvar'}</button>`,
        onMount(box) {
            box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
            box.querySelector('#form-sup')?.addEventListener('submit', async (ev) => {
                ev.preventDefault();
                const fd = new FormData(ev.currentTarget);
                try {
                    const payload = {
                        name: String(fd.get('name')),
                        category: String(fd.get('category')),
                        default_currency: String(fd.get('default_currency')),
                        payment_term_days: Number(fd.get('payment_term_days')),
                        sla_hours: Number(fd.get('sla_hours')),
                        contact_email: String(fd.get('contact_email')).trim() || (isEdit ? '' : undefined),
                    };
                    if (isEdit) {
                        await apiRequest('PATCH', `/api/suppliers/${existing.id}`, payload);
                        showToast('Fornecedor atualizado', 'success');
                    }
                    else {
                        await apiRequest('POST', '/api/suppliers', payload);
                        showToast('Fornecedor cadastrado', 'success');
                    }
                    closeOverlay();
                    onSaved();
                }
                catch (err) {
                    showToast(err instanceof Error ? err.message : 'Erro ao salvar fornecedor', 'error');
                }
            });
        },
    });
}
export async function renderCatalogPage(container, initialTab = 'suppliers') {
    let tab = initialTab;
    let prodTypeFilter = '';
    let prodDestFilter = '';
    const canManageSupplier = hasAnyRole(['admin', 'gerente', 'operacional']);
    const canSetFx = hasAnyRole(['admin', 'gerente', 'financeiro']);
    const canCreateProduct = hasAnyRole(['admin', 'gerente', 'operacional', 'consultor']);
    const canCreatePackage = hasAnyRole(['admin', 'gerente', 'operacional']);
    const canManagePromo = hasAnyRole(['admin', 'gerente']);
    const canAttendOrders = hasAnyRole(['admin', 'gerente', 'consultor']);
    const draw = async () => {
        const tabsHtml = `
      <div class="tabs">
        <button class="tab-btn ${tab === 'suppliers' ? 'active' : ''}" data-tab="suppliers">Fornecedores</button>
        <button class="tab-btn ${tab === 'fx' ? 'active' : ''}" data-tab="fx">Câmbio & Conversor IOF</button>
        <button class="tab-btn ${tab === 'products' ? 'active' : ''}" data-tab="products">Catálogo de Produtos</button>
        <button class="tab-btn ${tab === 'packages' ? 'active' : ''}" data-tab="packages">Pacotes em Grupo & Waitlist</button>
        ${canAttendOrders ? `<button class="tab-btn ${tab === 'orders' ? 'active' : ''}" data-tab="orders">Pedidos da Vitrine</button>` : ''}
        <button class="tab-btn ${tab === 'promos' ? 'active' : ''}" data-tab="promos">Promo Codes</button>
      </div>
    `;
        if (tab === 'suppliers') {
            const suppliers = await apiRequest('GET', '/api/suppliers');
            container.innerHTML = `
        ${tabsHtml}
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Fornecedores & Parceiros (${suppliers.length})</h2>
            ${canManageSupplier ? '<button class="btn btn-primary" id="btn-new-sup">+ Novo Fornecedor</button>' : ''}
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Nome</th><th>Categoria</th><th>Moeda</th><th>Prazo (dias)</th><th>SLA (h)</th><th>Status</th>${canManageSupplier ? '<th>Ações</th>' : ''}</tr></thead>
              <tbody>
                ${suppliers.length ? '' : `<tr><td colspan="${canManageSupplier ? 7 : 6}" class="empty-state">
                  Nenhum fornecedor cadastrado. ${canManageSupplier ? '<button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-new-sup">Cadastrar primeiro fornecedor</button>' : ''}
                </td></tr>`}
                ${suppliers
                .map((s) => `<tr>
                      <td><strong>${escapeHtml(s.name)}</strong><div class="muted">${escapeHtml(s.contact_email ?? '-')}</div></td>
                      <td>${statusBadge(s.category)}</td>
                      <td class="mono">${escapeHtml(s.default_currency)}</td>
                      <td>${s.payment_term_days}d</td>
                      <td>${s.sla_hours}h</td>
                      <td>${s.active ? '<span class="badge badge-success">Ativo</span>' : '<span class="badge badge-danger">Inativo</span>'}</td>
                      ${canManageSupplier
                ? `<td>
                              <div class="btn-group">
                                <button class="btn btn-sm" data-edit-sup="${s.id}">Editar</button>
                                <button class="btn btn-sm" data-toggle-sup="${s.id}">${s.active ? 'Desativar' : 'Ativar'}</button>
                              </div>
                            </td>`
                : ''}
                    </tr>`)
                .join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
            container.querySelector('#btn-new-sup')?.addEventListener('click', () => {
                openSupplierModal(null, () => void draw());
            });
            container.querySelectorAll('[data-edit-sup]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const sid = Number(btn.dataset.editSup);
                    const sup = suppliers.find((x) => x.id === sid);
                    if (sup)
                        openSupplierModal(sup, () => void draw());
                });
            });
            container.querySelectorAll('[data-toggle-sup]').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    const sid = Number(btn.dataset.toggleSup);
                    const sup = suppliers.find((x) => x.id === sid);
                    if (!sup)
                        return;
                    try {
                        await apiRequest('PATCH', `/api/suppliers/${sid}`, { active: sup.active !== 1 });
                        showToast('Fornecedor atualizado', 'success');
                        await draw();
                    }
                    catch (err) {
                        showToast(err instanceof Error ? err.message : 'Erro ao atualizar', 'error');
                    }
                });
            });
        }
        else if (tab === 'fx') {
            const rates = await apiRequest('GET', '/api/fx-rates');
            const currencyOptions = Array.from(new Set(['USD', 'EUR', 'GBP', 'BRL', ...rates.map((r) => r.currency_code.toUpperCase())])).sort((a, b) => a.localeCompare(b));
            container.innerHTML = `
        ${tabsHtml}
        <div class="grid-2">
          <div class="card">
            <div class="card-header">
              <h2 class="card-title">Conversor Multi-Moeda com Spread & IOF</h2>
            </div>
            <form id="form-fx-conv" class="form-grid">
              <div class="field"><label>Moeda Origem</label>
                <select class="input" name="currency_code">
                  ${currencyOptions.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('')}
                </select>
              </div>
              <div class="field"><label>Valor na Moeda Origem</label><input class="input" name="amount_orig" value="1000.00" required /></div>
              <div class="field" style="grid-column:1/-1"><button class="btn btn-primary" type="submit">Calcular em BRL</button></div>
            </form>
            <div id="fx-conv-res" style="margin-top:14px"></div>
          </div>

          <div class="card">
            <div class="card-header">
              <h2 class="card-title">Registrar Nova Taxa de Câmbio</h2>
            </div>
            ${canSetFx
                ? `<form id="form-fx-set" class="form-grid">
                    <div class="field"><label>Moeda (ISO 3)</label><input class="input" name="currency_code" placeholder="USD" maxlength="3" required /></div>
                    <div class="field"><label>Taxa Base (BRL)</label><input class="input" name="rate_to_brl" type="number" step="0.0001" min="0.01" value="5.60" required /></div>
                    <div class="field"><label>Spread %</label><input class="input" name="spread_pct" type="number" step="0.1" min="0" value="2" /></div>
                    <div class="field"><label>IOF %</label><input class="input" name="iof_pct" type="number" step="0.1" min="0" value="3.5" /></div>
                    <div class="field" style="grid-column:1/-1"><button class="btn btn-primary" type="submit">Publicar Taxa</button></div>
                  </form>`
                : '<div class="muted">Somente Admin, Gerente ou Financeiro podem registrar taxas de câmbio.</div>'}
          </div>
        </div>
        <div class="card">
          <div class="card-header"><h2 class="card-title">Histórico de Cotações Cambiais (${rates.length})</h2></div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Moeda</th><th>Taxa Base</th><th>Spread</th><th>IOF</th><th>Taxa Efetiva</th><th>Vigência</th></tr></thead>
              <tbody>
                ${rates.length ? '' : '<tr><td colspan="6" class="empty-state">As taxas de câmbio cadastradas aparecem aqui.</td></tr>'}
                ${rates
                .map((r) => `<tr>
                      <td class="mono"><strong>${escapeHtml(r.currency_code)}</strong></td>
                      <td class="mono">${r.rate_to_brl.toFixed(4)}</td>
                      <td>${r.spread_pct}%</td>
                      <td>${r.iof_pct}%</td>
                      <td class="mono">${(r.rate_to_brl * (1 + r.spread_pct / 100)).toFixed(4)}</td>
                      <td class="mono">${formatDateTime(r.effective_at)}</td>
                    </tr>`)
                .join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
            container.querySelector('#form-fx-conv')?.addEventListener('submit', async (ev) => {
                ev.preventDefault();
                const fd = new FormData(ev.currentTarget);
                const out = container.querySelector('#fx-conv-res');
                try {
                    const res = await apiRequest('POST', '/api/fx-rates/convert', {
                        currency_code: String(fd.get('currency_code')),
                        amount_orig_cents: parseMoneyToCents(String(fd.get('amount_orig'))),
                    });
                    out.innerHTML = `
            <div class="alert-banner success">
              <div><strong>Total BRL:</strong> ${formatMoney(res.total_brl_cents)}</div>
              <div class="mono">Base: ${formatMoney(res.base_brl_cents)} + IOF (${res.iof_pct}%): ${formatMoney(res.iof_cents)} | Câmbio efetivo: ${res.effective_rate}</div>
            </div>
          `;
                }
                catch (err) {
                    out.innerHTML = `<div class="alert-banner danger">${escapeHtml(err instanceof Error ? err.message : 'Erro')}</div>`;
                }
            });
            container.querySelector('#form-fx-set')?.addEventListener('submit', async (ev) => {
                ev.preventDefault();
                const fd = new FormData(ev.currentTarget);
                try {
                    await apiRequest('POST', '/api/fx-rates', {
                        currency_code: String(fd.get('currency_code')),
                        rate_to_brl: Number(fd.get('rate_to_brl')),
                        spread_pct: Number(fd.get('spread_pct')),
                        iof_pct: Number(fd.get('iof_pct')),
                    });
                    showToast('Taxa publicada', 'success');
                    await draw();
                }
                catch (err) {
                    showToast(err instanceof Error ? err.message : 'Erro ao salvar taxa', 'error');
                }
            });
        }
        else if (tab === 'products') {
            const qs = new URLSearchParams();
            if (prodTypeFilter)
                qs.set('service_type', prodTypeFilter);
            if (prodDestFilter)
                qs.set('destination', prodDestFilter);
            const [products, suppliers] = await Promise.all([
                apiRequest('GET', `/api/catalog/products?${qs.toString()}`),
                apiRequest('GET', '/api/suppliers?active_only=true'),
            ]);
            container.innerHTML = `
        ${tabsHtml}
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Produtos & Serviços Base (${products.length})</h2>
            ${canCreateProduct ? '<button class="btn btn-primary" id="btn-new-prod">+ Novo Produto</button>' : ''}
          </div>
          <div class="toolbar">
            <div class="toolbar-filters">
              <select id="pr-type" class="input" style="width:160px">
                <option value="">Todas categorias</option>
                ${SERVICE_TYPES.map((t) => `<option value="${t}" ${prodTypeFilter === t ? 'selected' : ''}>${t}</option>`).join('')}
              </select>
              <input id="pr-dest" class="input" style="width:200px" placeholder="Filtrar destino..." value="${escapeHtml(prodDestFilter)}" />
              <button id="pr-filter" class="btn btn-primary">Filtrar</button>
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Título</th><th>Tipo</th><th>Destino</th><th>Moeda</th><th class="text-right">Custo Padrão</th><th class="text-right">Markup</th></tr></thead>
              <tbody>
                ${products.length === 0
                ? '<tr><td colspan="6" class="empty-state">Adicione um serviço para montar cotações. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-new-prod">Cadastrar produto</button></td></tr>'
                : products
                    .map((p) => `<tr>
                            <td><strong>${escapeHtml(p.title)}</strong></td>
                            <td>${statusBadge(p.service_type)}</td>
                            <td>${escapeHtml(p.destination)} (${escapeHtml(p.country)}) ${p.is_international ? '<span class="badge badge-info">Intl</span>' : ''}</td>
                            <td class="mono">${escapeHtml(p.base_currency)}</td>
                            <td class="text-right mono">${formatMoney(p.default_cost_cents, p.base_currency)}</td>
                            <td class="text-right">${p.default_markup_pct}%</td>
                          </tr>`)
                    .join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
            container.querySelector('#pr-filter')?.addEventListener('click', () => {
                prodTypeFilter = container.querySelector('#pr-type').value;
                prodDestFilter = container.querySelector('#pr-dest').value.trim();
                void draw();
            });
            container.querySelector('#btn-new-prod')?.addEventListener('click', () => {
                openModal({
                    title: 'Novo Produto no Catálogo',
                    bodyHtml: `
            <form id="form-prod" class="form-grid">
              <div class="field"><label>Fornecedor</label>
                <select class="input" name="supplier_id" required>
                  ${suppliers.map((s) => `<option value="${s.id}">${escapeHtml(s.name)} (${escapeHtml(s.category)})</option>`).join('')}
                </select>
              </div>
              <div class="field"><label>Tipo de Serviço</label>
                <select class="input" name="service_type">${SERVICE_TYPES.map((t) => `<option value="${t}">${t}</option>`).join('')}</select>
              </div>
              <div class="field"><label>Título</label><input class="input" name="title" required /></div>
              <div class="field"><label>Destino</label><input class="input" name="destination" required /></div>
              <div class="field"><label>País</label><input class="input" name="country" value="Brasil" /></div>
              <div class="field"><label>Internacional?</label><select class="input" name="is_international"><option value="0">Não</option><option value="1">Sim</option></select></div>
              <div class="field"><label>Moeda</label><input class="input" name="base_currency" value="BRL" maxlength="3" /></div>
              <div class="field"><label>Custo Padrão</label><input class="input" name="default_cost" value="500.00" required /></div>
              <div class="field"><label>Markup %</label><input class="input" name="default_markup_pct" type="number" step="0.5" value="15" /></div>
            </form>
          `,
                    footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-prod">Criar Produto</button>`,
                    onMount(box) {
                        box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
                        box.querySelector('#form-prod')?.addEventListener('submit', async (ev) => {
                            ev.preventDefault();
                            const fd = new FormData(ev.currentTarget);
                            try {
                                await apiRequest('POST', '/api/catalog/products', {
                                    supplier_id: Number(fd.get('supplier_id')),
                                    service_type: String(fd.get('service_type')),
                                    title: String(fd.get('title')),
                                    destination: String(fd.get('destination')),
                                    country: String(fd.get('country')),
                                    is_international: fd.get('is_international') === '1',
                                    base_currency: String(fd.get('base_currency')),
                                    default_cost_cents: parseMoneyToCents(String(fd.get('default_cost'))),
                                    default_markup_pct: Number(fd.get('default_markup_pct')),
                                });
                                closeOverlay();
                                showToast('Produto adicionado', 'success');
                                await draw();
                            }
                            catch (err) {
                                showToast(err instanceof Error ? err.message : 'Erro ao criar produto', 'error');
                            }
                        });
                    },
                });
            });
        }
        else if (tab === 'packages') {
            const [packages, suppliers] = await Promise.all([
                apiRequest('GET', '/api/packages'),
                apiRequest('GET', '/api/suppliers?active_only=true'),
            ]);
            container.innerHTML = `
        ${tabsHtml}
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Saídas em Grupo & Controle de Vagas (${packages.length})</h2>
            <div class="btn-group">
              <button class="btn" type="button" id="btn-copy-storefront">Copiar link da vitrine</button>
              ${canCreatePackage ? '<button class="btn btn-primary" id="btn-new-pkg">+ Novo Pacote em Grupo</button>' : ''}
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Pacote</th><th>Destino</th><th>Período</th><th>Vagas</th><th class="text-right">Preço ADT</th><th>Status</th><th>Ações</th></tr></thead>
              <tbody>
                ${packages.length ? '' : `<tr><td colspan="7" class="empty-state">
                  Nenhum pacote cadastrado. ${canCreatePackage ? '<button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-new-pkg">Criar primeiro pacote</button>' : ''}
                </td></tr>`}
                ${packages
                .map((p) => {
                const buf = p.overbooking_buffer ?? 0;
                const maxCap = p.capacity_total + buf;
                const pct = maxCap > 0 ? Math.min(100, Math.round((p.capacity_reserved / maxCap) * 100)) : 0;
                const barColor = p.status === 'lotado'
                    ? 'var(--danger-text)'
                    : p.status === 'overbooking' || pct >= 80
                        ? 'var(--warning-text)'
                        : 'var(--brand-primary)';
                const tiersCount = p.discount_tiers?.length ?? 0;
                return `<tr>
                      <td>
                        <strong>${escapeHtml(p.title)}</strong>
                        <div class="muted">${p.published ? 'Publicado na vitrine' : 'Fora da vitrine'}</div>
                        ${tiersCount > 0 ? `<div class="muted" style="font-size:11px">${tiersCount} faixa(s) de desconto | ${(p.inclusions?.length ?? 0)} inclusões</div>` : ''}
                      </td>
                      <td>${escapeHtml(p.destination)} (${escapeHtml(p.country)})</td>
                      <td class="mono">${formatDate(p.departure_date)} → ${formatDate(p.return_date)}</td>
                      <td>
                        <div class="mono" style="font-size:12px">${p.capacity_reserved}/${p.capacity_total}${buf > 0 ? ` (+${buf} buf)` : ''} (${pct}%)</div>
                        <div style="height:6px;background:var(--bg-subtle);border-radius:999px;overflow:hidden;margin-top:4px;min-width:88px">
                          <div style="width:${pct}%;height:100%;background:${barColor}"></div>
                        </div>
                      </td>
                      <td class="text-right mono">${formatMoney(p.price_adt_cents)}</td>
                      <td>${statusBadge(p.status)}</td>
                      <td>
                        <div class="btn-group">
                          <button class="btn btn-sm btn-primary" data-wl-pkg="${p.id}">Lista de Espera</button>
                          ${canCreatePackage ? `<button class="btn btn-sm" data-edit-pkg="${p.id}">Editar</button>` : ''}
                        </div>
                      </td>
                    </tr>`;
            })
                .join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
            container.querySelectorAll('[data-wl-pkg]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const pid = Number(btn.dataset.wlPkg);
                    const pkg = packages.find((x) => x.id === pid);
                    if (pkg)
                        openWaitlistModal(pkg, () => void draw());
                });
            });
            container.querySelector('#btn-copy-storefront')?.addEventListener('click', () => void copyStorefrontLink());
            container.querySelectorAll('[data-edit-pkg]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const pid = Number(btn.dataset.editPkg);
                    const pkg = packages.find((x) => x.id === pid);
                    if (!pkg)
                        return;
                    const tiersStr = (pkg.discount_tiers ?? []).map((t) => `${t.min_pax}:${t.discount_pct}`).join(', ');
                    openModal({
                        title: `Configurar Pacote — ${pkg.title}`,
                        bodyHtml: `
              <form id="form-edit-pkg" class="form-grid">
                <div class="field"><label>Vagas Totais</label><input class="input" name="capacity_total" type="number" min="1" value="${pkg.capacity_total}" required /></div>
                <div class="field"><label>Overbooking Buffer</label><input class="input" name="overbooking_buffer" type="number" min="0" value="${pkg.overbooking_buffer ?? 0}" /></div>
                <div class="field"><label>Preço ADT (R$)</label><input class="input" name="price_adt" value="${(pkg.price_adt_cents / 100).toFixed(2)}" required /></div>
                <div class="field"><label>Status</label>
                  <select class="input" name="status">
                    ${['aberto', 'overbooking', 'lotado', 'encerrado', 'cancelado']
                            .map((s) => `<option value="${s}" ${pkg.status === s ? 'selected' : ''}>${s}</option>`)
                            .join('')}
                  </select>
                </div>
                <div class="field" style="grid-column:1/-1"><label>Descontos Escalonados (ex: 4:5, 8:10)</label><input class="input" name="discount_tiers" value="${escapeHtml(tiersStr)}" /></div>
                <div class="field"><label>Inclusões (1 por linha)</label><textarea class="input" name="inclusions" rows="3">${escapeHtml((pkg.inclusions ?? []).join('\n'))}</textarea></div>
                <div class="field"><label>Exclusões (1 por linha)</label><textarea class="input" name="exclusions" rows="3">${escapeHtml((pkg.exclusions ?? []).join('\n'))}</textarea></div>
                ${storefrontFields(pkg)}
              </form>
            `,
                        footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-edit-pkg">Salvar Pacote</button>`,
                        onMount(box) {
                            box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
                            box.querySelector('#form-edit-pkg')?.addEventListener('submit', async (ev) => {
                                ev.preventDefault();
                                const fd = new FormData(ev.currentTarget);
                                try {
                                    await apiRequest('PATCH', `/api/packages/${pkg.id}`, {
                                        capacity_total: Number(fd.get('capacity_total')),
                                        overbooking_buffer: Number(fd.get('overbooking_buffer') || 0),
                                        price_adt_cents: parseMoneyToCents(String(fd.get('price_adt'))),
                                        status: String(fd.get('status')),
                                        discount_tiers: parseDiscountTiersInput(String(fd.get('discount_tiers') ?? '')),
                                        inclusions: parseLinesInput(String(fd.get('inclusions') ?? '')),
                                        exclusions: parseLinesInput(String(fd.get('exclusions') ?? '')),
                                        ...readStorefrontFields(fd),
                                    });
                                    closeOverlay();
                                    showToast('Pacote atualizado', 'success');
                                    await draw();
                                }
                                catch (err) {
                                    showToast(err instanceof Error ? err.message : 'Erro ao atualizar pacote', 'error');
                                }
                            });
                        },
                    });
                });
            });
            container.querySelector('#btn-new-pkg')?.addEventListener('click', () => {
                openModal({
                    title: 'Novo Pacote / Saída em Grupo',
                    bodyHtml: `
            <form id="form-pkg" class="form-grid">
              <div class="field"><label>Fornecedor Operador</label>
                <select class="input" name="supplier_id">
                  <option value="">Operação própria da agência</option>
                  ${suppliers.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('')}
                </select>
              </div>
              <div class="field"><label>Título do Pacote</label><input class="input" name="title" required /></div>
              <div class="field"><label>Destino</label><input class="input" name="destination" required /></div>
              <div class="field"><label>País</label><input class="input" name="country" value="Brasil" /></div>
              <div class="field"><label>Internacional?</label><select class="input" name="is_international"><option value="0">Não</option><option value="1">Sim</option></select></div>
              <div class="field"><label>Partida</label><input class="input" name="departure_date" type="date" required /></div>
              <div class="field"><label>Retorno</label><input class="input" name="return_date" type="date" required /></div>
              <div class="field"><label>Vagas Totais</label><input class="input" name="capacity_total" type="number" min="1" value="10" required /></div>
              <div class="field"><label>Overbooking Buffer</label><input class="input" name="overbooking_buffer" type="number" min="0" value="0" /></div>
              <div class="field"><label>Preço ADT (R$)</label><input class="input" name="price_adt" value="3500.00" required /></div>
              <div class="field"><label>Preço CHD (R$)</label><input class="input" name="price_chd" value="2600.00" /></div>
              <div class="field"><label>Custo Net / Pax (R$)</label><input class="input" name="cost_pax" value="2500.00" required /></div>
              <div class="field" style="grid-column:1/-1"><label>Descontos Escalonados (ex: 4:5, 8:10)</label><input class="input" name="discount_tiers" placeholder="4:5, 8:10" /></div>
              <div class="field"><label>Inclusões (1 por linha)</label><textarea class="input" name="inclusions" rows="2"></textarea></div>
              <div class="field"><label>Exclusões (1 por linha)</label><textarea class="input" name="exclusions" rows="2"></textarea></div>
              ${storefrontFields()}
            </form>
          `,
                    footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-pkg">Criar Pacote</button>`,
                    onMount(box) {
                        box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
                        box.querySelector('#form-pkg')?.addEventListener('submit', async (ev) => {
                            ev.preventDefault();
                            const fd = new FormData(ev.currentTarget);
                            try {
                                await apiRequest('POST', '/api/packages', {
                                    supplier_id: fd.get('supplier_id') ? Number(fd.get('supplier_id')) : undefined,
                                    title: String(fd.get('title')),
                                    destination: String(fd.get('destination')),
                                    country: String(fd.get('country')),
                                    is_international: fd.get('is_international') === '1',
                                    departure_date: String(fd.get('departure_date')),
                                    return_date: String(fd.get('return_date')),
                                    capacity_total: Number(fd.get('capacity_total')),
                                    overbooking_buffer: Number(fd.get('overbooking_buffer') || 0),
                                    price_adt_cents: parseMoneyToCents(String(fd.get('price_adt'))),
                                    price_chd_cents: parseMoneyToCents(String(fd.get('price_chd'))),
                                    cost_per_pax_cents: parseMoneyToCents(String(fd.get('cost_pax'))),
                                    discount_tiers: parseDiscountTiersInput(String(fd.get('discount_tiers') ?? '')),
                                    inclusions: parseLinesInput(String(fd.get('inclusions') ?? '')),
                                    exclusions: parseLinesInput(String(fd.get('exclusions') ?? '')),
                                    ...readStorefrontFields(fd),
                                });
                                closeOverlay();
                                showToast('Pacote criado', 'success');
                                await draw();
                            }
                            catch (err) {
                                showToast(err instanceof Error ? err.message : 'Erro ao criar pacote', 'error');
                            }
                        });
                    },
                });
            });
        }
        else if (tab === 'orders') {
            container.innerHTML = `${tabsHtml}<div id="storefront-orders"></div>`;
            await renderStorefrontOrders(container.querySelector('#storefront-orders'));
        }
        else {
            const promos = await apiRequest('GET', '/api/promo-codes');
            container.innerHTML = `
        ${tabsHtml}
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Promo Codes & Cupons Comerciais (${promos.length})</h2>
            ${canManagePromo ? '<button class="btn btn-primary" id="btn-new-promo">+ Novo Promo Code</button>' : ''}
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Código</th><th>Descrição</th><th>Desconto</th><th class="text-right">Mínimo</th><th>Uso</th><th>Validade</th><th>Status</th></tr></thead>
              <tbody>
                ${promos.length === 0
                ? '<tr><td colspan="7" class="empty-state">Crie um cupom para oferecer desconto em cotações. <button type="button" class="btn btn-primary btn-sm" data-empty-action="#btn-new-promo">Criar cupom</button></td></tr>'
                : promos
                    .map((pr) => `<tr>
                            <td class="mono"><strong>${escapeHtml(pr.code)}</strong></td>
                            <td>${escapeHtml(pr.description ?? '-')}</td>
                            <td class="mono">${pr.discount_type === 'percent' ? `${pr.discount_value}%` : formatMoney(pr.discount_value)}</td>
                            <td class="text-right mono">${formatMoney(pr.min_total_cents)}</td>
                            <td class="mono">${pr.used_count} / ${pr.max_uses ?? '∞'}</td>
                            <td class="mono">${pr.valid_until ? formatDate(pr.valid_until) : 'Sem prazo'}</td>
                            <td>${pr.active ? '<span class="badge badge-success">Ativo</span>' : '<span class="badge badge-neutral">Inativo</span>'}</td>
                          </tr>`)
                    .join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
            container.querySelector('#btn-new-promo')?.addEventListener('click', () => {
                openModal({
                    title: 'Novo Código Promocional',
                    bodyHtml: `
            <form id="form-promo" class="form-grid">
              <div class="field"><label>Código</label><input class="input" name="code" placeholder="VERAO10" required /></div>
              <div class="field"><label>Tipo</label>
                <select class="input" name="discount_type">
                  <option value="percent">Percentual (%)</option>
                  <option value="fixed">Valor Fixo (R$)</option>
                </select>
              </div>
              <div class="field"><label>Valor (% inteiro ou R$)</label><input class="input" name="discount_val" value="10" required /></div>
              <div class="field"><label>Pedido Mínimo (R$)</label><input class="input" name="min_total" value="0.00" /></div>
              <div class="field"><label>Limite de Usos (opcional)</label><input class="input" name="max_uses" type="number" min="1" /></div>
              <div class="field"><label>Válido Até (opcional)</label><input class="input" name="valid_until" type="date" /></div>
              <div class="field" style="grid-column:1/-1"><label>Descrição</label><input class="input" name="description" /></div>
            </form>
          `,
                    footerHtml: `<button class="btn" type="button" id="m-c">Cancelar</button><button class="btn btn-primary" type="submit" form="form-promo">Criar Promo Code</button>`,
                    onMount(box) {
                        box.querySelector('#m-c')?.addEventListener('click', closeOverlay);
                        box.querySelector('#form-promo')?.addEventListener('submit', async (ev) => {
                            ev.preventDefault();
                            const fd = new FormData(ev.currentTarget);
                            const dtype = String(fd.get('discount_type'));
                            const rawVal = String(fd.get('discount_val') ?? '');
                            const maxRaw = String(fd.get('max_uses') ?? '').trim();
                            const minRaw = String(fd.get('min_total') ?? '').trim();
                            try {
                                await apiRequest('POST', '/api/promo-codes', {
                                    code: String(fd.get('code')),
                                    description: String(fd.get('description') ?? '') || undefined,
                                    discount_type: dtype,
                                    discount_value: dtype === 'percent' ? parsePercent(rawVal) : parseMoneyToCents(rawVal),
                                    min_total_cents: minRaw ? parseMoneyToCents(minRaw) : 0,
                                    max_uses: maxRaw ? Number(maxRaw) : undefined,
                                    valid_until: String(fd.get('valid_until') ?? '') || undefined,
                                });
                                closeOverlay();
                                showToast('Promo code criado', 'success');
                                await draw();
                            }
                            catch (err) {
                                showToast(err instanceof Error ? err.message : 'Erro ao criar promo code', 'error');
                            }
                        });
                    },
                });
            });
        }
        container.querySelectorAll('[data-tab]').forEach((btn) => {
            btn.addEventListener('click', () => {
                tab = btn.dataset.tab;
                void draw();
            });
        });
    };
    await draw();
}
