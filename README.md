# Sistema de Gestão para Agências de Viagens

Sistema completo de gestão para pequenas e médias agências de viagens. A equipe envia a cotação por link e converte a proposta aprovada em reserva. Na própria reserva, acompanha os pagamentos, conversa em tempo real no TeamTalk & Inbox e confere o que falta para o embarque.

No **portal do viajante**, o cliente pode pedir ajustes na proposta, consultar a reserva, salvar o voucher em PDF e solicitar vagas em viagens de grupo.

[Início rápido](#iniciar-localmente) · [Documentação](#documentação) · [Desenvolvimento](#desenvolver-e-verificar) · [Histórico de mudanças](CHANGELOG.md)

## O que a agência pode fazer

| Área | Recursos |
| --- | --- |
| Atendimento | Cadastrar clientes e passageiros, guardar documentos e agendar retornos comerciais. |
| Comunicação (TeamTalk & Inbox) | Conversas diretas, grupos, comunidades e canais por reserva/cotação em tempo real (SSE), Inbox privada estilo Linear (Lista e Quadro, prioridade, situação e favoritos), anexos PDF validados no servidor, cartões de contato/reserva e enquetes. |
| Vendas | Montar roteiros, calcular preços em diferentes moedas, aplicar descontos e revisar propostas. |
| Viagens em grupo | Publicar pacotes na vitrine, gerenciar a lista de espera e converter pedidos em reservas. |
| Operação | Distribuir quartos, registrar bilhetes e apólices, conferir pendências de embarque e emitir vouchers. |
| Financeiro | Gerar cobranças Pix, conciliar extratos, controlar repasses e comissões e acompanhar reembolsos. |
| Administração & PWA | Perfis RBAC, grupos de liberação, reset de senha com troca obrigatória, trilha de auditoria imutável, tema claro/escuro e aplicativo PWA instalável com notificações. |
| Pós-venda | Registrar ocorrências durante a viagem e coletar a avaliação do cliente após o retorno. |

## Iniciar localmente

Use **Node.js 24** e **npm**. Na raiz do projeto, execute os comandos abaixo.

```sh
npm ci
npm run build:web
npm start
```

Abra [http://127.0.0.1:3333](http://127.0.0.1:3333). Em uma instalação nova, a tela **Primeiro acesso** permite cadastrar a agência e criar a conta de administrador. Se já houver usuários, entre com sua conta. Para encerrar o servidor, pressione `Ctrl+C`.

Para conhecer o fluxo de uma venda pelo terminal, execute `npm run cli`. A demonstração usa um banco em memória e preserva os dados da agência.

### Outras formas de executar

- [Windows x64](docs/INSTALACAO.md#aplicativo-para-windows) — como gerar e abrir o pacote portátil com o Node.js incluído.
- [Docker Compose](docs/INSTALACAO.md#docker-compose) — como configurar as chaves, iniciar o serviço e manter os dados fora do contêiner.

## Documentação

| Objetivo | Guia |
| --- | --- |
| Acompanhar uma venda, conferir o embarque ou conciliar um pagamento | [Operação da agência](docs/OPERACAO.md) |
| Configurar o ambiente, administrar acessos ou restaurar o banco | [Instalação e administração](docs/INSTALACAO.md) |
| Integrar outro sistema ou receber notificações de eventos | [API REST e webhooks](docs/API.md) |
| Entender os perfis, as regras de negócio e os estados de uma reserva | [36 casos de uso](docs/USE_CASE_ANALYSIS.md) |
| Alterar o código, usar dados de exemplo ou rodar os testes | [Guia de contribuição](CONTRIBUTING.md) |

## Desenvolver e verificar

O servidor executa TypeScript no Node.js 24 e usa SQLite por meio de `node:sqlite`. O mesmo processo serve a API REST e a interface web. O código da interface fica em [web/src](web/src/) e a compilação gera os arquivos de [public/dist](public/dist/).

Para verificar uma alteração depois de instalar as dependências, execute a sequência abaixo.

```sh
npm run lint
npm run typecheck
npm run build:web
npm test
```
