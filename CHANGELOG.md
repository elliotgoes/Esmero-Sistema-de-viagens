# Histórico de mudanças do VoyageCore

## Em desenvolvimento

- O provisionamento de dados de demonstração pede uma senha definida para a instalação. A demonstração em memória usa uma senha gerada a cada execução.
- A troca rápida de abas na reserva mantém a última seleção, mesmo quando uma resposta anterior chega atrasada. Cada aba busca seus dados específicos quando aberta.
- Respostas HTTP 500 inesperadas incluem a referência `X-Request-Id` para localizar o evento no terminal do servidor ou nos logs do Docker Compose.
- Ao encerrar, o servidor dá às entregas de webhook em andamento o tempo restante do prazo de desligamento para registrar o resultado.
- O GitHub Actions verifica instalações limpas em Linux e Windows, confere os arquivos compilados da interface, audita as dependências e testa a inicialização com Docker Compose. O Dependabot acompanha atualizações de npm e GitHub Actions.
