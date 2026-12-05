# Extrator do sistema legado (só leitura)

Leva o histórico da TransMesquita do sistema legado para o TSM: pessoas, pedidos, cotações, viagens,
financeiro e o que mais as listagens dele devolvem. Usa o login da própria empresa. **Não grava nada lá.**

## Por que é seguro

- **Lista fechada:** só os caminhos declarados nos `jobs` são chamados. Qualquer outro é recusado.
- **Palavras de ação bloqueadas:** emitir, cancelar, excluir, gravar, enviar, importar, gerar,
  autorizar, averbar, baixar título e outras. Checadas no caminho, no nome dos parâmetros e no valor
  de `acao`/`op`/`cmd`, ao carregar a configuração e de novo antes de cada pedido. O legado usa GET
  para ações (gerar pedido da NF-e, enviar boleto, consultar NF-e na SEFAZ), por isso a guarda vem
  antes de tudo.
- **Exceção só com motivo escrito:** `reviewedReadOnly: { words, reason }`, quando um filtro de leitura
  tem nome de ação (ex.: `canceladas=N`). Cada exceção vale para o job que a declarou, inclusive
  quando dois jobs usam o mesmo caminho.
- **Só GET**, um pedido por vez, com pausa (`delayMs`), para não pesar no sistema.
- Os GETs usam o header `X-Requested-With: XMLHttpRequest`.
- **O único POST é o login**, num endereço fixo da configuração. Usuário e senha vêm de
  `LEGADO_USUARIO`/`LEGADO_SENHA` (ambiente), nunca de arquivo.

## Uso

```bash
cp tools/legacy-extract/legado.config.example.json tools/legacy-extract/legado.config.json   # fora do git
node tools/legacy-extract/extract.mjs login --config tools/legacy-extract/legado.config.json        # navegador: você entra
LEGADO_USUARIO=... LEGADO_SENHA=... node tools/legacy-extract/extract.mjs login-auto --config ...   # servidor, sem navegador
node tools/legacy-extract/extract.mjs run --config tools/legacy-extract/legado.config.json [--only pedidos,cotacoes]
node tools/legacy-extract/extract.mjs status --config tools/legacy-extract/legado.config.json
```

- **Retomável:** o que já foi baixado não baixa de novo. Páginas vazias são conferidas de novo a cada
  rodada, porque o legado pode ganhar registros durante a contingência.
- **Sessão expirou?** Com `LEGADO_USUARIO`/`LEGADO_SENHA` no ambiente, entra de novo sozinho, uma vez.
  Sem isso, para e pede o `login`.
- **Saída** em `outDir`, fora do git porque contém dado pessoal: um arquivo por mês/página/id, mais o
  `manifest.jsonl` com o sha256 de cada arquivo.
- **Montar a lista de caminhos:** `har-to-config.mjs captura.har` gera um rascunho a partir de uma
  navegação gravada (DevTools → Network → Save all as HAR), já sem os caminhos de ação. Revise cada job.

### Detalhes, documentos e comprovantes

- `split.type: "ids"` lê IDs de `split.idField` nos arquivos de `split.fromJob`, que aceita um nome
  ou uma lista de jobs. `split.listPath` aponta para uma coleção dentro do JSON. Com o caminho vazio,
  uma raiz objeto conta como um item. Para `idField` com vários campos, o primeiro preenchido vale.
  O extrator elimina IDs repetidos.
- `split.where` aplica todas as expressões regulares aos campos do item. Por exemplo,
  `"where": {"temImagens": "^[1-9]"}` seleciona pedidos com imagens.
- `split.fields` mapeia nomes de variáveis para campos do item. `split.lookup` busca outro objeto já
  baixado e mapeia seus campos da mesma forma. `on` é o campo do item de origem, e a busca aceita o
  ID no nome do arquivo do job consultado ou o valor do campo `key`. Coloque os jobs de origem e de
  consulta antes dos jobs que usam esses dados na configuração.
- `split.transforms` normaliza variáveis antes de montar a query. `cpf` conserva ou restaura onze
  dígitos e `unpaddedDigits` remove pontuação e zeros à esquerda.
- `job.vars` define variáveis constantes. `{id}`, as constantes e as variáveis do item ou da junção
  podem ser usadas no caminho e nos valores dos parâmetros.
- Em jobs de arquivos (`format: "file"`), `ext` define a extensão e `expect` confere a assinatura do
  conteúdo (`xml`, `pdf`, `zip`, `jpg` ou `png`). `status` conta as recusas por `conteudo-inesperado`
  e os itens pulados por falta de junção. Uma tela de login num download aciona a reentrada da sessão.

Neste exemplo, `pedido_imagens` contém a lista retornada por `acha_imagens.php`, e `pedido_pessoas`
contém o objeto de `acha_pessoas.php` salvo por ID do pedido. Substitua `EMPRESA` pelo `idalfa` do legado.

```json
{
  "name": "pedido_imagem_arquivo",
  "path": "/mobile/includes/imagens/{idalfa}/pedidos/{anomes}/{id}_{md5}.jpg",
  "format": "file",
  "ext": "jpg",
  "expect": "jpg",
  "vars": {"idalfa": "EMPRESA"},
  "split": {
    "type": "ids",
    "fromJob": "pedido_imagens",
    "listPath": "",
    "idField": "imagemid",
    "fields": {"pedido": "pedido"},
    "lookup": {
      "job": "pedido_pessoas",
      "on": "pedido",
      "key": "pedido",
      "fields": {"anomes": "anomes", "md5": "md5_rand"}
    }
  },
  "fileRef": "pedido:{pedido}"
}
```

O comprovante fica em `pedido_imagem_arquivo/id-<imagemid>.jpg`. A linha dele em `manifest.jsonl`
guarda as variáveis resolvidas em `fields` e a referência `pedido:<codigo>` em `ref`. Mantenha o
manifesto junto das pastas em `outDir` para que a carga consiga associar os comprovantes aos pedidos.

### Cadastro completo do Lonngren

Acrescente os jobs do exemplo ao fim da configuração de extração existente. As listagens
`pessoas`, `clientes`, `motoristas`, `veiculos` e `vendedores` fornecem os IDs dos detalhes.
Se uma listagem usa uma coleção dentro de um objeto, informe o caminho em `split.listPath` no
job de detalhe. `cliente_detalhe` e `cliente_vinculos` selecionam `ultmov` a partir de 2023
nos formatos ISO e brasileiro. Os outros detalhes percorrem a listagem inteira.

`archiveWhole` guarda um registro por ID. Com `archiveList`, uma lista na raiz fica inteira
em `items`, inclusive a lista vazia. Os catálogos usam a chave fixa `all`. O extrator substitui
credenciais por `[removido]` antes de salvar os arquivos do cadastro e o arquivador aplica a
mesma limpeza ao gravar no banco.

Na promoção, use `catalogos,pessoas_detalhe,vendedores_detalhe,clientes_detalhe,motoristas_detalhe,veiculos_detalhe,usuarios`
para simular ou aplicar os detalhes. `--only vendedores` continua disponível para a listagem
e também promove o detalhe quando arquivado. O resumo da etapa de clientes mostra
`edi_configurado`, e as linhas correspondentes são marcadas no CSV.

## Depois de baixar: carregar no TSM

O comando carrega os jobs na ordem de listagens, detalhes, XMLs e arquivos binários.

```bash
DATABASE_URL=... node tools/legacy-extract/load.mjs --config tools/legacy-extract/legado.config.json
```

1. **Listagens JSON/CSV** usam `archiveKey` (simples ou composta) e descartam linhas de totais por `metaKey`.
2. **Detalhes JSON** com `archiveWhole: true` guardam o objeto inteiro e suas coleções no `LegacyRecord`,
   usando o ID do nome do arquivo como `legacyKey`. Para detalhes que continuam em linhas, `archiveIdField`
   pode acrescentar o ID de origem a cada linha.
3. **XMLs fiscais** com `ext: "xml"` são carregados no `ExternalFiscalDocument`. Use `fiscalRef: "cte"`
   ou `fiscalRef: "mdfe"` para gravar a referência pelo ID do arquivo (por exemplo, `cte:182466`).
   Jobs com `ext: "zip"` passam pelo `unzip` antes da importação. A conferência fica em
   `conferencia-fiscal.csv` na pasta do job. Eventos são aplicados depois dos documentos de cada carga.
4. **PDFs e imagens** (`ext: "pdf"`, `"jpg"`, `"png"`) vão para o object storage configurado no TSM,
   com metadados no `LegacyFile`. Para DACTE e DAMDFE, configure `fileRef: "cte:{id}"` e
   `fileRef: "mdfe:{id}"`, respectivamente. A referência une o PDF ao XML importado. A carga lê o
   manifesto e usa a chave fixa `legado/<entity>/<legacyKey>.<ext>`. Arquivos com o mesmo SHA-256
   são reaproveitados.

Se num mesmo arquivo a chave se repetir com conteúdo diferente, o importador **recusa** em vez de
perder linha. Exemplo real: um cliente com várias unidades usa `codigo+documento`, e uma viagem com
vários MDF-e usa `numero+manifesto`. As respostas do legado vêm em ISO-8859-1. O extrator guarda os
bytes originais (o sha256 vale como evidência) e o importador converte.

Ou job a job:

```bash
node server/dist/scripts/importLegacyArchive.js pedidos  research/legado/extract/pedidos
node server/dist/scripts/importLegacyArchive.js cotacoes research/legado/extract/cotacoes
node server/dist/scripts/importLegacyArchive.js financeiro_receitas research/legado/extract/financeiro_receitas --key codigo
node server/dist/scripts/importLegacyArchive.js viagem_itens research/legado/extract/viagem_itens --whole
node server/dist/scripts/importExternalFiscal.js research/legado/extract/cte_xml --legacy-ref-prefix cte
node server/dist/scripts/importLegacyFiles.js cte_dacte research/legado/extract/cte_dacte --ref-prefix cte
node server/dist/scripts/importLegacyFiles.js pedido_imagem_arquivo research/legado/extract/pedido_imagem_arquivo --ref-prefix pedido --ref-field pedido
node server/dist/scripts/importLegacyMasterData.js persons pessoas.csv --dry-run    # cadastros vivos
```

**XML de CT-e:** o job de download em lote por emitente e mês (`split.months` + `forEachId` vindo do
job de empresas) baixa um `.zip` por emitente/mês. Emitente sem movimento no mês volta com zip vazio.

### Promover o arquivo para cadastros reais

Arquivar guarda cada linha como veio. A **promoção** lê o arquivo (`LegacyRecord`) e cria/preenche os
cadastros reais do TSM, para a produção já nascer organizada. Roda por padrão no fim do `load.mjs`
(`--no-promote` pula; `--only-promote` roda só ela; `--dry-run` simula e não grava nada).

```bash
node tools/legacy-extract/load.mjs --config legado.config.json --only-promote --dry-run --report promocao.csv
node tools/legacy-extract/load.mjs --config legado.config.json --only-promote --report promocao.csv
# ou direto, por etapa:
node server/dist/scripts/promoteLegacyArchive.js [--dry-run] [--only clientes,tarifas] [--report arquivo.csv]
```

| Etapa | Lê | Vira no TSM |
|---|---|---|
| `pessoas` | pessoas | `Person` (CPF/CNPJ com os zeros restaurados e DV conferido, nome, fantasia, cidade, UF, bairro) |
| `clientes` | clientes | `Account` + `AccountCompany` (um código de cliente = uma conta; cada CNPJ/CPF = uma empresa da conta; tags `legado`, `legado:cliente:<código>` e a situação de crédito) |
| `motoristas` | motoristas | `Driver` (CPF; sem telefone/CNH: o legado não os lista) |
| `veiculos` | veiculos | `VehicleUnit` (placa, cavalo/reboque pelo texto do tipo, proprietário pelo documento) |
| `rotas` | rotas | `PricingRoute` |
| `tarifas` | tarifas | `PricingTable` GENERAL |
| `tabelas_clientes` | tabelas_clientes | `PricingTable` SPECIAL ligada à `Account` |
| `contatos` | cotacoes | `PersonContact` e `AccountContact` (e-mail e telefone do contato das cotações) |
| `vendedores` | vendedores | `PersonContact` com o e-mail do vendedor |

Regras: identidade pela chave natural (CPF/CNPJ, placa, `legado:<tipo>:<chave>` no `code` das tabelas);
**só preenche lacuna, nunca sobrescreve** o que já está no TSM; rodar de novo não muda nada. O relatório
(`--report`) tem uma linha por item com o motivo de cada recusa e **contém CPF/CNPJ: não versionar**.
`agentes` (contas de cobrança da empresa) e `empresas` (emitentes fiscais) não são promovidos.

Tabela de preço: o que tem campo no TSM é mapeado (unidade e valor do frete, frete mínimo, ad valorem e
GRIS por R$ 1.000, pedágio, despacho, outros, cubagem, ICMS incluso). O que **não** tem equivalente (faixas
de peso com valor fixo, ademe, devolução, reentrega, limite de valor da NF, "somar faixas com as taxas",
prazo) aparece no relatório em "sem equivalente"; se mudaria o preço calculado, a tabela é criada
**inativa** para revisão, nunca com preço adivinhado. A alíquota de ICMS do legado vem da UF na emissão e
não é migrada: tabela sem ICMS incluso fica com `icmsPercent` vazio.

As listagens de pessoas e clientes do legado **não trazem telefone nem e-mail**. Os contatos vêm das
cotações (contato que pediu a cotação, ligado ao cliente da cotação) e do e-mail do vendedor. Para ter o
cadastro completo (CEP, rua, IE, telefones), é preciso incluir no extrator o detalhe de cada pessoa.

O histórico fica em **Gestão → Sistema → Histórico do legado**, pesquisável depois que a assinatura
acabar.

## Testes

```bash
node --test tools/legacy-extract/extract.test.mjs
```


## Coexistência e rodadas incrementais

Em `LEGADO_CONFIG_B64`, mantenha os caminhos GET, os parâmetros e os vínculos que já foram revisados.
Declare `sync: "hourly"`, `sync: "daily"` ou `sync: false` em cada job. Configurações anteriores
recebem os padrões por nome definidos em `syncPlan.mjs`. A configuração privada continua sendo a
fonte dos endpoints. O exemplo inclui o contrato confirmado de `pedido_evolucao`.

- **Horária** — `pedidos`, `pedidos_canceladas`, `notas`, `ctes` (inclui empresa MIN), XML e
  DACTE por ID, `financeiro_receitas`, `viagens`, `viagens_canceladas`, detalhes das viagens,
  XML do MDF-e, `cotacoes`, `coletas` e detalhes do pedido. As listagens de movimentos paginadas
  usam divisão por mês.
- **Diária** — listas paginadas e detalhes de cadastros, emitentes, tarifas, catálogos, usuários
  e agentes. A promoção dos cadastros considera chaves criadas ou alteradas desde o início da
  rodada pendente. Usuários do Lonngren permanecem referenciados no histórico.
- **Janela** — `syncMonths` vale por job. O padrão global é 2. A sincronização refaz o mês corrente
  e os meses anteriores até o primeiro dia de `agora - syncMonths`, no fuso de São Paulo.
  `financeiro_receitas` usa 12 por padrão para alcançar baixas de títulos antigos. Ajuste a janela
  se houver movimentos que permaneçam abertos por mais tempo.
- **Detalhes** — a linha de origem e os campos usados na junção compõem o `srcHash`. IDs inéditos
  ou com hash diferente são baixados. `split.refreshWhile` define uma janela adicional de IDs
  abertos, com `dateField` em `dd/mm/aaaa`, `refreshDays` e alternativas `anyOf` de expressões
  regulares. Cada alternativa exige que todos os campos casem. Campo ausente equivale a vazio.
  `refreshWhile: null` desativa a atualização repetida. Revise os nomes das flags e os limites
  na configuração privada. Os padrões são 7 dias para pedidos e 30 para viagens.
- **Arquivos opcionais** — configure `syncOptionalStatuses` e/ou `syncOptionalContent: true`
  apenas para retornos já verificados como ausência esperada no job. Os demais erros de
  download deixam a rodada como falha e a carga pode aproveitar os arquivos legíveis.
- **Trava e retomada** — `run` e `sync` compartilham `extract.lock`. Se ocupado, o extrator
  retorna código 3. O workflow anota a rodada como adiada. Um PID encerrado permite retomada.
  `iniciar` grava `last-only.txt` no volume. Após reinício do worker, a próxima rodada retoma
  em segundo plano um `run.log` interrompido, usando a mesma lista registrada. Para uma
  extração iniciada antes de existir `last-only.txt`, execute `iniciar` com a lista original.
- **Carga** — `--changed-since` usa o SHA-256 e a data do manifesto. O ciclo mantém o cursor
  da última rodada incompleta para reprocessar de forma idempotente. Relatórios detalhados da
  promoção ficam no diretório privado `/app/legacy-data/sync-reports` do worker.

```bash
node tools/legacy-extract/extract.mjs sync --config legado.config.json --tier hourly
node tools/legacy-extract/load.mjs --config legado.config.json --changed-since 2026-12-04T10:00:00Z
```

A ação manual **sincronizar** aceita `hourly` ou `daily`. O agendamento roda a cada hora no
minuto 7 e diariamente às 06:37 UTC se `LEGADO_SYNC_ATIVO=true`, no alvo `LEGADO_SYNC_ALVO`
(padrão staging). Sistema → Legado mostra a última configuração observada pelo workflow.
É possível fornecer `LEGADO_SYNC_ATIVO` também ao ambiente da API para publicar o estado atual,
inclusive depois de desativar a agenda. Uma execução diária manual é útil para conferir os
cadastros antes de iniciar as horárias.

### Corrigir a evolução já carregada

`pedido_evolucao` lê apenas `evolucao`, com `archiveKey: "evolucaoid"` e
`archiveIdField: "pedido"`. A chave armazenada é `pedido|evolucaoid`. Cada arquivo válido
substitui o detalhe do seu ID. Uma lista `evolucao: []` remove os eventos daquele pedido.
`cat_ocorrencias` fornece o catálogo de tipos de ocorrência.

Após aplicar a migração e manter a configuração revisada no worker, use **carregar** com
`cat_ocorrencias,pedido_evolucao` para reler **todos** os arquivos de evolução disponíveis.
Em seguida, rode **promover** com `catalogos,clientes_tsm,pedidos`, primeiro em simulação e
depois em modo real. Isso repara também os pedidos fora da janela incremental. Confira
`removed`, o histórico de um pedido com entrega, o de um pedido sem entrega e o CSV.
As linhas de `OrderHistory` com origem no TSM são preservadas.

### Numeração e virada

Pedidos e minutas do TSM começam em **1.000.001**. Pedidos de teste podem ser criados durante
a coexistência. Minutas são liberadas após a virada, com numeração do Hub ou do Emitente.
A presença de qualquer documento no arquivo fiscal externo do CNPJ bloqueia CT-e e MDF-e
por esse CNPJ durante a coexistência, em todas as séries e ambientes. Na virada, pare a
emissão no Lonngren, faça a última sincronização, confira o histórico importado e os MDF-e
abertos e registre o horário em Sistema → Legado → Virada. Informe o último número usado
no mesmo CNPJ, modelo, série e ambiente antes de emitir no TSM. Desfazer a virada reativa a guarda.

Para um MDF-e aberto vindo do Lonngren, o TSM usa o XML autorizado no arquivo fiscal, o
protocolo e o certificado A1 de um emitente do CNPJ e ambiente originais. Após a virada,
o encerramento usa o serviço de eventos da SVRS e registra o protocolo quando confirmado.
Associe o destino a um Hub do TSM para conferir estoque. Sem Hub de destino identificado,
o ADMIN pode concluir a viagem e encaminhar o encerramento fiscal pela fila existente.

### Viagens de entrega sem MDF-e próprio

Uma viagem sem chegada fica em andamento dentro de `viagem_capa.split.refreshWhile.refreshDays`
(30 dias por padrão). Uma viagem mais antiga sem chegada entra concluída no histórico, com
aviso no relatório e data de chegada em branco. A sincronização atualiza a viagem quando o
Lonngren informa a chegada. `LEGADO_TRIP_OPEN_DAYS` pode sobrescrever a janela na promoção.

O tipo vem de `coleta_entrega` ou da rota. O importador reconhece rótulos explícitos, como
`ENTREGA`, e rotas que mencionam entrega. Configure códigos confirmados no cliente pela
variável `LEGADO_TRIP_TYPE_MAP`. Ela recebe um JSON com mapas opcionais `coleta_entrega` e
`rota`. Exemplo de estrutura com códigos ilustrativos

```json
{"coleta_entrega":{"CODIGO_LOCAL":"DELIVERY"},"rota":{"ROTA_MISTA":"TRANSFER_DELIVERY"}}
```

Quando o tipo não pode ser identificado, o importador registra a viagem como transferência
e sinaliza o caso no relatório para viagens sem MDF-e próprio. A chave de cobertura fica
em `OrderLeg.legacyCoveringMdfeKey`, consultável nas pernas retornadas pelo detalhe da
viagem. Ela aponta para o MDF-e confirmado no arquivo fiscal da viagem anterior do mesmo
pedido. Casos sem cobertura inequívoca ficam sem chave e aparecem no relatório. Só MDF-e
próprio com situação `A` e autorização arquivada entra aberto para encerramento fiscal.
