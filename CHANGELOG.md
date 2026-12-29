# Histórico de mudanças

## Em desenvolvimento

- **Conferência das contas**: revisão de preços, descontos, parcelas, taxas, comissões, cancelamentos, caixa e relatórios. As regras estão em [Como o sistema faz as contas](docs/OPERACAO.md#como-o-sistema-faz-as-contas).
  - **Cotações**: faixa de grupo, cupom e desconto extra são recalculados a cada mudança e não se apagam nem se acumulam. O cupom volta a ficar disponível quando a cotação é rejeitada ou expira. Os serviços da reserva e as linhas da proposta somam o total. A alçada também vale no aceite pelo portal público.
  - **Financeiro**: reembolsos saem do caixa, do resumo fiscal e do DRE. Crédito de carteira não conta como dinheiro novo. A taxa segue o meio usado em cada pagamento, e a comissão acompanha a margem até ser paga. Parcela vencida aparece no caixa sem depender da varredura.
  - **Reservas e indicadores**: cancelar um serviço encerra a conta a pagar dele. Para serviços cancelados antes desta versão, reative e cancele de novo. Vagas seguradas pela vitrine saem das vagas livres. Revisões de cotação não reduzem mais a taxa de conversão.
  - **Telas**: `1.500` vale R$ 1.500,00, e texto que não é um valor é recusado em vez de virar zero. Vencimentos, validades e meses seguem o horário de Brasília.
  - Na primeira inicialização, um banco de versão anterior recebe as colunas novas com o histórico preenchido. Faça um backup antes de atualizar.
  - O CSV do resumo fiscal ganhou a coluna `devoluções`, entre a receita e os repasses.
- **Design System TeamTalk integrado ao sistema**: paleta unificada (`#FF9900`, `#161D26`, `#006CE0`, `#F5F5F5`) com tokens estruturados em `public/design-tokens.json`, modo escuro via `color-scheme`, alvos de toque 44–48 px, skip link, barra superior escura com **Menu Conta** acessível e navegação inferior dedicada no celular.
- **Melhorias operacionais e financeiras**: reserva avulsa (`POST /api/bookings`), exportação CSV da lista de quartos (`GET /api/bookings/:id/rooms.csv`), edição/cancelamento de apólices de seguro, cadastro rápido de fornecedor direto na cotação, suporte a adultos/crianças e parcelamento na vitrine com expiração automática de pedidos em 48 h, e proteção transacional de saldo reembolsável.
- **Módulo TeamTalk & Inbox (`/teamtalk`)**: conversas diretas, grupos, comunidades e canais vinculados a reservas/cotações com atualização em tempo real via SSE, **Quadro Inbox estilo Linear** (situação, prioridade e favoritos privados por usuário), confirmação de leitura efetiva por destinatário, respostas citadas, menu `+` com **anexos PDF validados pela assinatura `%PDF-`** no servidor (com auditoria e autorização estrita por participação), compartilhamento de cartões de cliente/colega/reserva e **enquetes interativas**.
- **Conta, Segurança & Administração**: nova tela **Minha Conta (`/account`)**, **reset administrativo de senha** (`POST /api/users/:id/reset-password`) com troca obrigatória no próximo acesso e **Grupos de Liberação** integrados à criação de canais e à Trilha de Auditoria.
- **PWA & Notificações**: `manifest.webmanifest`, ícones SVG/PNG 192/512, Service Worker (`public/sw.js`) sem cache de APIs autenticadas, central de notificações em tempo real na barra superior e suporte a Web Notifications.
- O provisionamento de dados de demonstração pede uma senha definida para a instalação. A demonstração em memória usa uma senha gerada a cada execução.
- A troca rápida de abas na reserva mantém a última seleção, mesmo quando uma resposta anterior chega atrasada. Cada aba busca seus dados específicos quando aberta.
- Respostas HTTP 500 inesperadas incluem a referência `X-Request-Id` para localizar o evento no terminal do servidor ou nos logs do Docker Compose.
- Ao encerrar, o servidor dá às entregas de webhook em andamento o tempo restante do prazo de desligamento para registrar o resultado.
- O GitHub Actions verifica instalações limpas em Linux e Windows, confere os arquivos compilados da interface, audita as dependências e testa a inicialização com Docker Compose. O Dependabot acompanha atualizações de npm e GitHub Actions.
