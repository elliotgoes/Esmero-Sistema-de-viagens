/**
 * Baixas de parcelas, uma linha por pagamento. O histórico mora na auditoria porque a mesma parcela
 * pode ser paga em partes; parcela paga sem esse registro entra pelo saldo pago.
 * `from_wallet` marca o uso de crédito da carteira: esse dinheiro já entrou quando o cliente pagou a viagem original.
 */
export const PAYMENTS_SQL = `
  SELECT r.id AS receivable_id, r.customer_id,
         json_extract(a.after_json, '$.paid_now') AS amount_cents,
         COALESCE(json_extract(a.after_json, '$.paid_at'), a.created_at) AS paid_at,
         a.action = 'RECEIVABLE_PAYMENT'
           AND COALESCE(json_extract(a.after_json, '$.method'), r.method) = 'credito_carteira' AS from_wallet
  FROM audit_logs a JOIN receivables r ON r.id = CAST(a.entity_id AS INTEGER)
  WHERE a.entity_type = 'receivable' AND a.action IN ('RECEIVABLE_PAYMENT', 'GIFT_VOUCHER_REDEEM')
  UNION ALL
  SELECT r.id, r.customer_id, r.paid_cents, r.paid_at, r.method = 'credito_carteira'
  FROM receivables r
  WHERE r.paid_cents > 0 AND NOT EXISTS (
    SELECT 1 FROM audit_logs a WHERE a.entity_type = 'receivable' AND a.entity_id = CAST(r.id AS TEXT)
      AND a.action IN ('RECEIVABLE_PAYMENT', 'GIFT_VOUCHER_REDEEM'))`;
