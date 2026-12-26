# Regras de Engenharia e Design — Painel da Agência × TeamTalk

Guia de referência para pessoas e agentes de IA que trabalham neste repositório.

## Fonte única de Design System

- Os tokens visuais oficiais ficam em `public/design-tokens.json` e `public/styles/tokens.css`.
- Paleta base (identidade TeamTalk): primária `#ff9900` (hover `#ec7211`, texto sobre primária `#0f141a`), barra superior e menu escuro `#161d26`, foco e links `#006ce0`, fundo `#f5f5f5`, além de tema escuro via `:root[data-theme="dark"]` e `color-scheme`.
- Respeite alvos de toque mínimos (`--toque-minimo: 44px`, `--toque-confortavel: 48px`), foco visível de `3px`, `prefers-reduced-motion: reduce` e contraste AA.
- Não crie cores hardcoded paralelas nos componentes; use sempre os tokens de `public/styles/tokens.css`. A customização White-Label da agência (`agency_settings.brand_color`) ajusta automaticamente o contraste de `--brand-on-primary`.

## Regras de segurança e negócio

- **Participação estrita no TeamTalk:** leitura de mensagens, enquetes e download de anexos PDF verificam participação na conversa no servidor — inclusive para perfis `admin`.
- **Anexos PDF:** validar extensão `.pdf`, assinatura binária `%PDF-` e limite de 5 MB no servidor; registrar auditoria em upload e download.
- **Senhas e primeiro acesso:** senhas provisórias (`must_change_password = 1`) bloqueiam rotas de operação até a troca efetiva. Nunca armazene segredos, chaves ou tokens no código-fonte ou em logs.
- **OpenAPI:** toda rota registrada via `add(...)` em `src/http.ts` ou `src/http_routes/*.ts` deve manter paridade com `/api/openapi.json` e exigir autenticação quando privada.
- **PWA / Service Worker:** nunca fazer cache de `/api/*` em `public/sw.js`.

## Fluxo de verificação antes de concluir

Execute na raiz do repositório antes de abrir PR:

```sh
npm run lint
npm run typecheck
npm run build:web
npm test
```

## Branches e commits

- Trabalhe em uma branch dedicada (`feat/...`, `fix/...`, `docs/...`), nunca direto em `main`.
- Escreva commits objetivos em português descrevendo o que mudou.
