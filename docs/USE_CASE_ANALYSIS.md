# Análise Completa de Caso de Uso — Sistema para Agências de Viagem (`VoyageCore`)

## 1. Contexto e Problema Real de Negócio

Uma agência de viagens completa (Lazer Emissivo + Roteiros Sob Medida + Pacotes em Grupo + Corporativo) **não vende um "produto único e plano"**. Cada viagem é uma operação multi-fornecedor, multi-passageiro, frequentemente multi-moeda e com descasamento temporal entre o recebimento do cliente e o repasse aos fornecedores.

Os principais pontos de falha operacional que este sistema resolve na camada funcional (antes da interface UX):

1. **Separação entre Cotação (Pré-venda) e Reserva (Operação):** Cotações evoluem em versões (`v1`, `v2`), têm prazo de validade, passam por alçada de desconto e só viram reservas de forma atômica após aprovação.
2. **Precificação Multi-Moeda com IOF e Margem Real:** Fornecedores cobram em `USD`, `EUR`, `GBP` ou `BRL`. A margem precisa considerar custo net convertido + IOF/spread + markup (% ou taxa fixa DU/RAV) - descontos, sem confundir faturamento bruto com lucro líquido.
3. **Conformidade Documental Pré-Embarque:** Passaportes com menos de 6 meses de validade após o retorno, ausência de visto/vacina (ex.: CIVP) em viagens internacionais, falta de seguro viagem ou localizadores (PNR) pendentes geram prejuízos irreversíveis no embarque.
4. **Fluxo Financeiro Duplo (Receber vs. Pagar) e Comissionamento Líquido:** Parcelas atrasadas do cliente precisam bloquear ou alertar a operação antes do prazo de cancelamento gratuito do fornecedor (`deadline`). Comissões de consultores incidem sobre a **margem líquida** (não sobre o valor bruto da passagem) e só são liberadas conforme quitação.
5. **Cancelamentos, Multas e Crédito Futuro:** Cancelar uma viagem exige regra escalonada por antecedência (dias até o embarque), retenção de multa do fornecedor e taxa administrativa da agência, geração de reembolso ou crédito reutilizável na carteira do cliente, estorno de comissão prevista e devolução de vagas ao estoque de pacotes em grupo.
6. **Governança Corporativa (B2B) e Auditoria:** Viagens corporativas exigem vinculação a centros de custo e validação automática contra tetos de política de gasto, além de trilha de auditoria imutável em todas as operações sensíveis.

---

## 2. Atores e Matriz RBAC

| Perfil (`role`) | Responsabilidades Principais | Limite Padrão de Desconto |
| :--- | :--- | :--- |
| `admin` | Gestão total, usuários, configurações globais, auditoria, aprovações | 100% |
| `gerente` | Aprovação de descontos acima da alçada, políticas corporativas, relatórios executivos, cancelamentos | 30% |
| `consultor` | CRM de clientes/passageiros, criação e revisão de cotações, roteiros, solicitações de venda e pós-venda | 5% |
| `financeiro` | Contas a receber, baixas de pagamento, repasses a fornecedores, fluxo de caixa, DRE, comissões | 10% |
| `operacional` | Localizadores (PNR), e-tickets, rooming list, conformidade pré-embarque, vouchers, alertas e ocorrências | 0% |

---

## 3. Máquinas de Estado Principais

### 3.1 Cotação (`quotes`)
`rascunho` -> `aguardando_aprovacao` (se desconto > alçada do autor) -> `enviada` -> `aprovada` -> `convertida`  
Estados terminais alternativos: `rejeitada`, `expirada`, `substituida` (ao gerar nova versão `v2`).

### 3.2 Reserva (`bookings`)
`pendente` -> `confirmada` -> `emitida` -> `em_viagem` -> `concluida`  
Qualquer estado antes de `concluida` pode transicionar para `cancelada` mediante motor de cancelamento/multa.

### 3.3 Item de Reserva (`booking_items`)
`solicitado` -> `confirmado` -> `emitido` | `cancelado`

### 3.4 Financeiro & Comissões
* **Recebíveis (`receivables`):** `pendente` -> `parcial` -> `pago` | `atrasado` | `cancelado`
* **Pagáveis (`payables`):** `pendente` -> `pago` | `atrasado` | `cancelado`
* **Comissões (`commissions`):** `prevista` -> `liberada` -> `paga` | `cancelada`

---

## 4. Catálogo das 36 Funcionalidades Implementadas

### Módulo 1 — Identidade, RBAC & Auditoria
1. **Gestão de Usuários e Perfis RBAC** (`POST/GET /api/users`, `PATCH /api/users/:id/role`)
2. **Autenticação Segura (`scrypt` + Token HMAC-SHA256)** (`POST /api/auth/login`, `GET /api/auth/me`)
3. **Trilha de Auditoria Imutável (`audit_logs`)** (`GET /api/audit-logs`)

### Módulo 2 — CRM de Clientes & Passageiros
4. **Cadastro de Clientes PF e PJ com Validação Matemática de CPF/CNPJ** (`POST /api/customers`, `PUT /api/customers/:id`)
5. **Busca Avançada, Filtros e Paginação de Clientes** (`GET /api/customers`)
6. **Perfis de Passageiros / Viajantes (ADT/CHD/INF + Preferências)** (`POST/GET /api/travelers`)
7. **Documentos de Viagem (Passaporte, Visto, Vacina) com Validação** (`POST/GET /api/travelers/:id/documents`)
8. **Visão 360º do Cliente (LTV, Ticket Médio, Crédito, Histórico e Pendências)** (`GET /api/customers/:id/overview`)

### Módulo 3 — Fornecedores, Câmbio & Catálogo
9. **Gestão de Fornecedores e SLA/Prazos** (`POST/GET /api/suppliers`, `PATCH /api/suppliers/:id`)
10. **Câmbio Multi-Moeda com Histórico e Cálculo de IOF** (`POST/GET /api/fx-rates`, `POST /api/fx-rates/convert`)
11. **Catálogo de Produtos/Serviços Turísticos** (`POST/GET /api/catalog/products`)
12. **Templates de Pacotes em Grupo com Controle de Vagas** (`POST/GET /api/packages`)

### Módulo 4 — Cotações, Precificação & Roteiros
13. **Cotações com Versionamento (`v1`, `v2`, ...)** (`POST /api/quotes`, `POST /api/quotes/:id/revise`, `GET /api/quotes/:id`)
14. **Composição Multi-Item com Conversão FX + IOF + Markup + Desconto** (`POST /api/quotes/:id/items`, `DELETE /api/quotes/:id/items/:itemId`)
15. **Motor de Alçada de Desconto e Aprovação Gerencial** (`POST /api/quotes/:id/submit`, `approve-discount`, `reject`)
16. **Construtor de Roteiro Dia a Dia (`itinerary_days`)** (`POST/GET /api/quotes/:id/itinerary`)
17. **Varredura e Expiração Automática de Cotações Vencidas** (`POST /api/quotes/expire-overdue`)
18. **Conversão Atômica (Transação SQLite) de Cotação em Reserva** (`POST /api/quotes/:id/convert`)

### Módulo 5 — Reservas, Operação & Conformidade
19. **Ciclo de Vida da Reserva com Máquina de Estados Validada** (`PATCH /api/bookings/:id/status`, `GET /api/bookings`)
20. **Alocação de Passageiros e Rooming List** (`POST /api/bookings/:id/travelers`, `POST/GET /api/bookings/:id/rooms`)
21. **Controle Granular de Localizador (PNR), E-ticket e Status por Item** (`PATCH /api/bookings/:id/items/:itemId/pnr`)
22. **Checklist de Conformidade Pré-Embarque (Readiness Check)** (`GET /api/bookings/:id/readiness`)
23. **Gerador Estruturado de Voucher / Dossiê de Viagem** (`GET /api/bookings/:id/voucher`)

### Módulo 6 — Financeiro Duplo, Comissões & Cancelamentos
24. **Planos de Parcelamento, Pagamentos Parciais e Uso de Crédito** (`POST /api/bookings/:id/receivables`, `POST /api/receivables/:id/pay`)
25. **Contas a Pagar / Repasses a Fornecedores** (`GET /api/payables`, `POST /api/payables/:id/pay`)
26. **Detecção Automática de Inadimplência e Risco Operacional** (`POST /api/finance/mark-overdue`)
27. **Comissões de Consultores sobre Margem Líquida** (`POST /api/bookings/:id/commissions/calculate`, `POST /api/commissions/:id/pay`)
28. **Motor de Cancelamento, Multas Escalonadas, Reembolso e Crédito Futuro** (`POST /api/bookings/:id/cancel`)
29. **Fluxo de Caixa Consolidado e DRE por Reserva** (`GET /api/bookings/:id/dre`, `GET /api/finance/cashflow`)

### Módulo 7 — Alertas, Pós-Venda, Corporativo & Analytics
30. **Motor de Alertas Operacionais Automatizados** (`POST /api/operations/alerts/scan`, `GET/PATCH /api/operations/alerts`)
31. **Registro de Ocorrências e Pós-Venda (Incidents)** (`POST /api/bookings/:id/incidents`, `GET/PATCH /api/incidents`)
32. **Avaliação NPS e Feedback Pós-Viagem** (`POST /api/bookings/:id/nps`, `GET /api/reports/nps`)
33. **Módulo Corporativo (Centros de Custo e Teto de Gastos)** (`POST/GET /api/corporate/policies`)
34. **Lista de Espera e Promoção Automática em Pacotes em Grupo** (`POST/GET /api/packages/:id/waitlist`, `promote`)
35. **Relatórios Executivos e KPIs Gerenciais** (`GET /api/reports/kpis`)
36. **Exportação CSV/JSON + Health Check** (`GET /api/reports/export`, `GET /api/health`)
