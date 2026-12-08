# VoyageCore

Sistema para agências de viagem. A equipe acompanha o cliente desde o primeiro contato até o pós-venda, com cotações, reservas, contas a pagar e a receber. O viajante pode aprovar a proposta, acompanhar o embarque e consultar o voucher pelo navegador.

- [Início rápido](#iniciar-localmente) · [Fluxo de venda](#da-primeira-consulta-ao-embarque) · [API](#integrar-a-api-rest) · [Arquitetura](#arquitetura-e-manutenção) · [Backup](#backup-e-recuperação)
- [Análise dos 36 casos de uso](docs/USE_CASE_ANALYSIS.md) — perfis, regras de negócio e estados dos módulos originais.

## Iniciar localmente

Use Node.js 24 e npm. Na pasta que contém `package.json`, execute os comandos abaixo. O primeiro instala as ferramentas de desenvolvimento nas versões do arquivo de lock. O segundo compila a interface.

```sh
npm ci
npm run build:web
npm start
```

Abra o sistema em `127.0.0.1:3333`. Uma instalação nova começa sem usuários ou dados de viagem. A tela **Primeiro acesso** cadastra a agência e o administrador em uma única operação e abre o painel. Uma base existente abre na tela de login. Encerre com `Ctrl+C`. [Abrir VoyageCore](http://127.0.0.1:3333) · [Rota de saúde](http://127.0.0.1:3333/api/health)

O servidor grava a base em `data/voyage.db` e gera as chaves locais em `data/.voyage-secrets.json` quando o ambiente ainda não tem chaves configuradas. Para ensaiar um fluxo separado em memória, execute `npm run cli`.

### Primeiro administrador

Enquanto a tabela de usuários estiver vazia, `GET /api/auth/config` retorna `needs_setup: true`. Mantenha a instância acessível apenas à equipe responsável durante a configuração. A tela **Primeiro acesso** solicita nome fantasia, WhatsApp, chave Pix e CADASTUR, além do nome, e-mail e senha do administrador. WhatsApp, Pix e CADASTUR são opcionais. Se informou uma chave Pix, complete a cidade do recebedor em **Identidade da agência** para emitir cobranças.

Pela API, envie `name`, `email`, `password` e, opcionalmente, `agency: { trade_name, whatsapp?, cadastur?, pix_key? }` para `POST /api/auth/setup`. Use pelo menos dez caracteres, uma maiúscula, uma minúscula e um número. O endpoint retorna `201` com o usuário e o token. Depois de concluído, retorna `409`.

Para provisionar a conta antes de iniciar o servidor, configure `VOYAGE_BOOTSTRAP_ADMIN_EMAIL`, `VOYAGE_BOOTSTRAP_ADMIN_PASSWORD` e, opcionalmente, `VOYAGE_BOOTSTRAP_ADMIN_NAME`. O bootstrap ignora bases que já têm usuários. Remova a senha do ambiente após o provisionamento. Se estiver atualizando uma base com contas de demonstração antigas, troque as respectivas senhas ou desative essas contas antes de liberar o acesso.

Ao criar um usuário pelo painel, a senha é temporária. Na API, use `must_change_password: true` em `POST /api/users` para aplicar a mesma regra. A nova sessão pode consultar o perfil, trocar a senha ou sair. Após a troca bem-sucedida, `PATCH /api/auth/password` limpa a exigência e devolve um novo token em `data.token`. Os tokens emitidos com a senha temporária deixam de funcionar.

## Configurar o ambiente

`npm start` usa as variáveis do processo. Para carregar um arquivo, copie [.env.example](.env.example) para `.env`, ajuste os valores e inicie com o comando abaixo, após compilar a interface.

```sh
node --env-file=.env src/server.ts
```

| Variável | Comportamento |
| --- | --- |
| `HOST`, `PORT` | Endereço e porta HTTP. Padrão local `127.0.0.1:3333`. |
| `DB_PATH` | Padrão `./data/voyage.db`. Com `:memory:`, os dados se perdem ao encerrar o processo. |
| `NODE_ENV` | Padrão `production`, com validação da chave de sessão. |
| `VOYAGE_JWT_SECRET` | Assina as sessões. Produção exige pelo menos 24 caracteres. Em loopback, o servidor gera e guarda uma chave local na ausência dessa configuração. |
| `VOYAGE_ENC_KEY` | Protege documentos e dados de fidelidade. O servidor gera uma chave independente ao criar o arquivo local de chaves. Com JWT configurado e sem chave de criptografia, a chave deriva do JWT. |
| `VOYAGE_SECRETS_FILE` | Caminho opcional do arquivo de chaves para execução direta com Node. Quando definido, a chave de sessão vem do arquivo e a de criptografia também, se `VOYAGE_ENC_KEY` estiver vazia. Preserve esse arquivo junto ao backup do banco. |
| `ALLOWED_ORIGINS` | Origens CORS separadas por vírgula. Vazia, não habilita acesso entre origens. |
| `VOYAGE_ALLOW_DEMO_SEED` | Padrão `false`. Use `true` apenas em uma instância de desenvolvimento com base separada. O executável desativa essa opção. |
| `VOYAGE_DEMO_PASSWORD` | Senha exclusiva para as contas de exemplo, exigida na primeira carga de uma base vazia. Use pelo menos dez caracteres, uma maiúscula, uma minúscula e um número. |
| `VOYAGE_BOOTSTRAP_ADMIN_EMAIL`, `VOYAGE_BOOTSTRAP_ADMIN_PASSWORD`, `VOYAGE_BOOTSTRAP_ADMIN_NAME` | Configuração opcional do administrador de uma base vazia. |
| `MAX_BACKUPS` | Quantidade de snapshots mantidos após cada backup. Padrão `10`. |

Para uma instalação acessível pela rede, gere dois segredos independentes executando o comando abaixo duas vezes. Guarde a chave de criptografia separadamente do banco. **Em uma instalação existente, preserve o segredo que cifrou os registros**, inclusive se veio da chave JWT anterior.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

## Executar com Docker Compose

Prepare o `.env` antes de iniciar. Para produção, defina `NODE_ENV=production` e configure os dois segredos. Se quiser provisionar o administrador na inicialização do contêiner, preencha as variáveis de bootstrap.

```sh
docker compose up -d --build
docker compose ps
docker compose logs --tail 30 voyagecore
```

O [Dockerfile](Dockerfile) compila a interface na imagem. O [Compose](docker-compose.yml) publica a porta escolhida em `PORT`, mantém a porta interna em `3333` e fixa o banco em `/app/data/voyage.db`. A pasta `./data` do host guarda o banco e os backups. O healthcheck consulta `/api/health`. Para parar, use `docker compose stop`.

## Executável Windows com UI (`npm run build:exe`)

No Windows x64, execute `npm run build:exe` com Node.js 24 x64 e as ferramentas de desenvolvimento instaladas. O script usa o compilador C# do .NET Framework, recompila a interface e gera o executável em `release/VoyageCore-win-x64/VoyageCore.exe`. Se o script não encontrar o compilador, defina `CSC_PATH` no ambiente com o caminho completo de `csc.exe`.

1. Extraia a pasta inteira em um local gravável e abra `VoyageCore.exe`. O pacote inclui o Node.
2. Complete o primeiro acesso na janela do sistema. Edge ou Chrome abrem a interface em modo aplicativo. Sem os dois, o VoyageCore usa o navegador padrão. O servidor local tenta a porta `3333` e escolhe outra se estiver ocupada.
3. Use o ícone **VoyageCore** na bandeja para abrir o sistema, fazer backup, abrir os dados ou sair. Fechar a última janela do VoyageCore também encerra o servidor local.

O banco e as chaves ficam em `data/voyage.db` e `data/.voyage-secrets.json`, ao lado do executável. Os backups ficam em `data/backups/`. Ao migrar ou restaurar o banco, preserve também as chaves originais. A pasta `data/` continua no lugar ao recompilar o pacote.

## Desenvolver e verificar

O backend executa TypeScript diretamente no Node.js 24 e usa `node:sqlite`. A interface é uma SPA em módulos ES. Depois de clonar, execute na raiz. Os testes usam bancos SQLite temporários e serviços locais, sem contas ou chaves externas.

Consulte o [guia de contribuição](CONTRIBUTING.md) para localizar os módulos e o [histórico de mudanças](CHANGELOG.md) para acompanhar o produto.

```sh
npm ci
npm run lint
npm run typecheck
npm run build:web
npm test
```

No Windows x64, use `npm run build:exe` no lugar de `npm run build:web`. Ele também compila a interface e prepara o executável e o Node portátil usados nos testes.

O GitHub Actions executa essas etapas em Linux e Windows em cada pull request e push para `main`. A interface é recompilada do zero e a CI confere se `public/dist` contém todos os arquivos gerados e se o conteúdo está atualizado. O job Linux também executa `npm audit --audit-level=high` e sobe o Docker Compose com chaves temporárias para verificar a saúde da API, o primeiro acesso e os arquivos da interface. O Dependabot verifica versões novas de pacotes npm e GitHub Actions semanalmente. [Workflow de verificação](.github/workflows/ci.yml) · [Configuração do Dependabot](.github/dependabot.yml)

Use `npm run cli` para ensaiar o fluxo de viagem em memória e `npm run db:verify` para conferir a integridade do SQLite.

Para preparar uma base de desenvolvimento, defina `VOYAGE_DEMO_PASSWORD` no ambiente e execute `npm run seed:demo`. Se a senha estiver no `.env`, use `node --env-file=.env src/demo_seed_cli.ts`. O comando preenche `data/voyage-demo.db` quando a base está vazia. O administrador é `admin@voyagecore.local`, e as cinco contas de exemplo usam a senha informada na primeira carga.

Para abrir a base de exemplo, configure `DB_PATH=./data/voyage-demo.db` e execute `npm start`. A senha da carga pode ser removida do ambiente depois. Se uma base antiga ainda usa as senhas de exemplo distribuídas anteriormente, troque essas senhas ou desative as contas antes de disponibilizar a base pela rede.

Edite a interface em `web/src/` e recompile após cada alteração. Os estilos ficam em `public/styles/`. Reinicie o servidor após alterações no backend. A especificação OpenAPI 3.1 inclui todos os métodos e caminhos registrados na API. [OpenAPI local](http://localhost:3333/api/openapi.json)

## Da primeira consulta ao embarque

1. **Configure a agência.** Na aba **White-Label & CADASTUR**, o administrador ou gerente informa nome, CNPJ, CADASTUR, contatos, cor e rodapé. Confira a identidade visual em uma proposta, um voucher e um recibo.
2. **Cadastre o cliente e os passageiros no CRM.** O cliente é o titular da compra. Vincule os viajantes, registre documentos e programas de fidelidade e agende retornos comerciais. A busca global abre com `Ctrl+K`. A agenda reúne os compromissos da operação.
3. **Prepare o catálogo.** Cadastre fornecedores, serviços e taxas de câmbio com spread e IOF. Para grupos, defina datas, capacidade, vagas extras, inclusões, exclusões e faixas de desconto.
4. **Monte a cotação.** Adicione itens, roteiro e, se aplicável, um código promocional. Confira o preço e envie. Se o desconto exceder a alçada do consultor, a cotação fica em `aguardando_aprovacao` até a liberação. Acompanhe as propostas em Lista ou Kanban.
5. **Registre a decisão do cliente.** Compartilhe a proposta para aprovação ou pedido de ajuste. Use **Revisar** para substituir a versão anterior e **Duplicar** para iniciar uma cotação independente em rascunho. Converta a cotação aprovada em reserva.
6. **Organize a viagem.** Vincule os passageiros à reserva, distribua os quartos e registre os localizadores (PNRs), bilhetes e apólices. Ao atualizar os PNRs, a reserva pendente passa a confirmada quando há serviços ativos e todos estão confirmados ou emitidos. Separe notas internas de orientações com visibilidade `cliente`.
7. **Concilie os valores.** Gere as parcelas a receber, registre pagamentos e emita recibos. O vale-presente abate total ou parcialmente uma parcela. Acompanhe pagamentos a fornecedores, comissões e o resultado da reserva na DRE.
8. **Confira o embarque.** Abra o checklist, resolva os bloqueios e revise os avisos. O voucher fica disponível a partir da confirmação. Durante a viagem, registre ocorrências. No pós-venda, registre a avaliação NPS.

### Como interpretar os estados

| Situação | O que verificar |
| --- | --- |
| Pacote com 20 vagas e 2 extras | Até 19 ocupadas fica `aberto`. Com 20 ou 21 fica em `overbooking`. Com 22 fica `lotado`. A conversão da cotação reserva as vagas. Há lista de espera. |
| Reserva confirmada com pendências | A confirmação dos serviços e o checklist são independentes. Falta de passageiros, PNRs, problemas documentais e parcelas em atraso podem bloquear o embarque. |
| Aviso de seguro | Em viagem internacional, o sistema aceita um item de seguro ativo ou uma apólice ativa que cubra da partida ao retorno, inclusive. Uma apólice parcial, sozinha, mantém o aviso. |
| Passaporte em viagem internacional | O checklist aplica a regra interna de vencimento mínimo de seis meses após o retorno. |
| Cancelamento | Use a operação de cancelamento para tratar multa, valores pagos, crédito ou devolução e liberação de vagas. |
| Pedido de reembolso | Informe motivo, valor e modalidade. O pedido começa em `solicitado`. Gerente, financeiro ou administrador podem analisar, aprovar, rejeitar ou processar. `processado` registra a devolução ou o crédito em carteira. `processado` e `rejeitado` encerram o pedido. |

## O que o cliente recebe

| Página | Acesso e conteúdo |
| --- | --- |
| `/#/public/proposal/<token>` | Proposta com preço de venda, roteiro e resposta do cliente. Custos e margens internos ficam fora da proposta. |
| `/#/public/voucher/<token>` | Serviços, PNRs, bilhetes, quartos, roteiro, apólices e orientações ao cliente. Permite imprimir e baixar o calendário. |
| `/#/public/track` | Exige código da reserva e e-mail cadastrado ou quatro últimos dígitos do CPF/CNPJ. Exibe status, serviços, resumo do checklist e acesso ao voucher quando há link ativo. |

O checklist público mostra se há bloqueios e quantas pendências e avisos existem. Os detalhes por passageiro ficam na consulta interna. O rastreio limita falhas por IP a dez em uma janela de 15 minutos.

Os botões do WhatsApp preparam mensagens para compartilhar propostas, vouchers e recibos. Confira o destinatário antes de enviar. Quem possui um link ativo pode abri-lo. O calendário inclui embarque, retorno e dias do roteiro e pode conter localizadores, bilhetes e apólices.

## Vitrine Pública & Compra Direta de Pacotes (`#/public/packages`)

Em **Catálogo → Pacotes em Grupo**, cadastre ou edite a viagem. Marque **Publicar na Vitrine**, preencha o resumo, os destaques e o máximo de parcelas e use **Copiar link da vitrine**. Pacotes já cadastrados começam publicados por padrão após a atualização. Use o endereço público da instalação para compartilhar a vitrine com viajantes.

O viajante pode filtrar por nome, destino e disponibilidade. No detalhe, confere datas, inclusões, exclusões, descontos e o total antes de enviar o pedido. O preço é recalculado no servidor. Quando há vagas, o pedido compromete a quantidade solicitada até a conversão ou o cancelamento. A vitrine exibe as vagas livres da capacidade regular.

O pedido com vagas gera um código `PED-AAAA-NNNN` e um alerta no painel. Com chave Pix configurada e valor dentro do limite, a confirmação oferece o Pix de valor integral. A equipe confere o extrato para dar baixa. A quantidade máxima de parcelas informa opções a tratar com a agência. Quando o grupo precisa aguardar, o pedido mostra a posição atual na fila e fica sem cobrança Pix.

Em **Catálogo → Pedidos da Vitrine**, Admin, Gerente e Consultor filtram a fila, iniciam o atendimento, cancelam pedidos ou clicam em **Converter em reserva**. A conversão vincula ou cria o titular, lança o item, confirma a ocupação das vagas e gera uma parcela pendente. Em operação própria, o item registra o custo sem criar repasse a um fornecedor externo. Se o comprador não informou CPF, o CRM vincula o titular pelo contato correspondente ou cria um cadastro pendente com identificador interno. A exportação e a anonimização LGPD incluem os pedidos já vinculados a um titular.

| Ação | Rota |
| --- | --- |
| Consultar vitrine e detalhe | `GET /api/public/packages` e `GET /api/public/packages/:id` |
| Enviar pedido | `POST /api/public/packages/:id/order` |
| Consultar ou filtrar pedidos | `GET /api/package-orders` com `status` e `package_id` opcionais |
| Iniciar atendimento ou cancelar | `PATCH /api/package-orders/:id/status` |
| Converter em reserva | `POST /api/package-orders/:id/convert` |

O checkout aceita `request_key` para repetir o mesmo envio e `expected_total_cents` para confirmar o preço mostrado. A API limita o checkout a 12 envios por minuto por IP, além do limite geral do portal. Assine `package.order_created` para receber os pedidos novos com vagas. O evento inclui código, pacote, quantidade e total.

## Integrar a API REST

### Cobrar via Pix e conciliar extratos

Preencha a chave Pix, o nome e a cidade do recebedor em **Identidade da agência**. Em **Contas a receber**, selecione **Cobrar via Pix** para gerar o QR Code e o código Copia e Cola pelo saldo da parcela. Propostas com uma reserva vinculada, vouchers e recibos com saldo aberto também podem exibir essa cobrança. O código estático é gerado localmente conforme o padrão BR Code. A confirmação do pagamento ocorre pela conferência do extrato. [Manual do Banco Central](https://www.bcb.gov.br/estabilidadefinanceira/pix-normas)

Em **Banco e conciliação**, cadastre a conta e informe o saldo inicial. Importe um OFX em reais ou um CSV com `data;descricao;valor`, por exemplo `2026-12-05;Pix recebido;1200,00`. O sistema deduplica por conta e identificador do extrato. No CSV sem identificador usa data, valor, descrição e sequência das ocorrências iguais no arquivo. A sugestão cruza saldo em aberto, entrada ou saída e vencimento em até cinco dias. Você também pode buscar uma correspondência de mesmo valor fora dessa janela. Após a confirmação, o sistema registra a baixa e atualiza o saldo conciliado na mesma transação.

### Conferir o resumo para NFS-e

Em **Resumo fiscal**, selecione o mês e baixe em CSV ou JSON. O relatório usa regime de caixa. A base operacional de intermediação é a receita recebida menos os repasses pagos a fornecedores no período. Confira a natureza da operação, os documentos dos fornecedores e as regras do município antes de usar valores na declaração ou emissão. [Orientações do Portal Nacional da NFS-e](https://www.gov.br/nfse/pt-br/perguntas-frequentes/teste-do-perguntas)

Consulte `GET /api/openapi.json` para descobrir métodos, caminhos e autenticação. A especificação é gerada a partir das rotas. Para os campos de entrada, consulte os tipos dos serviços em `src/modules/` e os exemplos de requisição em `tests/`.

### Autenticar e consultar o próprio perfil

Use uma conta cadastrada. O token é enviado no cabeçalho `Authorization` e tem validade padrão de 24 horas.

```powershell
$base = 'http://127.0.0.1:3333'
$credencial = Get-Credential -Message 'E-mail e senha do VoyageCore'
$body = @{ email = $credencial.UserName; password = $credencial.GetNetworkCredential().Password } | ConvertTo-Json
$login = Invoke-RestMethod "$base/api/auth/login" -Method Post -ContentType 'application/json' -Body $body
$headers = @{ Authorization = "Bearer $($login.data.token)" }
$perfil = Invoke-RestMethod "$base/api/auth/me" -Headers $headers
$perfil.data.role
Invoke-RestMethod "$base/api/auth/logout" -Method Post -Headers $headers
```

Nas rotas JSON de negócio, o resultado fica em `data` quando `ok` é verdadeiro. Em caso de falha, leia o status HTTP, `error.code` e `error.message`. OpenAPI, calendário e exportações CSV têm formatos próprios.

### Rotas frequentes

Substitua `:id` pelo identificador do recurso e `:token` pelo token do link. Valores terminados em `_cents` são inteiros em centavos. Use `AAAA-MM-DD` nos campos de data de viagem.

| Operação | Método e caminho | Entrada ou resultado |
| --- | --- | --- |
| Aplicar cupom | `POST /api/quotes/:id/apply-promo` | `{"code":"FERIAS"}` |
| Cobrar via Pix | `GET /api/receivables/:id/pix` | Código Copia e Cola, SVG, saldo em centavos e identificador da cobrança. |
| Contas bancárias | `GET /api/finance/bank-accounts` e `POST /api/finance/bank-accounts` | Lista saldos conciliados ou cadastra conta com saldo inicial. |
| Importar extrato | `POST /api/finance/bank-statements/import` | `bank_account_id`, `content` e formato opcional `ofx` ou `csv`. |
| Conciliar lançamento | `GET /api/finance/reconciliation` e `POST /api/finance/reconciliation/:txId/match` | Consulta sugestões e registra a baixa ou marca como ignorado. |
| Resumo fiscal | `GET /api/finance/fiscal-summary?month=AAAA-MM` | Receita recebida, repasses pagos e base operacional em centavos. |
| Prévia de cancelamento | `GET /api/bookings/:id/cancel-preview` | Mostra multa, saldo a devolver e comissão afetada. |
| Duplicar cotação | `POST /api/quotes/:id/duplicate` | Aceita `customer_id`, `title`, `departure_date` e `return_date`. |
| Criar link | `POST /api/quotes/:id/share-link` ou `POST /api/bookings/:id/share-link` | `{"expires_in_days":7}`. Pode reutilizar o link ativo. Use `force_new` para gerar outro. |
| Revogar link | `DELETE /api/share-links/:token` | Encerra o acesso por esse token. |
| Verificar embarque | `GET /api/bookings/:id/readiness` | `ready`, `blockers`, `warnings` e `traveler_checks`. |
| Rastrear sem login | `POST /api/public/track-booking` | `booking_code` e `verification`. O objeto `checklist` contém `ready`, `pending_count` e `warning_count`. |
| Baixar calendário | `GET /api/bookings/:id/calendar.ics` ou `GET /api/public/vouchers/:token/calendar.ics` | Arquivo iCalendar em UTF-8. |
| Resgatar vale | `POST /api/receivables/:id/redeem-voucher` | `voucher_code` e, opcionalmente, `amount_cents`. |
| Solicitar devolução | `POST /api/bookings/:id/refund-requests` | `{"amount_cents":5000,"reason":"Alteração de serviço","refund_mode":"reembolso"}`. Também aceita `credito`. |
| Atualizar pedido | `PATCH /api/refund-requests/:id` | `status` e, opcionalmente, `resolution_notes`. Consulte os totais em `GET /api/reports/refunds`. |

### Webhooks

Em **Webhooks & OpenAPI**, administrador ou gerente cadastra a URL e os eventos. Guarde o segredo exibido na criação. Use `POST /api/webhooks/:id/test` e confira a entrega em `GET /api/webhooks/:id/deliveries`.

- Propostas públicas emitem `quote.client_approved` e `quote.client_adjustment`.
- Reservas e recebimentos emitem `booking.created`, `booking.cancelled` e `receivable.paid`.
- Reembolsos emitem `refund.requested` e `refund.updated`. O teste envia `webhook.test`.

O receptor recebe um POST com `id`, `event`, `timestamp` e `data`. Calcule HMAC-SHA256 sobre os bytes originais do corpo com o segredo do webhook. Compare `sha256=<hex>` com `X-Voyage-Signature` em tempo constante antes de processar. Use o `id` para evitar duplicidade. Cada tentativa tem prazo de três segundos. Após falha, a fila grava o próximo envio com intervalos de 1, 5 e 15 minutos. Os reenvios mantêm o mesmo corpo e a mesma assinatura.

O servidor verifica as entregas vencidas a cada 30 segundos. **Reprocessar fila**, ou `POST /api/webhooks/process-retries`, roda essa verificação imediatamente. O painel de entregas mostra tentativas e próximo envio. Use `VOYAGE_DISABLE_WEBHOOK_RETRIES=1` para desativar a verificação automática em testes.

## Segurança, AppSec & LGPD

- Admin, Gerente e Financeiro podem consultar repasses de fornecedores, fluxo de caixa, DRE, conciliação e resumo fiscal. Ajustes da agência e webhooks exigem Admin ou Gerente. A gestão de usuários e backups exige Admin. O sistema devolve `409` se uma alteração remover o último administrador ativo.
- A auditoria remove chaves de senha, segredo e sessão dos campos gravados e exibidos. Erros internos retornam uma mensagem genérica. Sessões revogadas e expiradas são removidas na autenticação e ao revogar novas sessões.
- O portal aplica 120 solicitações por minuto por IP, compartilhadas entre as rotas públicas. O rastreio tem um limite adicional de dez falhas em 15 minutos e apresenta a mesma mensagem para credenciais inválidas. Notas especiais da lista de quartos e contatos de emergência dos viajantes ficam na operação interna.
- Os relatórios CSV neutralizam textos que poderiam ser interpretados como fórmulas. A importação de extratos aceita até 5.000 lançamentos por arquivo. A cobrança Pix usa valores de 1 a 999.999.999 centavos e a interface só exibe QR Codes no formato gerado pelo Esmero. [OWASP sobre CSV](https://owasp.org/www-community/attacks/CSV_Injection)
- Webhooks exigem destinos HTTP ou HTTPS públicos, sem credenciais na URL. O servidor valida os endereços DNS a cada envio e conecta diretamente ao endereço validado. Respostas de redirecionamento são tratadas como falha. Os três segundos de prazo da conexão começam após a resolução DNS. [OWASP sobre SSRF](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)

Na **Visão 360º** do CRM, Admin e Gerente podem usar **Exportar Dados (LGPD)**. O download contém os dados do titular, viajantes, documentos mascarados, interações, cotações e reservas. A API expõe o arquivo em `GET /api/customers/:id/lgpd-export` e registra a solicitação na auditoria.

**Anonimizar Titular (LGPD)** exige Admin, confirmação dupla na tela e motivo. Na API, envie `confirm: true` e um `reason` de 5 a 500 caracteres para `POST /api/customers/:id/lgpd-anonymize`. A ação é irreversível no sistema. Ela substitui a identificação do titular e dos viajantes vinculados, elimina seus documentos e registros de fidelidade, limpa dados de contato e notas vinculadas e revoga os links públicos. Reservas, valores a receber e a pagar e a DRE permanecem disponíveis.

Antes de aplicar a ação, avalie a retenção aplicável. O tratamento cobre os campos vinculados na base ativa. Cópias exportadas, backups anteriores, documentos externos e dados pessoais inseridos em campos livres fora desse escopo precisam do procedimento de retenção da agência. [LGPD, arts. 16 e 18](https://www.planalto.gov.br/ccivil_03/_ato2015-2018/2018/lei/l13709.htm)

## Arquitetura e manutenção

O mesmo processo HTTP serve a interface e a API. O navegador renderiza rotas por hash e chama a API. Cada operação de negócio passa pelo serviço do módulo e usa a conexão SQLite criada na inicialização.

| Onde procurar | Responsabilidade |
| --- | --- |
| `src/server.ts`, `src/startup.ts`, `src/app.ts` | Inicialização, composição dos serviços e encerramento. |
| `src/seed.ts`, `src/demo_seed_cli.ts` | Dados de exemplo usados em testes e no comando explícito de desenvolvimento. |
| `src/http.ts`, `src/openapi.ts` | Rotas, autenticação HTTP, limites de tentativas, CORS, CSP, cache, gzip e especificação. |
| `src/modules/` | Identidade, CRM, catálogo, cotações, reservas, financeiro, operações e webhooks. |
| `src/database.ts`, `src/audit.ts` | Tabelas, índices, migrações, transações e registro de ações. |
| `src/security.ts`, `src/share_links.ts`, `src/ical.ts` | Senhas e sessões, criptografia de campos, links públicos e calendário. |
| `web/src/main.ts`, `web/src/router.ts`, `web/src/api.ts`, `web/src/views/` | Navegação, acesso à API e telas. O build gera `public/dist/`. |
| `tests/` | Testes de regras, HTTP, arquivos da interface e fluxos integrados com SQLite em memória. |

Ao alterar uma regra, confira o serviço, os perfis autorizados, os dados públicos e a tela que consome a resposta. Para mudanças de banco, use migrações idempotentes e teste a abertura de uma cópia de base antiga. As tabelas de pacotes e documentos se chamam `package_templates` e `travel_documents`.

### Proteção dos dados

Senhas usam scrypt. Os novos números de documentos e de fidelidade usam AES-256-GCM com prefixo `enc:v1:`. Há suporte à leitura de documentos legados em texto simples. A proteção é por campo. O banco e os backups também contêm dados pessoais e segredos de integração.

As listagens exibem números mascarados por padrão. A consulta com `?unmask=true` exige perfil administrador, gerente, consultor ou operacional. Ao trocar o segredo JWT, preserve a chave de criptografia anterior. Se a instalação usava o próprio segredo JWT para cifrar, configure esse valor em `VOYAGE_ENC_KEY` antes da troca.

### Backup e recuperação

1. Como administrador, abra **Equipe, RBAC & Banco** e use **Gerar backup** ou chame `POST /api/admin/db/backup`. O servidor cria o snapshot com `VACUUM INTO`, reabre o arquivo e verifica a integridade antes de aplicar a rotação por `MAX_BACKUPS`.
2. Consulte `GET /api/admin/db/backups` ou a tabela do painel para ver nome, tamanho e data. Os snapshots ficam em `data/backups/` a partir da pasta de execução. Copie os backups que precisam sobreviver à rotação para armazenamento protegido e guarde a chave separadamente.
3. Para restaurar, pare todos os processos que usam o banco. Preserve o arquivo atual e eventuais arquivos associados `-wal` e `-shm` juntos, em uma pasta separada. Coloque uma cópia do snapshot no caminho configurado, sem arquivos auxiliares da base anterior.
4. Inicie com a chave original. Em `GET /api/admin/db/health`, confira a integridade, `foreign_key_violations`, `backup_count` e as contagens dos registros. Abra uma reserva conhecida e valide a leitura de um documento com um perfil autorizado.

`npm run db:verify` verifica o schema, a integridade e as chaves estrangeiras. Também cria e reabre um snapshot temporário, removido ao final. Usa o banco indicado por `DB_PATH` ou `data/voyage.db`, quando disponível. Sem banco local, verifica uma base criada para o ensaio.

### Diagnóstico rápido

| Sintoma | Ação |
| --- | --- |
| Tela vazia ou versão antiga | Execute `npm run build:web` na raiz e recarregue o navegador. |
| Porta ocupada | Altere `PORT` no ambiente em uso. Confira se o endereço do navegador corresponde à nova porta. |
| Variáveis do arquivo ignoradas | Inicie com `node --env-file=.env src/server.ts` ou use o Compose. |
| HTTP 401 ou 403 | Confira a sessão e as permissões do perfil para a operação. |
| HTTP 500 | Procure o valor do cabeçalho `X-Request-Id` no evento JSON `http_internal_error`, no terminal do servidor ou em `docker compose logs voyagecore`. O evento registra horário, método e padrão da rota. |
| Voucher indisponível | Confira o status da reserva, a expiração e a revogação do link. |
| Falha ao revelar documentos após restauração | Confira a chave usada para gerar os registros e o caminho da base restaurada. |
