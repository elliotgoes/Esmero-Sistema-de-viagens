# Contribuir com o VoyageCore

Use Node.js 24 e instale as dependências com `npm ci`. Para trabalhar com dados de exemplo, siga a seção [Desenvolver e verificar](README.md#desenvolver-e-verificar) e use um banco separado da instalação da agência.

| Mudança | Onde começar |
| --- | --- |
| Regra de negócio | Serviços em `src/modules/` |
| Rota da API | `src/http.ts` para autenticação e despacho, `src/http_routes/` para rotas por domínio |
| Tela ou interação | `web/src/views/`, com as abas de reservas em `web/src/views/bookings/` |
| Estilos | `public/styles/` |
| Pacote portátil Windows | `desktop/` |

## Verificação local

1. Execute `npm run lint` e `npm run typecheck`.
2. Recompile com `npm run build:web` no Linux ou `npm run build:exe` no Windows x64. Versione os arquivos gerados em `public/dist/` junto com a mudança de interface, inclusive a remoção do JavaScript correspondente a fontes removidas.
3. Rode `npm test`. Ao corrigir um defeito, cubra a situação no teste mais próximo do fluxo alterado. A suíte usa serviços locais e bancos SQLite temporários.

O [histórico de mudanças](CHANGELOG.md) reúne correções e novidades que afetam quem usa, instala ou mantém o sistema.

O GitHub Actions verifica Linux e Windows, incluindo o build do executável portátil e a inicialização com Docker Compose. Consulte a execução do commit quando precisar localizar uma falha de lint, build, testes ou divergência em `public/dist/`.
