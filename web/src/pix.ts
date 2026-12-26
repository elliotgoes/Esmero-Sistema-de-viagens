import { buildWhatsAppUrl, escapeHtml, formatMoney, showToast } from './ui.js';

export interface PixCharge {
  payload: string;
  qr_svg: string;
  amount_cents: number;
  txid: string;
}

const PIX_QR_SVG = /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 65 65" role="img" aria-label="QR Code Pix" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h65v65H0z"\/><path fill="#000" d="(?:M\d{1,2} \d{1,2}h1v1h-1z){1,3249}"\/><\/svg>$/;

export function pixPanel(pix: PixCharge, phone?: string | null): string {
  const image = PIX_QR_SVG.test(pix.qr_svg) ? 'data:image/svg+xml,' + encodeURIComponent(pix.qr_svg) : '';
  const message = 'Cobrança Pix de ' + formatMoney(pix.amount_cents) + '\nPix Copia e Cola: ' + pix.payload;
  return `<section class="pix-panel" data-pix>
    <div><h3>Pagar com Pix</h3><p class="money"><strong>${formatMoney(pix.amount_cents)}</strong></p>
    <p>${image ? 'Leia o código no aplicativo do seu banco ou copie o código Pix.' : 'Copie o código Pix para pagar no aplicativo do seu banco.'}</p></div>
    ${image ? `<img width="224" height="224" src="${escapeHtml(image)}" alt="QR Code para pagar com Pix" />` : ''}
    <label>Pix Copia e Cola<textarea class="input" data-pix-code readonly rows="3">${escapeHtml(pix.payload)}</textarea></label>
    <div class="btn-group no-print">
      <button class="btn btn-primary" type="button" data-copy-pix>Copiar código Pix</button>
      ${phone ? `<a class="btn" target="_blank" rel="noopener" href="${escapeHtml(buildWhatsAppUrl(phone, message))}">Enviar cobrança no WhatsApp</a>` : ''}
    </div><p class="muted" role="status" data-pix-feedback></p>
  </section>`;
}

export function bindPixPanel(root: HTMLElement): void {
  for (const panel of root.querySelectorAll<HTMLElement>('[data-pix]')) {
    panel.querySelector('[data-copy-pix]')?.addEventListener('click', async () => {
      const input = panel.querySelector<HTMLTextAreaElement>('[data-pix-code]')!;
      const feedback = panel.querySelector<HTMLElement>('[data-pix-feedback]')!;
      try {
        await navigator.clipboard.writeText(input.value);
        feedback.textContent = 'Código Pix copiado.';
        showToast(feedback.textContent, 'success');
      } catch {
        input.focus();
        input.select();
        feedback.textContent = 'Código selecionado. Use a opção Copiar do seu dispositivo.';
      }
    });
  }
}
