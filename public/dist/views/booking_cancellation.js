import { apiRequest } from '../api.js';
import { closeOverlay, formatMoney, openModal, parseMoneyToCents, showToast } from '../ui.js';
export async function openBookingCancellation(bookingId, refresh) {
    const route = `/api/bookings/${bookingId}`;
    let preview;
    try {
        preview = await apiRequest('GET', route + '/cancel-preview');
    }
    catch (error) {
        showToast(error instanceof Error ? error.message : 'Não foi possível calcular o cancelamento.', 'error');
        return;
    }
    openModal({
        title: 'Revisar cancelamento',
        bodyHtml: `<form id="booking-cancel-form" class="form-grid">
      <div id="booking-cancel-impact" class="impact-preview" aria-live="polite"></div>
      <div class="field"><label for="booking-cancel-reason">Motivo do cancelamento</label>
        <input class="input" id="booking-cancel-reason" name="reason" minlength="5" required /></div>
      <div class="field"><label for="booking-cancel-mode">Como devolver o saldo</label>
        <select class="input" id="booking-cancel-mode" name="refund_mode">
          <option value="credito">Crédito na carteira</option><option value="reembolso">Reembolso financeiro</option>
        </select></div>
      <div class="field"><label for="booking-cancel-penalty">Multa ajustada em reais (opcional)</label>
        <input class="input" id="booking-cancel-penalty" inputmode="decimal"
          pattern="[0-9]+([.,][0-9]{1,2})?|[1-9][0-9]{0,2}([.][0-9]{3})+(,[0-9]{1,2})?" title="Use um valor como 1.500,00" /></div>
    </form>`,
        footerHtml: '<button class="btn" type="button" id="booking-cancel-back">Voltar</button>' +
            '<button class="btn btn-danger" type="submit" form="booking-cancel-form">Confirmar cancelamento</button>',
        onMount(box) {
            const form = box.querySelector('#booking-cancel-form');
            const penalty = box.querySelector('#booking-cancel-penalty');
            const mode = box.querySelector('#booking-cancel-mode');
            const impact = box.querySelector('#booking-cancel-impact');
            const submit = box.querySelector('[form="booking-cancel-form"]');
            const calculate = () => {
                const override = penalty.value && penalty.validity.valid ? parseMoneyToCents(penalty.value) : undefined;
                const amount = override ?? preview.penalty_cents;
                const retained = override === undefined
                    ? preview.retained_from_paid_cents
                    : Math.max(0, Math.min(preview.total_paid_cents - preview.settled_refunds_cents, amount));
                const refundable = override === undefined
                    ? preview.refundable_cents
                    : Math.max(0, preview.total_paid_cents - retained - preview.committed_refunds_cents);
                return { override, amount, retained, refundable };
            };
            const draw = () => {
                const result = calculate();
                impact.innerHTML = `<div><span>Valor recebido</span><strong>${formatMoney(preview.total_paid_cents)}</strong></div>
          <div><span>Multa aplicada</span><strong>${formatMoney(result.amount)}</strong></div>
          <div><span>Retido pela multa</span><strong>${formatMoney(result.retained)}</strong></div>
          <div><span>${mode.value === 'credito' ? 'Crédito ao cliente' : 'Saldo a devolver'}</span><strong>${formatMoney(result.refundable)}</strong></div>
          <div><span>Comissão a cancelar</span><strong>${formatMoney(preview.commission_cancelled_cents)}</strong></div>`;
            };
            draw();
            penalty.addEventListener('input', draw);
            mode.addEventListener('change', draw);
            box.querySelector('#booking-cancel-back')?.addEventListener('click', closeOverlay);
            form.addEventListener('submit', async (event) => {
                event.preventDefault();
                if (submit.disabled)
                    return;
                const reason = String(new FormData(form).get('reason') ?? '').trim();
                if (reason.length < 5) {
                    showToast('Informe um motivo com pelo menos cinco caracteres.', 'error');
                    return;
                }
                const result = calculate();
                submit.disabled = true;
                try {
                    await apiRequest('POST', route + '/cancel', {
                        reason,
                        refund_mode: mode.value,
                        override_penalty_cents: result.override,
                        as_of_date: preview.as_of_date,
                        expected_paid_cents: preview.total_paid_cents,
                        expected_penalty_cents: result.amount,
                        expected_retained_cents: result.retained,
                        expected_refundable_cents: result.refundable,
                        expected_commission_cancelled_cents: preview.commission_cancelled_cents,
                    });
                    closeOverlay();
                    showToast('Reserva cancelada conforme a prévia.', 'success');
                    await refresh();
                }
                catch (error) {
                    showToast(error instanceof Error ? error.message : 'Não foi possível cancelar a reserva.', 'error');
                }
                finally {
                    submit.disabled = false;
                }
            });
        },
    });
}
