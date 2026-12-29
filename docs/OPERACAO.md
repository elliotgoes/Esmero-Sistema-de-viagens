# Operação da agência

[Início](../README.md) · [Portal do viajante](#portal-do-viajante) · [Vitrine de pacotes](#vitrine-de-pacotes) · [Financeiro](#financeiro)

## Da primeira consulta ao embarque

1. **Configure a agência.** Em **Equipe & RBAC → White-Label & CADASTUR**, o administrador ou gerente informa nome, CNPJ, CADASTUR, contatos, cor e rodapé. Confira a identidade visual em uma proposta, um voucher e um recibo.
2. **Cadastre o cliente e os passageiros no CRM.** O cliente é o titular da compra. Vincule os viajantes, registre documentos e programas de fidelidade e agende retornos comerciais. A busca global abre com `Ctrl+K`. A agenda reúne os compromissos da operação.
3. **Prepare o catálogo.** Cadastre fornecedores, serviços e taxas de câmbio com spread e IOF. Para grupos, defina datas, capacidade, vagas extras, inclusões, exclusões e faixas de desconto.
4. **Monte a cotação.** Adicione itens, roteiro e, se aplicável, um código promocional. Confira o preço e envie. Se o desconto exceder o limite do consultor, a cotação fica em `aguardando_aprovacao` até a liberação. Acompanhe as propostas em lista ou no quadro Kanban.
5. **Registre a decisão do cliente.** Compartilhe a proposta para aprovação ou pedido de ajuste. Use **Revisar** para substituir a versão anterior e **Duplicar** para iniciar uma cotação independente em rascunho. Converta a cotação aprovada em reserva.
6. **Organize a viagem.** Vincule os passageiros à reserva, distribua os quartos e registre os localizadores (PNRs), bilhetes e apólices. Ao atualizar os PNRs, a reserva pendente passa a confirmada quando há serviços ativos e todos estão confirmados ou emitidos. Separe notas internas de orientações com visibilidade `cliente`.
7. **Concilie os valores.** Gere as parcelas a receber, registre pagamentos e emita recibos. Use um vale-presente para abater parte ou a totalidade de uma parcela. Consulte os pagamentos a fornecedores, as comissões e a demonstração do resultado (DRE) da reserva.
8. **Confira o embarque.** Abra o checklist, resolva os bloqueios e revise os avisos. O voucher fica disponível a partir da confirmação. Durante a viagem, registre ocorrências. Após o retorno, colete a avaliação do cliente (NPS).

### Como interpretar os estados

| Situação | O que verificar |
| --- | --- |
| Pacote com 20 vagas e 2 extras | O painel mostra `aberto` até a 19ª vaga, `overbooking` com 20 ou 21 ocupadas e `lotado` com 22. A vitrine oferece apenas as vagas regulares e aceita pedidos em lista de espera. |
| Reserva confirmada com pendências | A confirmação dos serviços e o checklist são independentes. Passageiros ou localizadores ausentes, problemas documentais e parcelas em atraso podem bloquear o embarque. |
| Aviso de seguro | Em viagem internacional, o sistema aceita um item de seguro ativo ou uma apólice ativa que cubra da partida ao retorno, inclusive. Uma apólice parcial, sozinha, mantém o aviso. |
| Passaporte em viagem internacional | O checklist aplica a regra interna de vencimento mínimo de seis meses após o retorno. |
| Passageiros de um pacote | A lista mostra quantas vagas da reserva estão ocupadas. Quando todas estiverem ocupadas, remova o passageiro que será substituído antes de incluir outro. A troca mantém as vagas da reserva. |
| Serviço cancelado dentro da reserva | A conta em aberto do fornecedor é encerrada e sai do custo. O preço ao cliente não muda: se houver devolução, abra um pedido de reembolso. Reativar o serviço reabre a conta. |
| Cancelamento | Confira a multa e o saldo que voltará ao cliente. Se o saldo mudar antes da confirmação, reabra a prévia e revise os valores. O cancelamento libera somente as vagas daquela reserva e retira os links de voucher e calendário do rastreio. |
| Pedido de reembolso | Informe motivo, valor e modalidade. O pedido começa em `solicitado`. Gerente, financeiro ou administrador podem analisar, aprovar, rejeitar ou processar. `processado` registra a devolução ou o crédito em carteira. O pedido termina com o processamento ou a rejeição. |

## Portal do viajante

| Página | Acesso e conteúdo |
| --- | --- |
| `/#/public/proposal/<token>` | Proposta com preço de venda, roteiro e resposta do cliente. Custos e margens internos ficam fora da proposta. |
| `/#/public/voucher/<token>` | Serviços, PNRs, bilhetes, quartos, roteiro, apólices e orientações ao cliente. Permite imprimir o voucher, salvá-lo em PDF e baixar o calendário. |
| `/#/public/track` | Exige código da reserva e e-mail cadastrado ou quatro últimos dígitos do CPF/CNPJ. Exibe status, serviços, resumo do checklist e acesso ao voucher quando há link ativo. |
| `/#/public/packages` | Vitrine de pacotes publicados pela agência, com filtros, preços e formulário de pedido. |

O checklist público mostra se há bloqueios e quantas pendências e avisos existem. Os detalhes por passageiro ficam na consulta interna. O rastreio limita falhas por IP a dez em uma janela de 15 minutos.

Os botões do WhatsApp preparam mensagens para compartilhar propostas, vouchers e recibos. Confira o destinatário antes de enviar. Qualquer pessoa com o link ativo de uma proposta ou de um voucher pode abri-lo. O calendário inclui embarque, retorno e dias do roteiro e pode conter localizadores, bilhetes e apólices.

## Vitrine de pacotes

### Publicar a viagem

Em **Catálogo & Câmbio → Pacotes em Grupo & Waitlist**, cadastre ou edite a viagem. Marque **Publicar na Vitrine** e informe o resumo, os destaques e o número máximo de parcelas. Antes de compartilhar o endereço, confira quais pacotes estão visíveis. Na migração, os pacotes existentes ficam publicados por padrão.

Use **Copiar link da vitrine** a partir do endereço público da agência. Um link que começa com `127.0.0.1` ou `localhost` só funciona na máquina que executa o sistema.

### Receber um pedido

O viajante filtra os pacotes por nome, destino e disponibilidade. Antes de enviar o pedido, confere as datas, o que está incluído, os descontos e o total. O servidor recalcula o preço no envio.

- **Com vagas disponíveis**, o pedido recebe um código `PED-AAAA-NNNN` e gera um alerta no painel. As vagas ficam reservadas até a conversão ou o cancelamento. Se os dados do Pix estiverem completos e o valor estiver dentro do limite, o viajante recebe um código para pagar o total. A equipe confere o extrato para dar baixa. O parcelamento é combinado com a agência.
- **Sem vagas para todo o grupo**, a tela mostra a posição na lista de espera. Nessa etapa não há cobrança Pix.

### Converter o pedido em reserva

Em **Catálogo & Câmbio → Pedidos da Vitrine**, os perfis Admin, Gerente e Consultor podem filtrar a fila, iniciar o atendimento, cancelar ou selecionar **Converter em reserva**.

Na conversão, o sistema vincula ou cria o titular, lança o item, confirma a ocupação das vagas e gera uma parcela pendente. Em operação própria, registra o custo sem criar repasse a fornecedor externo.

Se o comprador não informar o CPF, o sistema procura o titular pelo contato ou cria um cadastro pendente com identificador interno. A [exportação e a anonimização de dados](INSTALACAO.md#dados-pessoais-e-lgpd) incluem os pedidos vinculados a um titular.

Para integrar uma vitrine externa, consulte as [rotas de pacotes e pedidos](API.md#pacotes-e-pedidos).

## Financeiro

### Cobrar via Pix

Preencha a chave Pix, o nome e a cidade do recebedor em **Equipe & RBAC → White-Label & CADASTUR**. Em **Financeiro Duplo → Contas a Receber**, selecione **Cobrar via Pix** para gerar o QR Code e o código Copia e Cola pelo saldo da parcela.

Propostas com reserva vinculada, vouchers e recibos com saldo aberto também podem exibir a cobrança. O sistema gera o código estático localmente no padrão BR Code. **Confirme o pagamento pelo extrato** antes de dar baixa. [Manual do Banco Central](https://www.bcb.gov.br/estabilidadefinanceira/pix-normas)

### Conciliar extratos

1. Em **Banco e conciliação**, cadastre a conta e informe o saldo inicial.
2. Importe um OFX em reais ou um CSV com as colunas `data;descricao;valor`, como em `2026-12-05;Pix recebido;1200,00`. O sistema identifica lançamentos repetidos pela conta e pelo identificador do extrato. Em CSV sem identificador, compara data, valor, descrição e ordem das ocorrências iguais no arquivo.
3. Revise as sugestões. O sistema compara o saldo em aberto, o sentido do lançamento e a diferença de até cinco dias entre as datas. Também é possível procurar uma correspondência de mesmo valor fora desse intervalo.
4. Confirme a correspondência. O sistema registra a baixa e atualiza o saldo conciliado na mesma transação.

### Como o sistema faz as contas

| Conta | Regra |
| --- | --- |
| Arredondamento | Os valores são guardados em centavos e meio centavo sobe: 15% de R$ 0,50 dá R$ 0,08. |
| Preço do serviço | O custo na moeda original é convertido pelo câmbio com spread e recebe o IOF. Sobre esse custo entram o markup e a taxa fixa e sai o desconto do serviço. |
| Total da cotação | A faixa de grupo e o cupom incidem sobre a soma dos serviços. O desconto extra informado no envio soma-se aos dois. Só os descontos dados à mão contam para a alçada do consultor. |
| Taxa de pagamento | Sem taxa informada, o cartão de crédito usa 3,2% e os demais meios não têm taxa. Vale o meio usado em cada pagamento, não o previsto na parcela. |
| Comissão | Percentual do consultor sobre a venda menos devoluções, fornecedores e taxas. É liberada quando o cliente quita a viagem e acompanha as mudanças até ser paga. |
| Multa de cancelamento | Sobre o valor da viagem: 10% com 30 dias ou mais de antecedência, 25% de 15 a 29 dias, 50% de 7 a 14 e 80% com menos de 7. O que o cliente pagou acima da multa volta como reembolso ou crédito. |
| Caixa líquido | Valores recebidos menos reembolsos, taxas, repasses e comissões pagas. |
| Datas | Vencimentos, validades, multas e meses seguem o horário de Brasília. |

### Conferir o resumo para NFS-e

Em **Resumo fiscal (NFS-e)**, selecione o mês e baixe em CSV ou JSON. O relatório usa regime de caixa. A base operacional de intermediação é a receita recebida menos os reembolsos pagos ao cliente e os repasses pagos a fornecedores no período. O uso de crédito da carteira não entra como receita, porque esse dinheiro já foi contado quando o cliente pagou a viagem original. Confira a natureza da operação, os documentos dos fornecedores e as regras do município antes de usar valores na declaração ou emissão. [Orientações do Portal Nacional da NFS-e](https://www.gov.br/nfse/pt-br/perguntas-frequentes/teste-do-perguntas)
