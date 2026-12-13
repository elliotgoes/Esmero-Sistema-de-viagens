# Instalação e administração do VoyageCore

[Início rápido](../README.md#iniciar-localmente) · [Docker Compose](#docker-compose) · [Windows](#aplicativo-para-windows) · [Acessos](#controle-de-acesso-e-limites) · [Backup](#backup-e-recuperação) · [Diagnóstico](#diagnóstico-rápido)

Para executar o sistema com Node.js 24, siga o [início rápido](../README.md#iniciar-localmente). Por padrão, o servidor atende em `127.0.0.1:3333`, grava os dados em `data/voyage.db` e gera as chaves locais em `data/.voyage-secrets.json` quando necessário.

## Primeiro acesso

Mantenha a instalação acessível apenas à equipe responsável até cadastrar o primeiro administrador. Em uma base vazia, escolha uma das opções abaixo.

- **Pelo navegador**, abra **Primeiro acesso**. Informe o nome fantasia da agência e o nome, e-mail e senha do administrador. WhatsApp, chave Pix e CADASTUR são opcionais. Se você cadastrar uma chave Pix, complete a cidade do recebedor em **Equipe & RBAC → White-Label & CADASTUR** antes de emitir cobranças.
- **Pela API**, confira se `GET /api/auth/config` retorna `data.needs_setup` igual a `true`. Envie `name`, `email`, `password` e, se quiser cadastrar a agência, o objeto `agency` com `trade_name` e os campos opcionais `whatsapp`, `cadastur` e `pix_key` para `POST /api/auth/setup`. A resposta `201` inclui o usuário e o token. Depois do cadastro, a rota retorna `409`.
- **Pelo ambiente**, defina `VOYAGE_BOOTSTRAP_ADMIN_EMAIL`, `VOYAGE_BOOTSTRAP_ADMIN_PASSWORD` e, opcionalmente, `VOYAGE_BOOTSTRAP_ADMIN_NAME` antes de iniciar o servidor. A criação automática só ocorre em bases sem usuários. Remova a senha do ambiente após o cadastro.

Use uma senha de pelo menos dez caracteres com uma letra maiúscula, uma minúscula e um número. Em instalações antigas com contas de demonstração, altere as respectivas senhas ou desative as contas antes de liberar o acesso.

### Contas da equipe

Ao criar um usuário pelo painel, a senha é temporária. Na API, use `must_change_password: true` em `POST /api/users` para aplicar a mesma regra. A nova sessão pode consultar o perfil, trocar a senha ou sair. Após a troca bem-sucedida, `PATCH /api/auth/password` limpa a exigência e devolve um novo token em `data.token`. Os tokens emitidos com a senha temporária deixam de funcionar.

## Configurar o ambiente

`npm start` usa as variáveis do processo. Para carregar um arquivo, copie [.env.example](../.env.example) para `.env`, ajuste os valores e inicie com o comando abaixo, após compilar a interface.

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
| `VOYAGE_SECRETS_FILE` | Caminho opcional do arquivo de chaves para execução direta com Node. Quando definido, a chave de sessão vem do arquivo e a de criptografia também, se `VOYAGE_ENC_KEY` estiver vazia. Mantenha uma cópia protegida das chaves em local separado do banco. |
| `ALLOWED_ORIGINS` | Origens CORS separadas por vírgula. Vazia, não habilita acesso entre origens. |
| `VOYAGE_ALLOW_DEMO_SEED` | Padrão `false`. Use `true` apenas em uma instância de desenvolvimento com base separada. O executável desativa essa opção. |
| `VOYAGE_DEMO_PASSWORD` | Senha exclusiva para as contas de exemplo, exigida na primeira carga de uma base vazia. Use pelo menos dez caracteres, uma maiúscula, uma minúscula e um número. |
| `VOYAGE_BOOTSTRAP_ADMIN_EMAIL`, `VOYAGE_BOOTSTRAP_ADMIN_PASSWORD`, `VOYAGE_BOOTSTRAP_ADMIN_NAME` | Configuração opcional do administrador de uma base vazia. |
| `MAX_BACKUPS` | Quantidade de snapshots mantidos após cada backup. Padrão `10`. |
| `VOYAGE_DISABLE_WEBHOOK_RETRIES` | Use `1` para desativar o processamento periódico da fila durante testes. |

Para uma instalação acessível pela rede, gere dois segredos independentes executando o comando abaixo duas vezes. Guarde a chave de criptografia separadamente do banco. **Em uma instalação existente, preserve o segredo que cifrou os registros**, inclusive se veio da chave JWT anterior.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

## Docker Compose

Na raiz do projeto, copie [`.env.example`](../.env.example) para `.env`. Defina `NODE_ENV=production` e preencha `VOYAGE_JWT_SECRET` e `VOYAGE_ENC_KEY` com as chaves geradas acima. Para criar o administrador na inicialização, preencha as variáveis de [primeiro acesso](#primeiro-acesso).

```sh
docker compose up -d --build
docker compose ps
docker compose logs --tail 30 voyagecore
```

O [Dockerfile](../Dockerfile) compila a interface na imagem. O [Compose](../docker-compose.yml) publica a porta escolhida em `PORT`, mantém a porta interna em `3333` e fixa o banco em `/app/data/voyage.db`. A pasta `./data` do host guarda o banco e os backups. A verificação de saúde consulta `/api/health`. Para parar, use `docker compose stop`.

## Aplicativo para Windows

No Windows x64, execute `npm run build:exe` com Node.js 24 x64 após instalar as dependências com `npm ci`. O script usa o compilador C# do .NET Framework, recompila a interface e gera o executável em `release/VoyageCore-win-x64/VoyageCore.exe`. Se o script não encontrar o compilador, defina `CSC_PATH` no ambiente com o caminho completo de `csc.exe`.

1. Extraia a pasta inteira em um local gravável e abra `VoyageCore.exe`. O pacote inclui o Node.
2. Complete o primeiro acesso na janela do sistema. Edge ou Chrome abrem a interface em modo aplicativo. Sem os dois, o VoyageCore usa o navegador padrão. O servidor local tenta a porta `3333` e escolhe outra se estiver ocupada.
3. Use o ícone **VoyageCore** na bandeja para abrir o sistema, fazer backup, abrir os dados ou sair. Fechar a última janela do VoyageCore também encerra o servidor local.

O banco e as chaves ficam em `data/voyage.db` e `data/.voyage-secrets.json`, ao lado do executável. Os backups ficam em `data/backups/`. Ao migrar ou restaurar o banco, preserve também as chaves originais. A pasta `data/` continua no lugar ao recompilar o pacote.

## Controle de acesso e limites

- Admin, Gerente e Financeiro podem consultar repasses de fornecedores, fluxo de caixa, DRE, conciliação e resumo fiscal. Para alterar as configurações da agência ou os webhooks, use o perfil Admin ou Gerente. A gestão de usuários e backups exige Admin. O sistema devolve `409` se uma alteração remover o último administrador ativo.
- A auditoria remove chaves de senha, segredo e sessão dos campos gravados e exibidos. Erros internos retornam uma mensagem genérica. Sessões revogadas e expiradas são removidas na autenticação e ao revogar novas sessões.
- O portal aplica 120 solicitações por minuto por IP, compartilhadas entre as rotas públicas. O rastreio tem um limite adicional de dez falhas em 15 minutos e apresenta a mesma mensagem para credenciais inválidas. Notas especiais da lista de quartos e contatos de emergência dos viajantes ficam na operação interna.
- Os relatórios CSV neutralizam textos que poderiam ser interpretados como fórmulas. A importação de extratos aceita até 5.000 lançamentos por arquivo. A cobrança Pix usa valores de 1 a 999.999.999 centavos e a interface só exibe QR Codes no formato gerado pelo VoyageCore. [OWASP sobre CSV](https://owasp.org/www-community/attacks/CSV_Injection)
- Webhooks exigem destinos HTTP ou HTTPS públicos, sem credenciais na URL. O servidor valida os endereços DNS a cada envio e conecta diretamente ao endereço validado. Respostas de redirecionamento são tratadas como falha. Os três segundos de prazo da conexão começam após a resolução DNS. [OWASP sobre SSRF](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)

### Proteção dos dados

Senhas usam scrypt. Os novos números de documentos e de fidelidade usam AES-256-GCM com prefixo `enc:v1:`. Há suporte à leitura de documentos legados em texto simples. A proteção é por campo. O banco e os backups também contêm dados pessoais e segredos de integração.

As listagens exibem números mascarados por padrão. A consulta com `?unmask=true` exige perfil administrador, gerente, consultor ou operacional. Ao trocar o segredo JWT, preserve a chave de criptografia anterior. Se a instalação usava o próprio segredo JWT para cifrar, configure esse valor em `VOYAGE_ENC_KEY` antes da troca.

## Dados pessoais e LGPD

Na **Visão 360º** do CRM, Admin e Gerente podem usar **Exportar Dados (LGPD)**. O download contém os dados do titular, viajantes, documentos mascarados, interações, cotações e reservas. A API expõe o arquivo em `GET /api/customers/:id/lgpd-export` e registra a solicitação na auditoria.

**Anonimizar Titular (LGPD)** exige Admin, confirmação dupla na tela e motivo. Na API, envie `confirm: true` e um `reason` de 5 a 500 caracteres para `POST /api/customers/:id/lgpd-anonymize`. A ação é irreversível no sistema. Ela substitui a identificação do titular e dos viajantes vinculados, elimina seus documentos e registros de fidelidade, limpa dados de contato e notas vinculadas e revoga os links públicos. Reservas, valores a receber e a pagar e a DRE permanecem disponíveis.

Antes de aplicar a ação, avalie a retenção aplicável. O tratamento cobre os campos vinculados na base ativa. Cópias exportadas, backups anteriores, documentos externos e dados pessoais inseridos em campos livres fora desse escopo precisam do procedimento de retenção da agência. [LGPD, arts. 16 e 18](https://www.planalto.gov.br/ccivil_03/_ato2015-2018/2018/lei/l13709.htm)

## Backup e recuperação

1. Como administrador, abra **Equipe & RBAC → Equipe, RBAC & Banco** e use **Gerar backup** ou chame `POST /api/admin/db/backup`. O servidor cria o snapshot com `VACUUM INTO`, reabre o arquivo e verifica a integridade antes de aplicar a rotação por `MAX_BACKUPS`.
2. Consulte `GET /api/admin/db/backups` ou a tabela do painel para ver nome, tamanho e data. Os snapshots ficam em `data/backups/` a partir da pasta de execução. Copie os backups que precisam sobreviver à rotação para armazenamento protegido e guarde a chave separadamente.
3. Para restaurar, pare todos os processos que usam o banco. Preserve o arquivo atual e eventuais arquivos associados `-wal` e `-shm` juntos, em uma pasta separada. Coloque uma cópia do snapshot no caminho configurado, sem arquivos auxiliares da base anterior.
4. Inicie com a chave original. Em `GET /api/admin/db/health`, confira a integridade, `foreign_key_violations`, `backup_count` e as contagens dos registros. Abra uma reserva conhecida e valide a leitura de um documento com um perfil autorizado.

`npm run db:verify` verifica a estrutura das tabelas, a integridade e as chaves estrangeiras. Também cria e reabre um snapshot temporário, removido ao final. Usa o banco indicado por `DB_PATH` ou `data/voyage.db`, quando disponível. Sem banco local, verifica uma base criada para o ensaio.

## Diagnóstico rápido

| Sintoma | Ação |
| --- | --- |
| Tela vazia ou versão antiga | Execute `npm run build:web` na raiz e recarregue o navegador. |
| Porta ocupada | Altere `PORT` no ambiente em uso. Confira se o endereço do navegador corresponde à nova porta. |
| Variáveis do arquivo ignoradas | Inicie com `node --env-file=.env src/server.ts` ou use o Compose. |
| HTTP 401 ou 403 | Confira a sessão e as permissões do perfil para a operação. |
| HTTP 500 | Procure o valor do cabeçalho `X-Request-Id` no evento JSON `http_internal_error`, no terminal do servidor ou em `docker compose logs voyagecore`. O evento registra horário, método e padrão da rota. |
| Voucher indisponível | Confira o status da reserva, a expiração e a revogação do link. |
| Falha ao revelar documentos após restauração | Confira a chave usada para gerar os registros e o caminho da base restaurada. |
