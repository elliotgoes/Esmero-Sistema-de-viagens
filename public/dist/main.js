import { apiRequest } from './api.js';
import { openCommandPalette } from './command_palette.js';
import { startRealtimeStream, stopRealtimeStream, subscribeRealtime } from './realtime.js';
import { HashRouter } from './router.js';
import { clearSession, getCurrentUser, getToken, hasAnyRole, setCurrentUser, setSession, } from './state.js';
import { applyAgencyBranding, applyTheme, closeOverlay, escapeHtml, formatDateTime, getCurrentTheme, iconSvg, installFormGuidance, openModal, showToast, toggleTheme, } from './ui.js';
import { renderAccountPage } from './views/account.js';
import { renderAuditPage, renderLoginPage, renderUsersPage } from './views/auth.js';
import { renderBookingDetailPage, renderBookingsListPage } from './views/bookings.js';
import { renderCalendarPage } from './views/calendar.js';
import { renderCatalogPage } from './views/catalog.js';
import { renderCrmPage } from './views/crm.js';
import { renderDashboardPage } from './views/dashboard.js';
import { renderFinancePage } from './views/finance.js';
import { renderOperationsPage } from './views/operations.js';
import { renderPublicProposalPage, renderPublicTrackPage, renderPublicVoucherPage } from './views/public_portal.js';
import { renderQuoteDetailPage, renderQuotesListPage } from './views/quotes.js';
import { renderPublicPackagePage, renderPublicPackagesPage } from './views/storefront.js';
import { renderTeamTalkPage } from './views/teamtalk.js';
const ALL_ROLES = ['admin', 'gerente', 'consultor', 'financeiro', 'operacional'];
const NAV_ITEMS = [
    { section: 'Operação', label: 'Dashboard & Alertas', path: '/dashboard', icon: 'dashboard', roles: ALL_ROLES },
    { label: 'TeamTalk & Inbox', path: '/teamtalk', icon: 'chat', roles: ALL_ROLES },
    { label: 'Agenda Operacional', path: '/calendar', icon: 'calendar', roles: ALL_ROLES },
    { label: 'CRM & Passageiros', path: '/crm', icon: 'crm', roles: ALL_ROLES },
    { label: 'Catálogo & Câmbio', path: '/catalog', icon: 'catalog', roles: ALL_ROLES },
    { label: 'Cotações & Roteiros', path: '/quotes', icon: 'quotes', roles: ['admin', 'gerente', 'consultor', 'operacional'] },
    { label: 'Reservas & Vouchers', path: '/bookings', icon: 'bookings', roles: ALL_ROLES },
    { section: 'Gestão', label: 'Financeiro Duplo', path: '/finance', icon: 'finance', roles: ['admin', 'gerente', 'financeiro'] },
    { label: 'Corporativo & Pós-Venda', path: '/operations', icon: 'corp', roles: ALL_ROLES },
    { section: 'Administração', label: 'Equipe & RBAC', path: '/users', icon: 'admin', roles: ['admin', 'gerente'] },
    { label: 'Auditoria', path: '/audit', icon: 'alerts', roles: ['admin', 'gerente', 'financeiro'] },
];
const router = new HashRouter();
let mountedUserId = null;
let deferredInstallPrompt = null;
let accountMenuCloseFn = null;
window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();
    deferredInstallPrompt = ev;
});
async function promptInstallPwa() {
    if (!deferredInstallPrompt) {
        showToast('Use o menu do navegador ("Adicionar à tela inicial") para instalar o app.', 'info');
        return;
    }
    await deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice;
    if (choice.outcome === 'accepted') {
        showToast('Aplicativo instalado com sucesso!', 'success');
    }
    deferredInstallPrompt = null;
}
async function refreshUnreadBadges() {
    if (!getToken() || !getCurrentUser() || getCurrentUser()?.must_change_password)
        return;
    try {
        const data = await apiRequest('GET', '/api/notifications?limit=10');
        const notifBadge = document.getElementById('notif-badge');
        if (notifBadge) {
            notifBadge.textContent = data.unread_count > 99 ? '99+' : String(data.unread_count);
            notifBadge.hidden = data.unread_count === 0;
        }
        const navChatBadge = document.getElementById('nav-chat-badge');
        if (navChatBadge) {
            navChatBadge.textContent = data.unread_chat_count > 99 ? '99+' : String(data.unread_chat_count);
            navChatBadge.hidden = data.unread_chat_count === 0;
        }
        const mobileChatBadge = document.getElementById('mobile-chat-badge');
        if (mobileChatBadge) {
            mobileChatBadge.textContent = data.unread_chat_count > 99 ? '99+' : String(data.unread_chat_count);
            mobileChatBadge.hidden = data.unread_chat_count === 0;
        }
    }
    catch {
        // Silent badge refresh failure.
    }
}
async function openNotificationsModal() {
    try {
        const data = await apiRequest('GET', '/api/notifications?limit=30');
        openModal({
            title: `Notificações (${data.unread_count} não lidas)`,
            drawer: true,
            bodyHtml: data.items.length === 0
                ? '<div class="empty-state">Nenhuma notificação ainda. Novas mensagens e convites do TeamTalk aparecerão aqui em tempo real.</div>'
                : `<div style="display:grid;gap:10px">
               ${data.items
                    .map((n) => `
                     <div class="card" style="margin:0;padding:12px;border-left:4px solid ${n.read ? 'var(--border-color)' : 'var(--brand-primary)'}">
                       <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                         <strong>${escapeHtml(n.title)}</strong>
                         <span class="mono muted" style="font-size:11px">${escapeHtml(formatDateTime(n.created_at))}</span>
                       </div>
                       <p style="margin:6px 0 8px;font-size:13px">${escapeHtml(n.body)}</p>
                       <div class="btn-group">
                         ${n.link_hash ? `<a class="btn btn-sm btn-primary" href="${escapeHtml(n.link_hash)}" data-notif-open="${n.id}">Abrir</a>` : ''}
                         ${!n.read ? `<button type="button" class="btn btn-sm" data-notif-read="${n.id}">Marcar lida</button>` : '<span class="muted" style="font-size:11.5px">Lida</span>'}
                       </div>
                     </div>
                   `)
                    .join('')}
             </div>`,
            footerHtml: `
        <button type="button" class="btn" id="notif-mark-all">Marcar todas como lidas</button>
        <button type="button" class="btn btn-primary" id="notif-close">Fechar</button>
      `,
            onMount(box) {
                box.querySelector('#notif-close')?.addEventListener('click', closeOverlay);
                box.querySelector('#notif-mark-all')?.addEventListener('click', async () => {
                    await apiRequest('POST', '/api/notifications/read', {});
                    await refreshUnreadBadges();
                    closeOverlay();
                    showToast('Notificações marcadas como lidas', 'success');
                });
                box.querySelectorAll('[data-notif-read]').forEach((btn) => {
                    btn.addEventListener('click', async () => {
                        const nid = Number(btn.dataset.notifRead);
                        await apiRequest('POST', '/api/notifications/read', { notification_id: nid });
                        await refreshUnreadBadges();
                        await openNotificationsModal();
                    });
                });
                box.querySelectorAll('[data-notif-open]').forEach((link) => {
                    link.addEventListener('click', () => {
                        const nid = Number(link.dataset.notifOpen);
                        void apiRequest('POST', '/api/notifications/read', { notification_id: nid }).then(() => refreshUnreadBadges());
                        closeOverlay();
                    });
                });
            },
        });
    }
    catch (err) {
        showToast(err instanceof Error ? err.message : 'Erro ao carregar notificações', 'error');
    }
}
function openChangePasswordModal(required = false) {
    openModal({
        title: required ? 'Troca obrigatória de senha' : 'Alterar Própria Senha',
        dismissible: !required,
        bodyHtml: `
      ${required ? '<p>Defina uma nova senha para acessar o sistema.</p>' : ''}
      <form id="form-change-pass" class="form-grid">
        <div class="field" style="grid-column:1/-1">
          <label for="cp-current">Senha Atual</label>
          <input id="cp-current" class="input" name="current_password" type="password" autocomplete="current-password" required />
        </div>
        <div class="field">
          <label for="cp-new">Nova Senha (mín. 8 caracteres)</label>
          <input id="cp-new" class="input" name="new_password" type="password" minlength="8" autocomplete="new-password" required />
        </div>
        <div class="field">
          <label for="cp-confirm">Confirmar Nova Senha</label>
          <input id="cp-confirm" class="input" name="confirm_password" type="password" minlength="8" autocomplete="new-password" required />
        </div>
      </form>
    `,
        footerHtml: `
      <button class="btn" type="button" id="m-c">${required ? 'Sair' : 'Cancelar'}</button>
      <button class="btn btn-primary" type="submit" form="form-change-pass">Atualizar Senha</button>
    `,
        onMount(box) {
            box.querySelector('[name="current_password"]')?.focus();
            box.querySelector('#m-c')?.addEventListener('click', () => {
                if (required)
                    void signOut();
                else
                    closeOverlay();
            });
            box.querySelector('#form-change-pass')?.addEventListener('submit', async (ev) => {
                ev.preventDefault();
                const fd = new FormData(ev.currentTarget);
                const currentPassword = String(fd.get('current_password') ?? '');
                const newPassword = String(fd.get('new_password') ?? '');
                const confirmPassword = String(fd.get('confirm_password') ?? '');
                if (newPassword !== confirmPassword) {
                    showToast('Confirmação de senha não confere', 'error');
                    return;
                }
                try {
                    const result = await apiRequest('PATCH', '/api/auth/password', {
                        current_password: currentPassword,
                        new_password: newPassword,
                    });
                    const user = getCurrentUser();
                    if (user && result.token)
                        setSession(result.token, { ...user, must_change_password: false });
                    closeOverlay();
                    showToast('Senha alterada com sucesso!', 'success');
                    if (required) {
                        startRealtimeStream();
                        await router.resolve();
                    }
                }
                catch (err) {
                    showToast(err instanceof Error ? err.message : 'Erro ao alterar senha', 'error');
                }
            });
        },
    });
}
async function signOut() {
    stopRealtimeStream();
    accountMenuCloseFn?.();
    try {
        await apiRequest('POST', '/api/auth/logout', {});
    }
    catch {
        // Local session cleanup also applies when the token is expired.
    }
    finally {
        mountedUserId = null;
        clearSession();
        closeOverlay();
        document.title = 'Esmero — Agências de Viagens';
        router.navigate('/login');
    }
}
function renderShell(activePath, title, flush = false) {
    const root = document.getElementById('app');
    const user = getCurrentUser();
    if (!root || !user)
        return null;
    document.title = `${title} | Esmero — Agências de Viagens`;
    const existingContent = root.querySelector('#page-content');
    if (existingContent && mountedUserId === user.id) {
        const titleEl = root.querySelector('.topbar-title');
        if (titleEl)
            titleEl.textContent = title;
        existingContent.classList.toggle('page-content-flush', flush);
        root.querySelectorAll('[data-nav]').forEach((btn) => {
            const target = btn.dataset.nav ?? '';
            const active = activePath === target || activePath.startsWith(`${target}/`);
            btn.classList.toggle('active', active);
            if (active)
                btn.setAttribute('aria-current', 'page');
            else
                btn.removeAttribute('aria-current');
        });
        root.querySelector('#sidebar')?.classList.remove('open');
        root.querySelector('#sidebar-backdrop')?.classList.remove('open');
        accountMenuCloseFn?.();
        return existingContent;
    }
    mountedUserId = user.id;
    let currentSection = '';
    const navHtml = NAV_ITEMS.filter((item) => hasAnyRole(item.roles))
        .map((item) => {
        let sectionHtml = '';
        if (item.section && item.section !== currentSection) {
            currentSection = item.section;
            sectionHtml = `<div class="nav-section">${escapeHtml(item.section)}</div>`;
        }
        const isActive = activePath === item.path || activePath.startsWith(`${item.path}/`);
        const chatBadge = item.path === '/teamtalk' ? '<span class="nav-badge" id="nav-chat-badge" hidden>0</span>' : '';
        return `${sectionHtml}<button type="button" class="nav-item ${isActive ? 'active' : ''}" data-nav="${item.path}" ${isActive ? 'aria-current="page"' : ''}>${iconSvg(item.icon)}<span>${escapeHtml(item.label)}</span>${chatBadge}</button>`;
    })
        .join('');
    const canAdmin = hasAnyRole(['admin', 'gerente']);
    const firstName = user.name.trim().split(/\s+/)[0] ?? user.name;
    root.innerHTML = `
    <a href="#page-content" class="skip-link visually-hidden">Pular para o conteúdo principal</a>
    <div class="shell">
      <aside class="sidebar" id="sidebar" aria-label="Menu principal">
        <div class="sidebar-brand">
          <span class="sidebar-brand-mark" aria-hidden="true">${iconSvg('bookings')}</span>
          <span id="sidebar-brand-name">Esmero</span>
        </div>
        <nav class="sidebar-nav" aria-label="Navegação principal">${navHtml}</nav>
        <div class="sidebar-footer">
          <div>${escapeHtml(user.name)}</div>
          <div class="mono">Alçada desc: ${user.max_discount_pct}%</div>
        </div>
      </aside>
      <div class="sidebar-backdrop" id="sidebar-backdrop"></div>
      <div class="main-area">
        <header class="topbar">
          <div class="topbar-left">
            <button type="button" class="menu-toggle" id="menu-toggle" aria-label="Abrir menu lateral">${iconSvg('menu')}</button>
            <h1 class="topbar-title">${escapeHtml(title)}</h1>
          </div>
          <div class="topbar-user">
            <button type="button" class="btn-topbar" id="btn-cmdk" aria-label="Busca global (Ctrl+K)">
              ${iconSvg('search')}<span>Buscar</span>
            </button>
            <button type="button" class="btn-topbar" id="btn-notif" aria-label="Notificações">
              ${iconSvg('alerts')}<span class="btn-label">Avisos</span><span class="topbar-count" id="notif-badge" hidden>0</span>
            </button>
            <div class="account-menu-wrap">
              <button type="button" class="btn-topbar" id="account-trigger" aria-haspopup="menu" aria-expanded="false">
                ${iconSvg('account')}<span>${escapeHtml(firstName)}</span><span class="account-caret" aria-hidden="true"></span>
              </button>
              <div id="account-menu" class="account-popover" role="menu" aria-labelledby="account-trigger" hidden>
                <div class="account-popover-head">
                  <span class="account-popover-name">${escapeHtml(user.name)}</span>
                  <span class="account-popover-email">${escapeHtml(user.email)} · ${escapeHtml(user.role)}</span>
                </div>
                <div class="account-menu-list">
                  <button type="button" role="menuitem" class="account-menu-item" id="acct-profile">Minha Conta & Perfil</button>
                  <button type="button" role="menuitem" class="account-menu-item" id="acct-teamtalk">TeamTalk & Inbox</button>
                  <button type="button" role="menuitem" class="account-menu-item" id="acct-pass">Alterar Senha</button>
                  <button type="button" role="menuitem" class="account-menu-item" id="acct-theme">${getCurrentTheme() === 'dark' ? 'Usar Tema Claro' : 'Usar Tema Escuro'}</button>
                  <button type="button" role="menuitem" class="account-menu-item" id="acct-pwa">Instalar Aplicativo (PWA)</button>
                  ${canAdmin ? '<button type="button" role="menuitem" class="account-menu-item" id="acct-admin">Administração & Grupos</button>' : ''}
                  <button type="button" role="menuitem" class="account-menu-item danger" id="acct-logout">Sair</button>
                </div>
              </div>
            </div>
          </div>
        </header>
        <main class="page-content ${flush ? 'page-content-flush' : ''}" id="page-content" tabindex="-1"></main>
      </div>
    </div>
    <nav class="mobile-bottom-nav" aria-label="Atalhos rápidos">
      <button type="button" class="mobile-nav-btn ${activePath === '/dashboard' ? 'active' : ''}" data-nav="/dashboard">
        ${iconSvg('dashboard')}<span>Painel</span>
      </button>
      <button type="button" class="mobile-nav-btn ${activePath.startsWith('/teamtalk') ? 'active' : ''}" data-nav="/teamtalk">
        ${iconSvg('chat')}<span>Conversas</span><span class="mobile-nav-badge" id="mobile-chat-badge" hidden>0</span>
      </button>
      <button type="button" class="mobile-nav-btn ${activePath.startsWith('/quotes') ? 'active' : ''}" data-nav="/quotes">
        ${iconSvg('quotes')}<span>Cotações</span>
      </button>
      <button type="button" class="mobile-nav-btn ${activePath.startsWith('/bookings') ? 'active' : ''}" data-nav="/bookings">
        ${iconSvg('bookings')}<span>Reservas</span>
      </button>
      <button type="button" class="mobile-nav-btn" id="mobile-menu-open">
        ${iconSvg('menu')}<span>Menu</span>
      </button>
    </nav>
  `;
    void apiRequest('GET', '/api/public/agency')
        .then((settings) => applyAgencyBranding(settings))
        .catch(() => { });
    const sidebar = root.querySelector('#sidebar');
    const backdrop = root.querySelector('#sidebar-backdrop');
    const toggleSidebar = (open) => {
        const next = open ?? !sidebar?.classList.contains('open');
        sidebar?.classList.toggle('open', next);
        backdrop?.classList.toggle('open', next);
    };
    root.querySelector('#menu-toggle')?.addEventListener('click', () => toggleSidebar());
    root.querySelector('#mobile-menu-open')?.addEventListener('click', () => toggleSidebar(true));
    backdrop?.addEventListener('click', () => toggleSidebar(false));
    root.querySelectorAll('[data-nav]').forEach((btn) => {
        btn.addEventListener('click', () => {
            toggleSidebar(false);
            const target = btn.dataset.nav;
            if (target)
                router.navigate(target);
        });
    });
    root.querySelector('#btn-cmdk')?.addEventListener('click', () => openCommandPalette(router));
    root.querySelector('#btn-notif')?.addEventListener('click', () => void openNotificationsModal());
    // Menu Conta estilo TeamTalk com posicionamento seguro e teclado (Arrow/Home/End/Esc)
    const trigger = root.querySelector('#account-trigger');
    const menu = root.querySelector('#account-menu');
    const getMenuItems = () => menu ? Array.from(menu.querySelectorAll('[role="menuitem"]')) : [];
    const closeMenu = (restoreFocus = false) => {
        if (!menu || !trigger || menu.hidden)
            return;
        menu.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
        if (restoreFocus)
            trigger.focus();
    };
    accountMenuCloseFn = () => closeMenu(false);
    const openMenu = (focusFirst = false) => {
        if (!menu || !trigger)
            return;
        menu.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        const rect = trigger.getBoundingClientRect();
        const menuWidth = Math.min(260, window.innerWidth - 24);
        const left = Math.max(12, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 12));
        menu.style.top = `${Math.round(rect.bottom + 6)}px`;
        menu.style.left = `${Math.round(left)}px`;
        if (focusFirst)
            getMenuItems()[0]?.focus();
    };
    trigger?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (menu?.hidden)
            openMenu(false);
        else
            closeMenu(false);
    });
    trigger?.addEventListener('keydown', (ev) => {
        if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            openMenu(true);
        }
    });
    menu?.addEventListener('keydown', (ev) => {
        const items = getMenuItems();
        const idx = items.indexOf(document.activeElement);
        if (ev.key === 'Escape') {
            ev.preventDefault();
            closeMenu(true);
        }
        else if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            items[(idx + 1 + items.length) % items.length]?.focus();
        }
        else if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            items[(idx - 1 + items.length) % items.length]?.focus();
        }
        else if (ev.key === 'Home') {
            ev.preventDefault();
            items[0]?.focus();
        }
        else if (ev.key === 'End') {
            ev.preventDefault();
            items[items.length - 1]?.focus();
        }
        else if (ev.key === 'Tab') {
            closeMenu(false);
        }
    });
    document.addEventListener('click', (ev) => {
        if (!menu || menu.hidden)
            return;
        if (ev.target instanceof Node && !menu.contains(ev.target) && !trigger?.contains(ev.target)) {
            closeMenu(false);
        }
    });
    document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && menu && !menu.hidden) {
            ev.preventDefault();
            closeMenu(true);
        }
    });
    root.querySelector('#acct-profile')?.addEventListener('click', () => {
        closeMenu(false);
        router.navigate('/account');
    });
    root.querySelector('#acct-teamtalk')?.addEventListener('click', () => {
        closeMenu(false);
        router.navigate('/teamtalk');
    });
    root.querySelector('#acct-pass')?.addEventListener('click', () => {
        closeMenu(false);
        openChangePasswordModal(false);
    });
    const themeBtn = root.querySelector('#acct-theme');
    themeBtn?.addEventListener('click', () => {
        const next = toggleTheme();
        themeBtn.textContent = next === 'dark' ? 'Usar Tema Claro' : 'Usar Tema Escuro';
    });
    root.querySelector('#acct-pwa')?.addEventListener('click', () => {
        closeMenu(false);
        void promptInstallPwa();
    });
    root.querySelector('#acct-admin')?.addEventListener('click', () => {
        closeMenu(false);
        router.navigate('/users');
    });
    root.querySelector('#acct-logout')?.addEventListener('click', () => {
        void signOut();
    });
    startRealtimeStream();
    void refreshUnreadBadges();
    return root.querySelector('#page-content');
}
function protect(title, roles, renderFn, options = {}) {
    return async (params) => {
        if (!getToken() || !getCurrentUser()) {
            mountedUserId = null;
            stopRealtimeStream();
            router.navigate('/login');
            return;
        }
        if (getCurrentUser()?.must_change_password) {
            mountedUserId = null;
            document.getElementById('app')?.replaceChildren();
            openChangePasswordModal(true);
            return;
        }
        const cleanPath = (router.currentPath().split('?')[0] ?? '/dashboard');
        const container = renderShell(cleanPath, title, options.flush === true);
        if (!container)
            return;
        if (!hasAnyRole(roles)) {
            container.innerHTML = `
        <div class="card">
          <div class="card-header"><h2 class="card-title">Acesso Negado (403)</h2></div>
          <div class="alert-banner danger">
            Perfil <strong>${escapeHtml(getCurrentUser()?.role ?? '')}</strong> não autorizado para <strong>${escapeHtml(title)}</strong>.
          </div>
          <button type="button" class="btn btn-primary" id="btn-denied-dash">Voltar ao Dashboard</button>
        </div>
      `;
            container.querySelector('#btn-denied-dash')?.addEventListener('click', () => router.navigate('/dashboard'));
            return;
        }
        try {
            await renderFn(container, params);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'Erro ao carregar tela';
            container.innerHTML = `<div class="alert-banner danger">${escapeHtml(msg)}</div>`;
        }
    };
}
router.register('/login', async () => {
    mountedUserId = null;
    stopRealtimeStream();
    closeOverlay();
    document.title = 'Esmero — Agências de Viagens';
    const root = document.getElementById('app');
    if (root)
        await renderLoginPage(root, router);
});
router.register('/public/proposal/:token', async (p) => {
    mountedUserId = null;
    closeOverlay();
    const root = document.getElementById('app');
    if (root)
        await renderPublicProposalPage(root, String(p.token ?? ''));
});
router.register('/public/voucher/:token', async (p) => {
    mountedUserId = null;
    closeOverlay();
    const root = document.getElementById('app');
    if (root)
        await renderPublicVoucherPage(root, String(p.token ?? ''));
});
router.register('/public/track', () => {
    mountedUserId = null;
    closeOverlay();
    const root = document.getElementById('app');
    if (root)
        renderPublicTrackPage(root);
});
router.register('/public/packages', async () => {
    mountedUserId = null;
    closeOverlay();
    const root = document.getElementById('app');
    if (root)
        await renderPublicPackagesPage(root);
});
router.register('/public/packages/:id', async (p) => {
    mountedUserId = null;
    closeOverlay();
    const root = document.getElementById('app');
    if (root)
        await renderPublicPackagePage(root, String(p.id ?? ''));
});
router.register('/dashboard', protect('Dashboard Executivo & Alertas', ALL_ROLES, (c) => renderDashboardPage(c, router)));
router.register('/teamtalk', protect('TeamTalk & Inbox', ALL_ROLES, (c) => renderTeamTalkPage(c, router, () => void refreshUnreadBadges()), { flush: true }));
router.register('/account', protect('Minha Conta & Preferências', ALL_ROLES, (c) => renderAccountPage(c, {
    openChangePassword: () => openChangePasswordModal(false),
    signOut,
    canInstallPwa: () => deferredInstallPrompt !== null,
    promptInstallPwa,
})));
router.register('/calendar', protect('Agenda Operacional & Financeira', ALL_ROLES, (c) => renderCalendarPage(c, router)));
router.register('/crm', protect('CRM 360º & Passageiros', ALL_ROLES, (c) => renderCrmPage(c)));
router.register('/catalog', protect('Fornecedores, Câmbio & Catálogo', ALL_ROLES, (c) => renderCatalogPage(c)));
router.register('/catalog/orders', protect('Pedidos da Vitrine', ['admin', 'gerente', 'consultor'], (c) => renderCatalogPage(c, 'orders')));
router.register('/quotes', protect('Cotações & Roteiros', ['admin', 'gerente', 'consultor', 'operacional'], (c) => renderQuotesListPage(c, router)));
router.register('/quotes/:id', protect('Workspace da Cotação', ['admin', 'gerente', 'consultor', 'operacional'], (c, p) => renderQuoteDetailPage(c, Number(p.id), router)));
router.register('/bookings', protect('Reservas & Operação', ALL_ROLES, (c) => renderBookingsListPage(c, router)));
router.register('/bookings/:id', protect('Detalhe da Reserva', ALL_ROLES, (c, p) => renderBookingDetailPage(c, Number(p.id), router)));
router.register('/finance', protect('Financeiro Duplo & DRE', ['admin', 'gerente', 'financeiro'], (c) => renderFinancePage(c, router)));
router.register('/operations', protect('Corporativo, Ocorrências & NPS', ALL_ROLES, (c) => renderOperationsPage(c, router)));
router.register('/users', protect('Equipe & Perfis RBAC', ['admin', 'gerente'], (c) => renderUsersPage(c)));
router.register('/audit', protect('Trilha de Auditoria', ['admin', 'gerente', 'financeiro'], (c) => renderAuditPage(c)));
subscribeRealtime((ev) => {
    if (ev.type === 'message.created' || ev.type === 'conversation.read' || ev.type === 'notification.created') {
        void refreshUnreadBadges();
    }
    if (ev.type === 'notification.created' && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const title = typeof ev.payload.title === 'string' ? ev.payload.title : 'TeamTalk · Esmero';
        const body = typeof ev.payload.body === 'string' ? ev.payload.body : '';
        const linkHash = typeof ev.payload.link_hash === 'string' ? ev.payload.link_hash : '#/teamtalk';
        if (document.hidden || !router.currentPath().startsWith('/teamtalk')) {
            try {
                const n = new Notification(title, { body, icon: '/icons/icon-192.png' });
                n.onclick = () => {
                    window.focus();
                    window.location.hash = linkHash;
                };
            }
            catch {
                // Ignore browser notification restrictions.
            }
        }
    }
});
window.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
        const path = router.currentPath().split('?')[0] ?? '';
        const user = getCurrentUser();
        if (getToken() && user && !user.must_change_password && !path.startsWith('/public/') && path !== '/login') {
            ev.preventDefault();
            openCommandPalette(router);
        }
    }
});
async function bootstrap() {
    installFormGuidance();
    applyTheme(getCurrentTheme());
    if ('serviceWorker' in navigator) {
        void navigator.serviceWorker.register('/sw.js').catch(() => { });
        navigator.serviceWorker.addEventListener('message', (ev) => {
            const msg = ev.data;
            if (msg?.type === 'app:navigate' && msg.hash) {
                window.location.hash = msg.hash;
            }
        });
    }
    router.start();
    const initialPath = router.currentPath().split('?')[0] ?? '';
    if (initialPath.startsWith('/public/')) {
        await router.resolve();
        return;
    }
    if (getToken()) {
        try {
            const me = await apiRequest('GET', '/api/auth/me');
            setCurrentUser(me);
        }
        catch {
            clearSession();
        }
    }
    if (!getToken() || !getCurrentUser()) {
        router.navigate('/login');
    }
    else {
        if (!window.location.hash || window.location.hash === '#/login') {
            router.navigate('/dashboard');
        }
        else {
            await router.resolve();
        }
    }
}
void bootstrap();
