import { ApiClientError, apiRequest } from '../api.js';
import { getCurrentUser, hasAnyRole, setSession } from '../state.js';
import { applyAgencyBranding, closeOverlay, confirmDialog, escapeHtml, formatDateTime, iconSvg, openModal, showToast, statusBadge, } from '../ui.js';
function renderSetupPage(container, router) {
    container.innerHTML = `
    <main class="login-wrap">
      <div class="login-card setup-card">
        <div class="login-brand-row">
          <span class="login-brand-symbol" aria-hidden="true">${iconSvg('bookings')}</span>
          <span>Esmero — Agências de Viagens</span>
        </div>
        <h1>Primeiro acesso</h1>
        <form id="setup-form" class="setup-form">
          <fieldset>
            <legend>Dados da sua agência</legend>
            <div class="field">
              <label for="setup-agency">Nome fantasia</label>
              <input class="input" id="setup-agency" name="trade_name" autocomplete="organization" maxlength="120" required />
            </div>
            <div class="field">
              <label for="setup-whatsapp">WhatsApp <span class="muted">(opcional)</span></label>
              <input class="input" id="setup-whatsapp" name="whatsapp" type="tel" autocomplete="tel" maxlength="30" />
            </div>
            <div class="field">
              <label for="setup-pix">Chave Pix <span class="muted">(opcional)</span></label>
              <input class="input" id="setup-pix" name="pix_key" autocomplete="off" maxlength="77" aria-describedby="setup-pix-hint" />
              <small id="setup-pix-hint">Para emitir cobranças, complete a cidade do recebedor nas configurações da agência.</small>
            </div>
            <div class="field">
              <label for="setup-cadastur">CADASTUR <span class="muted">(opcional)</span></label>
              <input class="input" id="setup-cadastur" name="cadastur" maxlength="40" />
            </div>
          </fieldset>
          <fieldset>
            <legend>Conta do administrador</legend>
            <div class="field">
              <label for="setup-name">Nome</label>
              <input class="input" id="setup-name" name="name" autocomplete="name" maxlength="120" required />
            </div>
            <div class="field">
              <label for="setup-email">E-mail</label>
              <input class="input" id="setup-email" name="email" type="email" autocomplete="username" maxlength="254" required />
            </div>
            <div class="field">
              <label for="setup-password">Senha</label>
              <input class="input" id="setup-password" name="password" type="password" minlength="10" maxlength="128"
                autocomplete="new-password" aria-describedby="setup-password-hint" required />
              <small id="setup-password-hint">Use pelo menos 10 caracteres, uma maiúscula, uma minúscula e um número.</small>
            </div>
          </fieldset>
          <div id="setup-error" role="alert" tabindex="-1" class="alert-banner danger" hidden></div>
          <button class="btn btn-primary" type="submit">Salvar e entrar</button>
        </form>
      </div>
    </main>
  `;
    const form = container.querySelector('#setup-form');
    const errorEl = container.querySelector('#setup-error');
    const submit = form.querySelector('button[type="submit"]');
    const password = form.elements.namedItem('password');
    const phone = form.elements.namedItem('whatsapp');
    const printError = (message) => {
        errorEl.textContent = message;
        errorEl.hidden = false;
        errorEl.focus();
    };
    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (submit.disabled)
            return;
        errorEl.hidden = true;
        if (!/\p{Lu}/u.test(password.value) || !/\p{Ll}/u.test(password.value) || !/\d/.test(password.value) ||
            password.value.trim().length < 10) {
            printError('A senha precisa de pelo menos 10 caracteres, uma maiúscula, uma minúscula e um número.');
            return;
        }
        if (phone.value.trim() && (!/^[\d() +.-]+$/.test(phone.value) || !/^\d{10,15}$/.test(phone.value.replace(/\D/g, '')))) {
            printError('Informe um WhatsApp válido com DDD.');
            return;
        }
        submit.disabled = true;
        const fields = new FormData(form);
        const text = (name) => String(fields.get(name) ?? '').trim();
        try {
            const result = await apiRequest('POST', '/api/auth/setup', {
                name: text('name'), email: text('email'), password: password.value,
                agency: { trade_name: text('trade_name'), whatsapp: text('whatsapp'), pix_key: text('pix_key'), cadastur: text('cadastur') },
            });
            setSession(result.token, result.user);
            router.navigate('/dashboard');
        }
        catch (error) {
            if (error instanceof ApiClientError && error.status === 409) {
                await renderLoginPage(container, router);
                return;
            }
            printError(error instanceof Error ? error.message : 'Não foi possível concluir o primeiro acesso.');
        }
        finally {
            submit.disabled = false;
        }
    });
}
export async function renderLoginPage(container, router) {
    const path = router.currentPath();
    container.innerHTML = '<div class="login-wrap"><p role="status">Carregando acesso…</p></div>';
    let config;
    try {
        config = await apiRequest('GET', '/api/auth/config');
    }
    catch {
        if (router.currentPath() !== path)
            return;
        container.innerHTML = '<div class="login-wrap"><div class="login-card"><p role="alert">Não foi possível consultar o servidor.</p><button class="btn" type="button" id="retry-auth">Tentar novamente</button></div></div>';
        container.querySelector('#retry-auth')?.addEventListener('click', () => void renderLoginPage(container, router));
        return;
    }
    if (router.currentPath() !== path)
        return;
    if (config.needs_setup) {
        renderSetupPage(container, router);
        return;
    }
    container.innerHTML = `
    <main class="login-wrap">
      <div class="login-card">
        <div class="login-brand-row">
          <span class="login-brand-symbol" aria-hidden="true">${iconSvg('bookings')}</span>
          <span>Esmero — Agências de Viagens</span>
        </div>
        <h1 class="login-title">Entrar na agência</h1>
        <form id="login-form" style="display:flex;flex-direction:column;gap:12px">
          <div class="field">
            <label for="login-email">E-mail corporativo</label>
            <input id="login-email" class="input" type="email" autocomplete="username" required />
          </div>
          <div class="field">
            <label for="login-password">Senha</label>
            <input id="login-password" class="input" type="password" autocomplete="current-password" required />
          </div>
          <div id="login-err" role="alert" class="alert-banner danger" hidden></div>
          <button class="btn btn-primary" type="submit">Entrar</button>
        </form>
        <div style="margin-top:16px;text-align:center;border-top:1px solid var(--border-color);padding-top:12px">
          <div class="login-public-links">
            <a href="#/public/packages">Ver pacotes disponíveis</a>
            <a href="#/public/track">Acompanhar minha reserva</a>
          </div>
        </div>
      </div>
    </main>
  `;
    const emailEl = container.querySelector('#login-email');
    const passEl = container.querySelector('#login-password');
    const errEl = container.querySelector('#login-err');
    container.querySelector('#login-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        errEl.hidden = true;
        try {
            const res = await apiRequest('POST', '/api/auth/login', {
                email: emailEl.value.trim(),
                password: passEl.value,
            });
            setSession(res.token, res.user);
            showToast(`Bem-vindo, ${res.user.name}`, 'success');
            router.navigate('/dashboard');
        }
        catch (err) {
            errEl.textContent = err instanceof ApiClientError ? err.message : 'Erro ao autenticar';
            errEl.hidden = false;
        }
    });
}
const WEBHOOK_EVENT_OPTIONS = [
    'package.order_created',
    'quote.client_approved',
    'quote.client_adjustment',
    'booking.created',
    'booking.cancelled',
    'receivable.paid',
    'refund.requested',
    'refund.updated',
    'webhook.test',
];
export async function renderUsersPage(container) {
    if (!hasAnyRole(['admin', 'gerente'])) {
        container.innerHTML = `<div class="alert-banner danger">Acesso restrito a Admin/Gerente.</div>`;
        return;
    }
    const current = getCurrentUser();
    const isAdmin = current?.role === 'admin';
    let activeTab = 'team';
    const draw = async () => {
        const tabsHtml = `
      <div class="tabs">
        <button type="button" class="tab-btn ${activeTab === 'team' ? 'active' : ''}" data-adm-tab="team">Equipe, RBAC & Banco</button>
        <button type="button" class="tab-btn ${activeTab === 'groups' ? 'active' : ''}" data-adm-tab="groups">Grupos de Liberação</button>
        <button type="button" class="tab-btn ${activeTab === 'whitelabel' ? 'active' : ''}" data-adm-tab="whitelabel">White-Label & CADASTUR</button>
        <button type="button" class="tab-btn ${activeTab === 'webhooks' ? 'active' : ''}" data-adm-tab="webhooks">Webhooks & OpenAPI</button>
      </div>
    `;
        if (activeTab === 'groups') {
            const [groups, users] = await Promise.all([
                apiRequest('GET', '/api/access-groups'),
                apiRequest('GET', '/api/users'),
            ]);
            const activeUsers = users.filter((u) => u.active === 1);
            container.innerHTML = `
        ${tabsHtml}
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Grupos de Liberação (TeamTalk & Operação)</h2>
          </div>
          <form id="form-new-group" class="form-grid" style="margin-bottom:18px">
            <div class="field"><label for="grp-name">Nome do grupo</label><input id="grp-name" class="input" name="name" placeholder="Ex: Diretoria, Plantão 24h" required /></div>
            <div class="field"><label for="grp-desc">Descrição</label><input id="grp-desc" class="input" name="description" placeholder="Escopo de acesso ou canal" /></div>
            <div class="field" style="grid-column:1/-1">
              <label>Membros iniciais</label>
              <div class="btn-group">
                ${activeUsers
                .map((u) => `<label style="display:inline-flex;align-items:center;gap:6px;font-weight:400">
                      <input type="checkbox" name="member_ids" value="${u.id}" />
                      <span>${escapeHtml(u.name)} (${escapeHtml(u.role)})</span>
                    </label>`)
                .join('')}
              </div>
            </div>
            <div class="field" style="grid-column:1/-1"><button class="btn btn-primary" type="submit">+ Criar grupo</button></div>
          </form>

          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Grupo</th><th>Descrição</th><th>Membros</th><th>Status</th><th>Ações</th></tr></thead>
              <tbody>
                ${groups.length === 0
                ? '<tr><td colspan="5" class="empty-state">Nenhum grupo de liberação cadastrado.</td></tr>'
                : groups
                    .map((g) => `
                            <tr>
                              <td><strong>${escapeHtml(g.name)}</strong></td>
                              <td>${escapeHtml(g.description ?? '—')}</td>
                              <td>${g.members.map((m) => `<span class="badge badge-neutral">${escapeHtml(m.name)}</span>`).join(' ') || '<span class="muted">Sem membros</span>'}</td>
                              <td>${g.active ? '<span class="badge badge-success">Ativo</span>' : '<span class="badge badge-danger">Inativo</span>'}</td>
                              <td>
                                <div class="btn-group">
                                  <button type="button" class="btn btn-sm" data-edit-grp="${g.id}">Gerenciar membros</button>
                                  <button type="button" class="btn btn-sm btn-primary" data-channel-grp="${g.id}">Criar canal</button>
                                </div>
                              </td>
                            </tr>
                          `)
                    .join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
            container.querySelector('#form-new-group')?.addEventListener('submit', async (ev) => {
                ev.preventDefault();
                const fd = new FormData(ev.currentTarget);
                try {
                    await apiRequest('POST', '/api/access-groups', {
                        name: String(fd.get('name')),
                        description: String(fd.get('description') ?? ''),
                        member_ids: fd.getAll('member_ids').map((x) => Number(x)),
                    });
                    showToast('Grupo de liberação criado!', 'success');
                    await draw();
                }
                catch (err) {
                    showToast(err instanceof Error ? err.message : 'Erro ao criar grupo', 'error');
                }
            });
            container.querySelectorAll('[data-edit-grp]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const gid = Number(btn.dataset.editGrp);
                    const group = groups.find((g) => g.id === gid);
                    if (!group)
                        return;
                    const memberSet = new Set(group.members.map((m) => m.id));
                    openModal({
                        title: `Membros — ${group.name}`,
                        bodyHtml: `
              <form id="form-edit-grp" class="form-grid">
                <div class="field" style="grid-column:1/-1">
                  <label>Descrição</label>
                  <input class="input" name="description" value="${escapeHtml(group.description ?? '')}" />
                </div>
                <div class="field" style="grid-column:1/-1">
                  <label>Status</label>
                  <select class="input" name="active">
                    <option value="1" ${group.active ? 'selected' : ''}>Ativo</option>
                    <option value="0" ${!group.active ? 'selected' : ''}>Inativo</option>
                  </select>
                </div>
                <div class="field" style="grid-column:1/-1">
                  <label>Integrantes</label>
                  <div style="display:grid;gap:6px">
                    ${activeUsers
                            .map((u) => `<label style="display:flex;align-items:center;gap:8px;font-weight:400">
                          <input type="checkbox" name="member_ids" value="${u.id}" ${memberSet.has(u.id) ? 'checked' : ''} />
                          <span>${escapeHtml(u.name)} (${escapeHtml(u.role)})</span>
                        </label>`)
                            .join('')}
                  </div>
                </div>
              </form>
            `,
                        footerHtml: `
              <button type="button" class="btn" id="m-cancel">Cancelar</button>
              <button type="submit" form="form-edit-grp" class="btn btn-primary">Salvar grupo</button>
            `,
                        onMount(box) {
                            box.querySelector('#m-cancel')?.addEventListener('click', closeOverlay);
                            box.querySelector('#form-edit-grp')?.addEventListener('submit', async (ev) => {
                                ev.preventDefault();
                                const fd = new FormData(ev.currentTarget);
                                try {
                                    await apiRequest('PATCH', `/api/access-groups/${gid}`, {
                                        description: String(fd.get('description') ?? ''),
                                        active: fd.get('active') === '1',
                                        member_ids: fd.getAll('member_ids').map((x) => Number(x)),
                                    });
                                    closeOverlay();
                                    showToast('Grupo atualizado!', 'success');
                                    await draw();
                                }
                                catch (err) {
                                    showToast(err instanceof Error ? err.message : 'Erro ao atualizar grupo', 'error');
                                }
                            });
                        },
                    });
                });
            });
            container.querySelectorAll('[data-channel-grp]').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    const gid = Number(btn.dataset.channelGrp);
                    const group = groups.find((g) => g.id === gid);
                    if (!group)
                        return;
                    try {
                        const conv = await apiRequest('POST', '/api/teamtalk/conversations', {
                            kind: 'community',
                            title: `Canal ${group.name}`,
                            description: group.description ?? `Canal oficial do grupo ${group.name}`,
                            access_group_id: group.id,
                        });
                        showToast(`Canal criado no TeamTalk!`, 'success');
                        window.location.hash = `#/teamtalk?conv=${conv.id}`;
                    }
                    catch (err) {
                        showToast(err instanceof Error ? err.message : 'Erro ao criar canal', 'error');
                    }
                });
            });
        }
        else if (activeTab === 'whitelabel') {
            const ag = await apiRequest('GET', '/api/settings/agency');
            container.innerHTML = `
        ${tabsHtml}
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Identidade White-Label, CADASTUR & Branding</h2>
          </div>
          <form id="form-whitelabel" class="form-grid">
            <div class="field"><label>Nome Fantasia (Trade Name)</label><input class="input" name="trade_name" required value="${escapeHtml(ag.trade_name)}" /></div>
            <div class="field"><label>Razão Social</label><input class="input" name="legal_name" value="${escapeHtml(ag.legal_name ?? '')}" /></div>
            <div class="field"><label>CNPJ</label><input class="input" name="cnpj" placeholder="Somente dígitos" value="${escapeHtml(ag.cnpj ?? '')}" /></div>
            <div class="field"><label>CADASTUR</label><input class="input" name="cadastur" placeholder="Ex: 29.123456.10.0001-0" value="${escapeHtml(ag.cadastur ?? '')}" /></div>
            <div class="field"><label>E-mail de Atendimento</label><input class="input" name="email" type="email" value="${escapeHtml(ag.email ?? '')}" /></div>
            <div class="field"><label>Telefone</label><input class="input" name="phone" value="${escapeHtml(ag.phone ?? '')}" /></div>
            <div class="field"><label>WhatsApp Comercial (c/ DDI)</label><input class="input" name="whatsapp" placeholder="5571999990000" value="${escapeHtml(ag.whatsapp ?? '')}" /></div>
            <div class="field"><label>Cor Primária (#RRGGBB)</label>
              <div class="btn-group">
                <input type="color" id="wl-color-picker" value="${escapeHtml(ag.brand_color || '#ff9900')}" style="height:36px;width:48px;padding:2px;border:1px solid var(--border-strong);border-radius:6px" />
                <input class="input mono" name="brand_color" value="${escapeHtml(ag.brand_color || '#ff9900')}" pattern="^#[0-9a-fA-F]{6}$" required />
              </div>
            </div>
            <div class="field" style="grid-column:1/-1"><label>Endereço Completo</label><input class="input" name="address" value="${escapeHtml(ag.address ?? '')}" /></div>
            <div class="field" style="grid-column:1/-1"><label>Rodapé de Propostas, Vouchers & Recibos</label><input class="input" name="footer_note" value="${escapeHtml(ag.footer_note ?? '')}" /></div>
            <div class="field"><label for="agency-pix-key">Chave Pix</label><input class="input" id="agency-pix-key" name="pix_key" maxlength="77" value="${escapeHtml(ag.pix_key ?? '')}" /></div>
            <div class="field"><label for="agency-pix-name">Nome do recebedor</label><input class="input" id="agency-pix-name" name="pix_merchant_name" value="${escapeHtml(ag.pix_merchant_name ?? '')}" /></div>
            <div class="field"><label for="agency-pix-city">Cidade do recebedor</label><input class="input" id="agency-pix-city" name="pix_city" value="${escapeHtml(ag.pix_city ?? '')}" /></div>
            <p class="field-error" id="agency-pix-error" role="alert"></p>
            <div class="field" style="grid-column:1/-1"><button class="btn btn-primary" type="submit">Salvar dados da agência</button></div>
          </form>
        </div>
      `;
            const picker = container.querySelector('#wl-color-picker');
            const colorInp = container.querySelector('input[name="brand_color"]');
            picker.addEventListener('input', () => {
                colorInp.value = picker.value;
            });
            colorInp.addEventListener('input', () => {
                if (/^#[0-9a-fA-F]{6}$/.test(colorInp.value)) {
                    picker.value = colorInp.value;
                }
            });
            const key = container.querySelector('#agency-pix-key');
            const name = container.querySelector('#agency-pix-name');
            const city = container.querySelector('#agency-pix-city');
            const pixError = container.querySelector('#agency-pix-error');
            const validatePix = () => {
                const missing = Boolean(key.value.trim() && (!name.value.trim() || !city.value.trim()));
                pixError.textContent = missing ? 'Preencha o nome e a cidade do recebedor para ativar o Pix.' : '';
                return !missing;
            };
            for (const field of [key, name, city]) {
                field.addEventListener('input', validatePix);
                field.addEventListener('blur', validatePix);
            }
            container.querySelector('#form-whitelabel')?.addEventListener('submit', async (ev) => {
                ev.preventDefault();
                if (!validatePix())
                    return;
                const fd = new FormData(ev.currentTarget);
                try {
                    const updated = await apiRequest('PUT', '/api/settings/agency', {
                        trade_name: String(fd.get('trade_name')),
                        legal_name: String(fd.get('legal_name')) || null,
                        cnpj: String(fd.get('cnpj')) || null,
                        cadastur: String(fd.get('cadastur')) || null,
                        email: String(fd.get('email')) || null,
                        phone: String(fd.get('phone')) || null,
                        whatsapp: String(fd.get('whatsapp')) || null,
                        brand_color: String(fd.get('brand_color')),
                        address: String(fd.get('address')) || null,
                        footer_note: String(fd.get('footer_note')) || null,
                        pix_key: key.value.trim() || null,
                        pix_merchant_name: name.value.trim() || null,
                        pix_city: city.value.trim() || null,
                    });
                    applyAgencyBranding(updated);
                    showToast('Branding White-Label atualizado!', 'success');
                    await draw();
                }
                catch (err) {
                    pixError.textContent = err instanceof Error ? err.message : 'Não foi possível salvar os dados da agência.';
                }
            });
        }
        else if (activeTab === 'webhooks') {
            const hooks = await apiRequest('GET', '/api/webhooks');
            container.innerHTML = `
        ${tabsHtml}
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Webhooks & Especificação OpenAPI 3.1</h2>
            <div class="btn-group">
              <button class="btn btn-sm" type="button" id="hook-retry">Reprocessar fila</button>
              <a class="btn btn-sm" href="/api/openapi.json" target="_blank" rel="noopener">Consultar API</a>
            </div>
          </div>
          <form id="form-new-hook" class="form-grid" style="margin-bottom:18px">
            <div class="field"><label>Nome Integração</label><input class="input" name="name" placeholder="Ex: ERP / CRM Externo" required /></div>
            <div class="field"><label>URL Endpoint (http/https)</label><input class="input" name="url" type="url" placeholder="https://api.exemplo.com/webhook" required /></div>
            <div class="field"><label>Segredo HMAC (opcional)</label><input class="input mono" name="secret" placeholder="Auto-gerado se vazio" /></div>
            <div class="field" style="grid-column:1/-1">
              <label>Eventos Assinados</label>
              <div class="btn-group">
                ${WEBHOOK_EVENT_OPTIONS.map((evName) => `<label style="display:inline-flex;align-items:center;gap:4px;font-weight:400"><input type="checkbox" name="events" value="${evName}" checked /> <span class="mono">${evName}</span></label>`).join('')}
              </div>
            </div>
            <div class="field" style="grid-column:1/-1"><button class="btn btn-primary" type="submit">+ Cadastrar Webhook</button></div>
          </form>

          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Nome</th><th>URL / Secret</th><th>Eventos</th><th>Status</th><th>Ações</th></tr></thead>
              <tbody>
                ${hooks.length === 0
                ? '<tr><td colspan="5" class="empty-state">Nenhum webhook cadastrado.</td></tr>'
                : hooks
                    .map((h) => `<tr>
                            <td><strong>${escapeHtml(h.name)}</strong></td>
                            <td><div class="mono">${escapeHtml(h.url)}</div><div class="muted mono" style="font-size:11px">Secret: ${escapeHtml(h.secret_preview)}</div></td>
                            <td>${h.events.map((ev) => `<span class="badge badge-neutral">${escapeHtml(ev)}</span>`).join(' ')}</td>
                            <td>${h.active ? '<span class="badge badge-success">Ativo</span>' : '<span class="badge badge-danger">Inativo</span>'}</td>
                            <td>
                              <div class="btn-group">
                                <button type="button" class="btn btn-sm" data-toggle-hk="${h.id}">${h.active ? 'Pausar' : 'Ativar'}</button>
                                <button type="button" class="btn btn-sm btn-primary" data-test-hk="${h.id}">Testar</button>
                                <button type="button" class="btn btn-sm" data-deliv-hk="${h.id}">Entregas</button>
                                <button type="button" class="btn btn-sm btn-danger" data-del-hk="${h.id}">Excluir</button>
                              </div>
                            </td>
                          </tr>`)
                    .join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
            container.querySelector('#hook-retry')?.addEventListener('click', async (ev) => {
                const button = ev.currentTarget;
                button.disabled = true;
                try {
                    const result = await apiRequest('POST', '/api/webhooks/process-retries', {});
                    showToast(result.processed ? `${result.succeeded} de ${result.processed} entregas concluídas.` : 'Nenhum reenvio está programado para agora.', 'info');
                }
                catch (error) {
                    showToast(error instanceof Error ? error.message : 'Não foi possível reprocessar.', 'error');
                }
                finally {
                    button.disabled = false;
                }
            });
            container.querySelector('#form-new-hook')?.addEventListener('submit', async (ev) => {
                ev.preventDefault();
                const fd = new FormData(ev.currentTarget);
                const events = fd.getAll('events').map((x) => String(x));
                try {
                    const created = await apiRequest('POST', '/api/webhooks', {
                        name: String(fd.get('name')),
                        url: String(fd.get('url')),
                        secret: String(fd.get('secret') ?? '').trim() || undefined,
                        events,
                    });
                    showToast(`Webhook criado! Secret: ${created.secret ?? ''}`, 'success');
                    await draw();
                }
                catch (err) {
                    showToast(err instanceof Error ? err.message : 'Erro ao criar webhook', 'error');
                }
            });
            container.querySelectorAll('[data-toggle-hk]').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    const hid = Number(btn.dataset.toggleHk);
                    const hook = hooks.find((x) => x.id === hid);
                    if (!hook)
                        return;
                    try {
                        await apiRequest('PATCH', `/api/webhooks/${hid}`, { active: hook.active !== 1 });
                        showToast('Webhook atualizado', 'success');
                        await draw();
                    }
                    catch (err) {
                        showToast(err instanceof Error ? err.message : 'Erro ao atualizar webhook', 'error');
                    }
                });
            });
            container.querySelectorAll('[data-test-hk]').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    const hid = Number(btn.dataset.testHk);
                    try {
                        const d = await apiRequest('POST', `/api/webhooks/${hid}/test`, {});
                        showToast(`Teste disparado: ${d.status} (HTTP ${d.http_status ?? 'erro rede'})`, d.status === 'sucesso' ? 'success' : 'error');
                    }
                    catch (err) {
                        showToast(err instanceof Error ? err.message : 'Erro ao testar webhook', 'error');
                    }
                });
            });
            container.querySelectorAll('[data-deliv-hk]').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    const hid = Number(btn.dataset.delivHk);
                    const deliveries = await apiRequest('GET', `/api/webhooks/${hid}/deliveries`);
                    openModal({
                        title: `Entregas do Webhook #${hid}`,
                        bodyHtml: deliveries.length === 0
                            ? '<div class="empty-state">Nenhuma entrega registrada.</div>'
                            : `<div class="table-wrap"><table class="data-table">
                    <thead><tr><th>Evento</th><th>Situação</th><th>HTTP</th><th>Tentativas</th><th>Próximo envio</th><th>Data</th></tr></thead>
                    <tbody>
                      ${deliveries
                                .map((d) => `<tr>
                            <td class="mono">${escapeHtml(d.event_type)}</td>
                            <td>${d.status === 'sucesso' ? 'Entregue' : d.next_retry_at ? 'Na fila' : 'Falhou'}</td>
                            <td class="mono">${d.http_status ?? '-'}</td>
                            <td class="mono">${d.attempt_count}/${d.max_attempts}</td>
                            <td class="mono">${d.next_retry_at ? formatDateTime(d.next_retry_at) : '—'}</td>
                            <td class="mono">${formatDateTime(d.created_at)}</td>
                          </tr>`)
                                .join('')}
                    </tbody>
                  </table></div>`,
                    });
                });
            });
            container.querySelectorAll('[data-del-hk]').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    const hid = Number(btn.dataset.delHk);
                    if (!(await confirmDialog('Excluir este webhook permanentemente?')))
                        return;
                    try {
                        await apiRequest('DELETE', `/api/webhooks/${hid}`);
                        showToast('Webhook excluído', 'info');
                        await draw();
                    }
                    catch (err) {
                        showToast(err instanceof Error ? err.message : 'Erro ao excluir', 'error');
                    }
                });
            });
        }
        else {
            const [users, dbHealth, backups] = await Promise.all([
                apiRequest('GET', '/api/users'),
                isAdmin
                    ? apiRequest('GET', '/api/admin/db/health')
                    : Promise.resolve(null),
                isAdmin ? apiRequest('GET', '/api/admin/db/backups') : Promise.resolve([]),
            ]);
            container.innerHTML = `
        ${tabsHtml}
        ${isAdmin && dbHealth
                ? `<div class="card">
                 <div class="card-header">
                   <h2 class="card-title">Administração & Saúde do Banco SQLite</h2>
                   <div class="btn-group">
                     <button type="button" class="btn btn-sm" id="btn-db-refresh">Atualizar Saúde</button>
                     <button type="button" class="btn btn-sm btn-primary" id="btn-db-backup" ${dbHealth.storage === 'memory' ? 'disabled' : ''}>Gerar backup</button>
                   </div>
                 </div>
                 <div class="kpi-grid">
                   <div class="kpi-card">
                     <div class="kpi-label">Integridade (PRAGMA)</div>
                     <div class="kpi-value ${dbHealth.ok ? 'text-success' : 'text-danger'}">${escapeHtml(dbHealth.integrity)}</div>
                     <div class="kpi-sub">${dbHealth.table_count} tabelas · modo ${escapeHtml(dbHealth.storage)}</div>
                     <div class="kpi-sub ${dbHealth.foreign_key_violations ? 'text-danger' : ''}">Violações de chaves estrangeiras: ${dbHealth.foreign_key_violations}</div>
                   </div>
                   <div class="kpi-card">
                     <div class="kpi-label">Registros Principais</div>
                     <div class="kpi-value mono">${dbHealth.counts.bookings ?? 0}</div>
                     <div class="kpi-sub">${dbHealth.counts.bookings === 1 ? 'Reserva cadastrada' : 'Reservas cadastradas'}</div>
                     <div class="kpi-sub">${dbHealth.counts.customers ?? 0} clientes · ${dbHealth.counts.quotes ?? 0} cotações · ${dbHealth.counts.audit_logs ?? 0} auditorias</div>
                   </div>
                 </div>
                 <h3>Backups disponíveis (${dbHealth.backup_count})</h3>
                 ${backups.length === 0 ? '<p class="muted">Nenhum backup encontrado.</p>' : `
                   <div class="table-wrap"><table class="data-table">
                     <thead><tr><th>Arquivo</th><th>Tamanho</th><th>Criado em</th></tr></thead>
                     <tbody>${backups.map((backup) => `
                       <tr><td class="mono">${escapeHtml(backup.file_name)}</td>
                         <td>${(backup.size_bytes / 1024).toFixed(1)} KB</td>
                         <td>${escapeHtml(formatDateTime(backup.created_at))}</td></tr>
                     `).join('')}</tbody>
                   </table></div>
                 `}
               </div>`
                : ''}
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Equipe, Perfis RBAC & Alçadas</h2>
            ${isAdmin ? '<button class="btn btn-primary" id="btn-new-user">+ Novo Usuário</button>' : ''}
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Nome</th>
                  <th>E-mail</th>
                  <th>Perfil</th>
                  <th class="text-right">Desconto Máx.</th>
                  <th class="text-right">Comissão %</th>
                  <th>Status</th>
                  ${isAdmin ? '<th>Ações</th>' : ''}
                </tr>
              </thead>
              <tbody>
                ${users
                .map((u) => `
                  <tr>
                    <td class="mono">#${u.id}</td>
                    <td><strong>${escapeHtml(u.name)}</strong></td>
                    <td>${escapeHtml(u.email)}</td>
                    <td><span class="badge badge-info">${escapeHtml(u.role)}</span></td>
                    <td class="text-right">${u.max_discount_pct}%</td>
                    <td class="text-right">${u.commission_rate_pct}%</td>
                    <td>
                      ${u.active ? '<span class="badge badge-success">Ativo</span>' : '<span class="badge badge-danger">Inativo</span>'}
                      ${u.must_change_password ? '<span class="badge badge-warning">Troca pendente</span>' : ''}
                    </td>
                    ${isAdmin
                ? `<td>
                             <div class="btn-group">
                               <button class="btn btn-sm" data-edit-user="${u.id}">Editar Alçada</button>
                               <button class="btn btn-sm" data-reset-pass="${u.id}">Resetar Senha</button>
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
            if (isAdmin) {
                container.querySelector('#btn-db-refresh')?.addEventListener('click', () => void draw());
                container.querySelector('#btn-db-backup')?.addEventListener('click', async (event) => {
                    const button = event.currentTarget;
                    button.disabled = true;
                    try {
                        const res = await apiRequest('POST', '/api/admin/db/backup', {});
                        showToast(`Backup criado: ${res.file_name}`, 'success');
                        await draw();
                    }
                    catch (err) {
                        const msg = err instanceof Error ? err.message : 'Erro ao gerar backup';
                        showToast(msg, 'error');
                    }
                    finally {
                        button.disabled = false;
                    }
                });
                container.querySelector('#btn-new-user')?.addEventListener('click', () => {
                    openModal({
                        title: 'Novo Usuário / Agente',
                        bodyHtml: `
              <form id="form-new-user" class="form-grid">
                <div class="field"><label>Nome</label><input class="input" name="name" required /></div>
                <div class="field"><label>E-mail</label><input class="input" name="email" type="email" required /></div>
                <div class="field"><label>Senha temporária (mín. 6)</label><input class="input" name="password" type="password" minlength="6" required /></div>
                <div class="field"><label>Perfil RBAC</label>
                  <select class="input" name="role">
                    <option value="consultor">consultor</option>
                    <option value="operacional">operacional</option>
                    <option value="financeiro">financeiro</option>
                    <option value="gerente">gerente</option>
                    <option value="admin">admin</option>
                  </select>
                </div>
                <div class="field"><label>Desconto Máx. (%)</label><input class="input" name="max_discount_pct" type="number" min="0" max="100" step="0.5" value="5" /></div>
                <div class="field"><label>Comissão (%)</label><input class="input" name="commission_rate_pct" type="number" min="0" max="100" step="0.5" value="12" /></div>
              </form>
            `,
                        footerHtml: `
              <button class="btn" type="button" id="m-cancel">Cancelar</button>
              <button class="btn btn-primary" type="submit" form="form-new-user">Criar Usuário</button>
            `,
                        onMount(box) {
                            box.querySelector('#m-cancel')?.addEventListener('click', closeOverlay);
                            box.querySelector('#form-new-user')?.addEventListener('submit', async (ev) => {
                                ev.preventDefault();
                                const fd = new FormData(ev.currentTarget);
                                try {
                                    await apiRequest('POST', '/api/users', {
                                        name: String(fd.get('name')),
                                        email: String(fd.get('email')),
                                        password: String(fd.get('password')),
                                        must_change_password: true,
                                        role: String(fd.get('role')),
                                        max_discount_pct: Number(fd.get('max_discount_pct')),
                                        commission_rate_pct: Number(fd.get('commission_rate_pct')),
                                    });
                                    closeOverlay();
                                    showToast('Usuário criado com sucesso', 'success');
                                    await draw();
                                }
                                catch (err) {
                                    showToast(err instanceof Error ? err.message : 'Erro ao criar usuário', 'error');
                                }
                            });
                        },
                    });
                });
                container.querySelectorAll('[data-edit-user]').forEach((btn) => {
                    btn.addEventListener('click', () => {
                        const uid = Number(btn.dataset.editUser);
                        const target = users.find((u) => u.id === uid);
                        if (!target)
                            return;
                        openModal({
                            title: `Editar Alçada — ${target.name}`,
                            bodyHtml: `
                <form id="form-edit-user" class="form-grid">
                  <div class="field"><label>Perfil RBAC</label>
                    <select class="input" name="role">
                      ${['admin', 'gerente', 'consultor', 'financeiro', 'operacional']
                                .map((r) => `<option value="${r}" ${target.role === r ? 'selected' : ''}>${r}</option>`)
                                .join('')}
                    </select>
                  </div>
                  <div class="field"><label>Desconto Máx. (%)</label><input class="input" name="max_discount_pct" type="number" min="0" max="100" step="0.5" value="${target.max_discount_pct}" /></div>
                  <div class="field"><label>Comissão (%)</label><input class="input" name="commission_rate_pct" type="number" min="0" max="100" step="0.5" value="${target.commission_rate_pct}" /></div>
                  <div class="field"><label>Status</label>
                    <select class="input" name="active">
                      <option value="1" ${target.active === 1 ? 'selected' : ''}>Ativo</option>
                      <option value="0" ${target.active === 0 ? 'selected' : ''}>Inativo</option>
                    </select>
                  </div>
                </form>
              `,
                            footerHtml: `
                <button class="btn" type="button" id="m-cancel">Cancelar</button>
                <button class="btn btn-primary" type="submit" form="form-edit-user">Salvar</button>
              `,
                            onMount(box) {
                                box.querySelector('#m-cancel')?.addEventListener('click', closeOverlay);
                                box.querySelector('#form-edit-user')?.addEventListener('submit', async (ev) => {
                                    ev.preventDefault();
                                    const fd = new FormData(ev.currentTarget);
                                    try {
                                        await apiRequest('PATCH', `/api/users/${uid}/role`, {
                                            role: String(fd.get('role')),
                                            max_discount_pct: Number(fd.get('max_discount_pct')),
                                            commission_rate_pct: Number(fd.get('commission_rate_pct')),
                                            active: fd.get('active') === '1',
                                        });
                                        closeOverlay();
                                        showToast('Alçada atualizada', 'success');
                                        await draw();
                                    }
                                    catch (err) {
                                        showToast(err instanceof Error ? err.message : 'Erro ao atualizar', 'error');
                                    }
                                });
                            },
                        });
                    });
                });
                container.querySelectorAll('[data-reset-pass]').forEach((btn) => {
                    btn.addEventListener('click', () => {
                        const uid = Number(btn.dataset.resetPass);
                        const target = users.find((u) => u.id === uid);
                        if (!target)
                            return;
                        openModal({
                            title: `Resetar Senha — ${target.name}`,
                            bodyHtml: `
                <p>Defina uma senha provisória (mínimo de 6 caracteres). No próximo login, <strong>${escapeHtml(target.name)}</strong> será obrigado(a) a cadastrar uma nova senha.</p>
                <form id="form-reset-pass" class="form-grid">
                  <div class="field" style="grid-column:1/-1">
                    <label for="rp-temp">Senha temporária (mín. 6 caracteres)</label>
                    <input id="rp-temp" class="input" name="temporary_password" type="password" minlength="6" required />
                  </div>
                </form>
              `,
                            footerHtml: `
                <button class="btn" type="button" id="m-cancel">Cancelar</button>
                <button class="btn btn-primary" type="submit" form="form-reset-pass">Definir senha provisória</button>
              `,
                            onMount(box) {
                                box.querySelector('#m-cancel')?.addEventListener('click', closeOverlay);
                                box.querySelector('#form-reset-pass')?.addEventListener('submit', async (ev) => {
                                    ev.preventDefault();
                                    const fd = new FormData(ev.currentTarget);
                                    try {
                                        await apiRequest('POST', `/api/users/${uid}/reset-password`, {
                                            temporary_password: String(fd.get('temporary_password') ?? ''),
                                        });
                                        closeOverlay();
                                        showToast(`Senha provisória definida para ${target.name}`, 'success');
                                        await draw();
                                    }
                                    catch (err) {
                                        showToast(err instanceof Error ? err.message : 'Erro ao resetar senha', 'error');
                                    }
                                });
                            },
                        });
                    });
                });
            }
        }
        container.querySelectorAll('[data-adm-tab]').forEach((btn) => {
            btn.addEventListener('click', () => {
                activeTab = btn.dataset.admTab;
                void draw();
            });
        });
    };
    await draw();
}
export async function renderAuditPage(container) {
    if (!hasAnyRole(['admin', 'gerente', 'financeiro'])) {
        container.innerHTML = `<div class="alert-banner danger">Acesso restrito a Admin, Gerente ou Financeiro.</div>`;
        return;
    }
    let filterEntity = '';
    let filterAction = '';
    let filterLimit = '100';
    const loadAndDraw = async () => {
        const qs = new URLSearchParams();
        if (filterEntity)
            qs.set('entity_type', filterEntity);
        if (filterAction)
            qs.set('action', filterAction);
        qs.set('limit', filterLimit);
        const rows = await apiRequest('GET', `/api/audit-logs?${qs.toString()}`);
        container.innerHTML = `
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Trilha de Auditoria Imutável (${rows.length})</h2>
        </div>
        <div class="toolbar">
          <div class="toolbar-filters">
            <select id="aud-entity" class="input" style="width:160px">
              <option value="">Todas entidades</option>
              ${['user', 'access_group', 'chat_conversation', 'chat_attachment', 'customer', 'travel_document', 'supplier', 'fx_rate', 'quote', 'booking', 'booking_item', 'receivable', 'payable', 'commission', 'incident', 'package_waitlist', 'package_order']
            .map((e) => `<option value="${e}" ${filterEntity === e ? 'selected' : ''}>${e}</option>`)
            .join('')}
            </select>
            <input id="aud-action" class="input" style="width:210px" placeholder="Ação exata (ex: BOOKING_CANCEL)" value="${escapeHtml(filterAction)}" />
            <select id="aud-limit" class="input" style="width:100px">
              <option value="50" ${filterLimit === '50' ? 'selected' : ''}>50</option>
              <option value="100" ${filterLimit === '100' ? 'selected' : ''}>100</option>
              <option value="250" ${filterLimit === '250' ? 'selected' : ''}>250</option>
            </select>
            <button id="aud-apply" class="btn btn-primary">Filtrar</button>
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>Data/Hora</th>
                <th>Ator</th>
                <th>Ação</th>
                <th>Entidade</th>
                <th>Payload</th>
              </tr>
            </thead>
            <tbody>
              ${rows.length === 0
            ? '<tr><td colspan="6" class="empty-state">Nenhum registro de auditoria encontrado.</td></tr>'
            : rows
                .map((r) => `
                  <tr>
                    <td class="mono">#${r.id}</td>
                    <td class="mono">${escapeHtml(formatDateTime(r.created_at))}</td>
                    <td>${escapeHtml(r.actor_name ?? 'Sistema')} ${r.actor_role ? statusBadge(r.actor_role) : ''}</td>
                    <td><span class="badge badge-neutral">${escapeHtml(r.action)}</span></td>
                    <td class="mono">${escapeHtml(r.entity_type)}:${escapeHtml(r.entity_id)}</td>
                    <td class="mono" style="max-width:360px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(r.after_json ?? r.before_json ?? '')}">
                      ${escapeHtml((r.after_json ?? r.before_json ?? '-').slice(0, 90))}
                    </td>
                  </tr>`)
                .join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
        container.querySelector('#aud-apply')?.addEventListener('click', () => {
            filterEntity = container.querySelector('#aud-entity').value;
            filterAction = container.querySelector('#aud-action').value.trim();
            filterLimit = container.querySelector('#aud-limit').value;
            void loadAndDraw();
        });
    };
    await loadAndDraw();
}
