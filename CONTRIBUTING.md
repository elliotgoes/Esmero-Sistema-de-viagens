# Contribuir com o VoyageCore

[Início rápido](README.md#iniciar-localmente) · [Dados de exemplo](#dados-de-exemplo) · [Arquitetura](#arquitetura-e-manutenção) · [Histórico](CHANGELOG.md)

## Verificação local

Use Node.js 24 e npm. Na raiz do repositório, execute os comandos abaixo. Os testes usam bancos SQLite temporários e serviços locais.

```sh
npm ci
npm run lint
npm run typecheck
npm run build:web
npm test
```

No Windows x64, use `npm run build:exe` no lugar de `npm run build:web`. Ele também compila a interface e prepara o executável e o Node portátil usados nos testes.

Ao corrigir um defeito, cubra a situação no teste mais próximo do fluxo alterado. Edite a interface em `web/src/` e os estilos em `public/styles/`. Após alterar o TypeScript da interface, recompile e versione os arquivos de `public/dist/`, inclusive a remoção do JavaScript correspondente a fontes excluídas. Reinicie o servidor após alterar o backend.

## Dados de exemplo

Use `npm run cli` para simular uma venda no terminal em um banco em memória. Para testar a interface com dados de exemplo, use uma base separada da instalação da agência.

1. Em um ambiente de desenvolvimento, deixe as variáveis `VOYAGE_BOOTSTRAP_ADMIN_*` vazias. Defina uma `VOYAGE_ENC_KEY` exclusiva para os exemplos e uma `VOYAGE_DEMO_PASSWORD` de pelo menos dez caracteres, com uma maiúscula, uma minúscula e um número.
2. Execute `npm run seed:demo`. Se a senha estiver no arquivo `.env`, use `node --env-file=.env src/demo_seed_cli.ts`. A carga preenche `data/voyage-demo.db` quando a base está vazia.
3. Defina `DB_PATH=./data/voyage-demo.db` no ambiente e execute `npm start`. Se você configurou o caminho no `.env`, use `node --env-file=.env src/server.ts`.
4. Entre como `admin@voyagecore.local`. As cinco contas de exemplo usam a senha da primeira carga. Remova a senha do ambiente após a carga.

Use a mesma `VOYAGE_ENC_KEY` na carga e na execução do servidor para poder ler os documentos de exemplo. Consulte a [configuração do ambiente](docs/INSTALACAO.md#configurar-o-ambiente).

## Arquitetura e manutenção

O mesmo processo HTTP serve a interface e a API. A interface usa módulos ES e rotas por hash. Cada operação de negócio passa pelo serviço do módulo e usa a conexão SQLite criada na inicialização.

| Onde procurar | Responsabilidade |
| --- | --- |
| `src/server.ts`, `src/startup.ts`, `src/app.ts` | Inicialização, composição dos serviços e encerramento. |
| `src/seed.ts`, `src/demo_seed_cli.ts` | Dados de exemplo usados em testes e no comando explícito de desenvolvimento. |
| `src/http.ts`, `src/http_routes/`, `src/http_transport.ts`, `src/openapi.ts` | Rotas, autenticação HTTP, limites de tentativas, CORS, CSP, cache, gzip e especificação. |
| `src/modules/` | Identidade, CRM, catálogo, cotações, reservas, financeiro, operações e webhooks. |
| `src/database.ts`, `src/audit.ts` | Tabelas, índices, migrações, transações e registro de ações. |
| `src/security.ts`, `src/share_links.ts`, `src/ical.ts` | Senhas e sessões, criptografia de campos, links públicos e calendário. |
| `web/src/main.ts`, `web/src/router.ts`, `web/src/api.ts`, `web/src/views/` | Navegação, acesso à API e telas. O build gera `public/dist/`. |
| `desktop/` | Compilação do pacote portátil e inicializador do Windows. |
| `tests/` | Testes de regras, HTTP, arquivos da interface e fluxos integrados com SQLite em memória. |

Ao alterar uma regra, confira o serviço, os perfis autorizados, os dados públicos e a tela que consome a resposta. Para mudanças de banco, use migrações idempotentes e teste a abertura de uma cópia de base antiga. As tabelas de pacotes e documentos se chamam `package_templates` e `travel_documents`.

Execute `npm run db:verify` para conferir a integridade do SQLite e a criação de um backup temporário. Consulte o [procedimento de recuperação](docs/INSTALACAO.md#backup-e-recuperação) e a [referência da API](docs/API.md).

## Integração contínua

O [GitHub Actions](.github/workflows/ci.yml) executa as verificações em Linux e Windows em cada pull request e em cada envio à branch `main`. A interface é recompilada do zero. A verificação falha se os arquivos gerados divergirem dos que estão em `public/dist/`.

No Linux, o fluxo também executa `npm audit --audit-level=high` e inicia o Docker Compose com chaves temporárias para verificar a saúde da API, o primeiro acesso e os arquivos da interface. O [Dependabot](.github/dependabot.yml) verifica semanalmente as versões dos pacotes npm e das ações do GitHub.
