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
