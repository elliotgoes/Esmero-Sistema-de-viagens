import type { AgencyApp } from '../app.ts';
import { csvSafeCell } from '../csv.ts';
import { RawHttpResponse } from '../http_transport.ts';
import { assertRole } from '../security.ts';
import type { PaymentMethod } from '../types.ts';
import { FINANCIAL_ROLES, parseIntParam, requireCtx, type AddRoute } from './shared.ts';

export function registerFinanceRoutes(app: AgencyApp, add: AddRoute): void {
  add('POST', '/api/bookings/:id/receivables', (req, p) =>
    app.finance.createReceivablesPlan(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/receivables', (req) => {
    requireCtx(req);
    const bid = req.query.get('booking_id');
    return app.finance.listReceivables({
      booking_id: bid ? parseIntParam(bid, 'booking_id') : undefined,
      status: req.query.get('status') ?? undefined,
    });
  });
  add('GET', '/api/receivables/:id/receipt', (req, p) =>
    app.finance.getReceivableReceipt(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('GET', '/api/receivables/:id/pix', (req, p) =>
    app.finance.getReceivablePix(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/receivables/:id/pay', (req, p) =>
    app.finance.payReceivable(requireCtx(req), parseIntParam(p.id, 'id'), {
      amount_cents:
        typeof req.body.amount_cents === 'number' ? req.body.amount_cents : undefined,
      method: typeof req.body.method === 'string' ? (req.body.method as PaymentMethod) : undefined,
      fee_cents: typeof req.body.fee_cents === 'number' ? req.body.fee_cents : undefined,
      paid_at: typeof req.body.paid_at === 'string' ? req.body.paid_at : undefined,
    }),
  );
  add('POST', '/api/receivables/:id/redeem-voucher', (req, p) =>
    app.finance.redeemGiftVoucherOnReceivable(requireCtx(req), parseIntParam(p.id, 'id'), {
      voucher_code: String(req.body.voucher_code ?? ''),
      amount_cents:
        typeof req.body.amount_cents === 'number' ? req.body.amount_cents : undefined,
    }),
  );
  add('POST', '/api/gift-vouchers', (req) =>
    app.finance.createGiftVoucher(requireCtx(req), req.body as never),
  );
  add('GET', '/api/gift-vouchers', (req) => {
    requireCtx(req);
    const cid = req.query.get('customer_id');
    return app.finance.listGiftVouchers({
      status: req.query.get('status') ?? undefined,
      customer_id: cid ? parseIntParam(cid, 'customer_id') : undefined,
    });
  });
  add('GET', '/api/payables', (req) => {
    assertRole(requireCtx(req).user, FINANCIAL_ROLES);
    const bid = req.query.get('booking_id');
    return app.finance.listPayables({
      booking_id: bid ? parseIntParam(bid, 'booking_id') : undefined,
      status: req.query.get('status') ?? undefined,
    });
  });
  add('POST', '/api/payables/:id/pay', (req, p) =>
    app.finance.payPayable(
      requireCtx(req),
      parseIntParam(p.id, 'id'),
      typeof req.body.paid_at === 'string' ? req.body.paid_at : undefined,
    ),
  );
  add('POST', '/api/finance/mark-overdue', (req) =>
    app.finance.markOverdueAndCheckRisk(
      requireCtx(req),
      typeof req.body.as_of_date === 'string' ? req.body.as_of_date : undefined,
    ),
  );
  add('GET', '/api/finance/cashflow', (req) => {
    assertRole(requireCtx(req).user, FINANCIAL_ROLES);
    return app.finance.getCashflowSummary();
  });
  add('GET', '/api/finance/bank-accounts', (req) => app.banking.listAccounts(requireCtx(req)));
  add('POST', '/api/finance/bank-accounts', (req) => app.banking.createAccount(requireCtx(req), req.body as never));
  add('POST', '/api/finance/bank-statements/import', (req) => app.banking.importStatement(requireCtx(req), req.body as never));
  add('GET', '/api/finance/reconciliation', (req) => {
    const account = req.query.get('bank_account_id');
    return app.banking.listReconciliation(requireCtx(req),
      account ? parseIntParam(account, 'bank_account_id') : undefined,
      req.query.get('status') ?? undefined,
      parseIntParam(req.query.get('page') ?? '1', 'page'));
  });
  add('POST', '/api/finance/reconciliation/:txId/match', (req, p) =>
    app.banking.match(requireCtx(req), parseIntParam(p.txId, 'txId'), req.body as never),
  );
  add('GET', '/api/finance/fiscal-summary', (req) => {
    const data = app.finance.getFiscalSummary(requireCtx(req), req.query.get('month') ?? '');
    if (req.query.get('format') !== 'csv') return data;
    const decimal = (cents: number) => (cents / 100).toFixed(2).replace('.', ',');
    const row = [
      csvSafeCell(data.month, ';'), csvSafeCell(data.basis, ';'),
      decimal(data.gross_revenue_cents), decimal(data.refunds_cents), decimal(data.supplier_transfers_cents),
      decimal(data.intermediation_base_cents),
    ];
    return new RawHttpResponse(
      '\uFEFFmês;regime;receita_bruta;devoluções;repasses;base_intermediação\r\n' + row.join(';'),
      'text/csv; charset=utf-8',
    );
  });
  add('POST', '/api/bookings/:id/commissions/calculate', (req, p) =>
    app.finance.calculateCommission(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('GET', '/api/commissions', (req) => {
    requireCtx(req);
    const cid = req.query.get('consultant_id');
    return app.finance.listCommissions(cid ? parseIntParam(cid, 'consultant_id') : undefined);
  });
  add('POST', '/api/commissions/:id/pay', (req, p) =>
    app.finance.payCommission(requireCtx(req), parseIntParam(p.id, 'id')),
  );
  add('POST', '/api/bookings/:id/cancel', (req, p) =>
    app.finance.cancelBooking(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/bookings/:id/cancel-preview', (req, p) =>
    app.finance.previewCancellation(requireCtx(req), parseIntParam(p.id, 'id'), req.query.get('as_of_date') ?? undefined),
  );
  add('POST', '/api/bookings/:id/refund-requests', (req, p) =>
    app.finance.requestRefund(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/refund-requests', (req) => {
    requireCtx(req);
    const bid = req.query.get('booking_id');
    const cid = req.query.get('customer_id');
    return app.finance.listRefundRequests({
      status: req.query.get('status') ?? undefined,
      booking_id: bid ? parseIntParam(bid, 'booking_id') : undefined,
      customer_id: cid ? parseIntParam(cid, 'customer_id') : undefined,
    });
  });
  add('PATCH', '/api/refund-requests/:id', (req, p) =>
    app.finance.updateRefundRequest(requireCtx(req), parseIntParam(p.id, 'id'), req.body as never),
  );
  add('GET', '/api/reports/refunds', (req) => {
    requireCtx(req);
    return app.finance.getRefundAnalytics();
  });
  add('GET', '/api/bookings/:id/dre', (req, p) => {
    assertRole(requireCtx(req).user, FINANCIAL_ROLES);
    return app.finance.getBookingDre(parseIntParam(p.id, 'id'));
  });
}
