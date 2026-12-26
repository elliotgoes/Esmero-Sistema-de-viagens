import { apiRequest } from '../api.js';
import { getCurrentUser } from '../state.js';
import { escapeHtml, getCurrentTheme, showToast, toggleTheme } from '../ui.js';

interface AccessGroupRow {
  id: number;
  name: string;
  description: string | null;
  members: Array<{ id: number; name: string }>;
}

export async function renderAccountPage(
  container: HTMLElement,
  actions: {
    openChangePassword: () => void;
    signOut: () => Promise<void>;
    canInstallPwa: () => boolean;
    promptInstallPwa: () => Promise<void>;
  },
): Promise<void> {
  const user = getCurrentUser();
  if (!user) return;

  const groups = await apiRequest<AccessGroupRow[]>('GET', '/api/access-groups').catch(() => []);
  const myGroups = groups.filter((g) => g.members.some((m) => m.id === user.id));
  const notifPerm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';

  const draw = () => {
    const theme = getCurrentTheme();
    const canInstall = actions.canInstallPwa();

    container.innerHTML = `
      <div class="grid-2">
        <section class="card">
          <div class="card-header">
            <h2 class="card-title">Minha Conta & Perfil</h2>
            <span class="badge badge-info">${escapeHtml(user.role)}</span>
          </div>
          <div style="display:grid;gap:10px;margin-bottom:18px">
            <div><span class="muted">Nome:</span> <strong>${escapeHtml(user.name)}</strong></div>
            <div><span class="muted">E-mail corporativo:</span> <span class="mono">${escapeHtml(user.email)}</span></div>
            <div><span class="muted">Alçada máxima de desconto:</span> <strong>${user.max_discount_pct}%</strong></div>
            <div><span class="muted">Taxa de comissão:</span> <strong>${user.commission_rate_pct}%</strong></div>
            <div>
              <span class="muted">Grupos de liberação:</span>
              ${
                myGroups.length === 0
                  ? '<span class="muted">Nenhum grupo vinculado</span>'
                  : myGroups.map((g) => `<span class="badge badge-neutral">${escapeHtml(g.name)}</span>`).join(' ')
              }
            </div>
          </div>
          <div class="btn-group">
            <button type="button" class="btn btn-primary" id="acc-change-pass">Alterar senha</button>
            <button type="button" class="btn btn-danger" id="acc-signout">Sair da conta</button>
          </div>
        </section>

        <section class="card">
          <div class="card-header">
            <h2 class="card-title">Preferências, PWA & Notificações</h2>
          </div>
          <div style="display:grid;gap:14px">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:12px;border-bottom:1px solid var(--border-color)">
              <div>
                <strong>Aparência do sistema</strong>
                <div class="muted" style="font-size:12.5px">Tema atual: ${theme === 'dark' ? 'Escuro' : 'Claro (padrão TeamTalk)'}</div>
              </div>
              <button type="button" class="btn" id="acc-toggle-theme">Alternar para ${theme === 'dark' ? 'Claro' : 'Escuro'}</button>
            </div>

            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:12px;border-bottom:1px solid var(--border-color)">
              <div>
                <strong>Notificações em tempo real</strong>
                <div class="muted" style="font-size:12.5px">
                  ${
                    notifPerm === 'granted'
                      ? 'Notificações do navegador ativadas para novas mensagens e alertas.'
                      : notifPerm === 'denied'
                        ? 'Permissão bloqueada no navegador. Libere nas configurações do site.'
                        : notifPerm === 'unsupported'
                          ? 'Alertas em tempo real ativos dentro do aplicativo.'
                          : 'Receba alertas na área de trabalho e celular quando chegarem mensagens no TeamTalk.'
                  }
                </div>
              </div>
              <button type="button" class="btn btn-primary" id="acc-enable-notif" ${notifPerm === 'unsupported' || notifPerm === 'denied' ? 'disabled' : ''}>
                ${notifPerm === 'granted' ? 'Testar aviso' : 'Ativar avisos'}
              </button>
            </div>

            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
              <div>
                <strong>Aplicativo instalável (PWA)</strong>
                <div class="muted" style="font-size:12.5px">Instale o aplicativo no celular (Android/iPhone) ou desktop para acesso em tela cheia.</div>
              </div>
              <button type="button" class="btn" id="acc-install-pwa" ${canInstall ? '' : 'disabled'}>
                ${canInstall ? 'Instalar app' : 'Pronto no navegador'}
              </button>
            </div>
          </div>
        </section>
      </div>
    `;

    container.querySelector('#acc-change-pass')?.addEventListener('click', () => actions.openChangePassword());
    container.querySelector('#acc-signout')?.addEventListener('click', () => void actions.signOut());
    container.querySelector('#acc-toggle-theme')?.addEventListener('click', () => {
      toggleTheme();
      draw();
    });
    container.querySelector('#acc-enable-notif')?.addEventListener('click', async () => {
      if (typeof Notification === 'undefined') return;
      const perm = await Notification.requestPermission();
      if (perm === 'granted') {
        try {
          await apiRequest('POST', '/api/notifications/push-subscribe', {
            endpoint: `${window.location.origin}/local-push/${user.id}`,
            user_agent: navigator.userAgent.slice(0, 180),
          });
        } catch {
          // Local notification still works.
        }
        new Notification('Painel da Agência · TeamTalk', {
          body: 'Notificações em tempo real ativadas para sua conta.',
          icon: '/icons/icon-192.png',
        });
        showToast('Notificações ativadas!', 'success');
      } else {
        showToast('Permissão de notificação não concedida.', 'info');
      }
    });
    container.querySelector('#acc-install-pwa')?.addEventListener('click', () => void actions.promptInstallPwa());
  };

  draw();
}
