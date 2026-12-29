# API REST e webhooks

[Início](../README.md) · [Autenticação](#autenticação) · [Rotas frequentes](#rotas-frequentes) · [Pacotes e pedidos](#pacotes-e-pedidos) · [Webhooks](#webhooks)

Com o [servidor local em execução](../README.md#iniciar-localmente), consulte a [saúde da API](http://127.0.0.1:3333/api/health) e a [especificação OpenAPI 3.1](http://127.0.0.1:3333/api/openapi.json). O servidor gera a especificação com base nas rotas registradas. Para conferir os campos de entrada, consulte os [serviços](../src/modules/) e os [exemplos nos testes](../tests/).

## Autenticação

Use uma conta cadastrada. Se estiver configurando a agência, consulte o [primeiro acesso](INSTALACAO.md#primeiro-acesso). Envie o token no cabeçalho `Authorization` no formato `Bearer <token>`. A validade padrão é de 24 horas.

O exemplo em PowerShell solicita as credenciais, consulta o perfil e encerra a sessão.

```powershell
$base = 'http://127.0.0.1:3333'
$credencial = Get-Credential -Message 'E-mail e senha do painel'
$body = @{ email = $credencial.UserName; password = $credencial.GetNetworkCredential().Password } | ConvertTo-Json
$login = Invoke-RestMethod "$base/api/auth/login" -Method Post -ContentType 'application/json' -Body $body
$headers = @{ Authorization = "Bearer $($login.data.token)" }
$perfil = Invoke-RestMethod "$base/api/auth/me" -Headers $headers
$perfil.data.role
Invoke-RestMethod "$base/api/auth/logout" -Method Post -Headers $headers
```

Nas rotas JSON de negócio, o resultado fica em `data` quando `ok` é verdadeiro. Em caso de falha, leia o status HTTP, `error.code` e `error.message`. OpenAPI, calendário e exportações CSV têm formatos próprios.

## Rotas frequentes

Substitua `:id` pelo identificador do recurso e `:token` pelo token do link. Valores terminados em `_cents` são inteiros em centavos. Use `AAAA-MM-DD` nos campos de data de viagem.

| Operação | Método e caminho | Entrada ou resultado |
| --- | --- | --- |
| Aplicar cupom | `POST /api/quotes/:id/apply-promo` | `{"code":"FERIAS"}` |
| Cobrar via Pix | `GET /api/receivables/:id/pix` | Código Copia e Cola, SVG, saldo em centavos e identificador da cobrança. |
| Contas bancárias | `GET /api/finance/bank-accounts` e `POST /api/finance/bank-accounts` | Lista saldos conciliados ou cadastra conta com saldo inicial. |
| Importar extrato | `POST /api/finance/bank-statements/import` | `bank_account_id`, `content` e formato opcional `ofx` ou `csv`. |
| Conciliar lançamento | `GET /api/finance/reconciliation` e `POST /api/finance/reconciliation/:txId/match` | Consulta sugestões e registra a baixa ou marca como ignorado. |
| Resumo fiscal | `GET /api/finance/fiscal-summary?month=AAAA-MM` | Receita recebida, reembolsos pagos (`refunds_cents`), repasses pagos e base operacional em centavos. |
| Prévia de cancelamento | `GET /api/bookings/:id/cancel-preview` | Mostra multa, saldo a devolver e comissão afetada. |
| Cancelar reserva | `POST /api/bookings/:id/cancel` | Envie `reason` e `refund_mode` (`credito` ou `reembolso`). Os campos de conferência da prévia são opcionais e estão descritos abaixo. |
| Duplicar cotação | `POST /api/quotes/:id/duplicate` | Aceita `customer_id`, `title`, `departure_date` e `return_date`. |
| Criar link | `POST /api/quotes/:id/share-link` ou `POST /api/bookings/:id/share-link` | `{"expires_in_days":7}`. Pode reutilizar o link ativo. Use `force_new` para gerar outro. O voucher só pode ser compartilhado a partir da confirmação da reserva e até seu eventual cancelamento. |
| Revogar link | `DELETE /api/share-links/:token` | Encerra o acesso por esse token. |
| Verificar embarque | `GET /api/bookings/:id/readiness` | `ready`, `blockers`, `warnings` e `traveler_checks`. |
| Rastrear sem login | `POST /api/public/track-booking` | `booking_code` e `verification`. O objeto `checklist` contém `ready`, `pending_count` e `warning_count`. |
| Baixar calendário | `GET /api/bookings/:id/calendar.ics` ou `GET /api/public/vouchers/:token/calendar.ics` | Arquivo iCalendar em UTF-8. |
| Resgatar vale | `POST /api/receivables/:id/redeem-voucher` | `voucher_code` e, opcionalmente, `amount_cents`. |
| Solicitar devolução | `POST /api/bookings/:id/refund-requests` | `{"amount_cents":5000,"reason":"Alteração de serviço","refund_mode":"reembolso"}`. Também aceita `credito`. |
| Atualizar pedido | `PATCH /api/refund-requests/:id` | `status` e, opcionalmente, `resolution_notes`. Consulte os totais em `GET /api/reports/refunds`. |

### Conferir o cancelamento

Envie os valores que a equipe conferiu na prévia. Se algum valor informado tiver mudado, o servidor responde com 409 e mantém a reserva intacta. Consulte a prévia novamente antes de confirmar. Se ajustar a multa com `override_penalty_cents`, use a multa ajustada e os valores recalculados de retenção e devolução.

| Valor da prévia | Campo no cancelamento |
| --- | --- |
| `total_paid_cents` | `expected_paid_cents` |
| `penalty_cents` | `expected_penalty_cents` |
| `retained_from_paid_cents` | `expected_retained_cents` |
| `refundable_cents` | `expected_refundable_cents` |
| `commission_cancelled_cents` | `expected_commission_cancelled_cents` |

## Pacotes e pedidos

A [vitrine de pacotes](OPERACAO.md#vitrine-de-pacotes) recebe pedidos pelo portal público. A equipe atende esses pedidos nas rotas autenticadas de `/api/package-orders`.

| Ação | Rota |
| --- | --- |
| Consultar vitrine e detalhe | `GET /api/public/packages` e `GET /api/public/packages/:id` |
| Enviar pedido | `POST /api/public/packages/:id/order` |
| Consultar ou filtrar pedidos | `GET /api/package-orders` com `status` e `package_id` opcionais |
| Iniciar atendimento ou cancelar | `PATCH /api/package-orders/:id/status` |
| Converter em reserva | `POST /api/package-orders/:id/convert` |

Para reenviar um pedido sem duplicá-lo, repita os dados e a mesma `request_key` de 20 a 64 caracteres alfanuméricos ou hífens. Informe `expected_total_cents` para validar o total exibido ao viajante. Se o preço tiver mudado, a API responde com `409`.

O envio de pedidos tem limite de 12 solicitações por minuto por IP, além do limite geral do portal. O evento `package.order_created` informa código, pacote, quantidade e total de cada pedido novo com vagas.

## Webhooks

Em **Equipe & RBAC → Webhooks & OpenAPI**, o administrador ou gerente cadastra a URL e os eventos. Guarde o segredo exibido na criação. Use `POST /api/webhooks/:id/test` e confira a entrega em `GET /api/webhooks/:id/deliveries`.

- A vitrine emite `package.order_created` para pedidos com vagas.
- Propostas públicas emitem `quote.client_approved` e `quote.client_adjustment`.
- Reservas e recebimentos emitem `booking.created`, `booking.cancelled` e `receivable.paid`.
- Reembolsos emitem `refund.requested` e `refund.updated`. O teste envia `webhook.test`.

### Conferir a assinatura

O receptor recebe um POST com `id`, `event`, `timestamp` e `data`. Calcule o HMAC-SHA256 sobre os bytes originais do corpo com o segredo do webhook. Antes de processar, compare `sha256=<hex>` com o cabeçalho `X-Agency-Signature` em tempo constante. Use o `id` para evitar duplicidade.

### Acompanhar entregas

Cada tentativa tem prazo de três segundos após a resolução DNS. Em caso de falha, a fila agenda novas tentativas com intervalos de 1, 5 e 15 minutos. Os reenvios mantêm o mesmo corpo e a mesma assinatura.

O servidor verifica as entregas vencidas a cada 30 segundos. Para antecipar a verificação, use **Reprocessar fila** ou `POST /api/webhooks/process-retries`. O painel de entregas mostra tentativas e próximo envio. Use `APP_DISABLE_WEBHOOK_RETRIES=1` para desativar a verificação automática em testes.

Consulte também as [restrições de acesso e de destino dos webhooks](INSTALACAO.md#controle-de-acesso-e-limites).
