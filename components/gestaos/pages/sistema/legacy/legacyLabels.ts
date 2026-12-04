import { money } from '../../../lib/format';

/** Nome amigável de cada tipo guardado do legado (o nome do job, em minúsculas). */
export const ENTITY_LABELS: Record<string, string> = {
    pedidos: 'Pedido',
    pedidos_canceladas: 'Pedido cancelado',
    ctes: 'CT-e',
    notas: 'Nota fiscal',
    notas_canceladas: 'Nota fiscal cancelada',
    viagens: 'Viagem',
    viagens_canceladas: 'Viagem cancelada',
    viagem_capa: 'Capa da viagem',
    viagem_itens: 'Itens da viagem',
    viagem_mdfes: 'MDF-e da viagem',
    viagem_ciot: 'CIOT',
    viagem_financas: 'Finanças da viagem',
    pedido_pessoas: 'Partes do pedido',
    pedido_coleta: 'Coleta',
    pedido_evolucao: 'Rastreamento',
    pedido_imagens: 'Comprovantes',
    cotacoes: 'Cotação',
    coletas: 'Coleta',
    financeiro_receitas: 'Receita',
    financeiro_despesas: 'Despesa',
    jornadas: 'Jornada',
    pessoas: 'Pessoa',
    motoristas: 'Motorista',
    clientes: 'Cliente',
    veiculos: 'Veículo',
    rotas: 'Rota',
    tarifas: 'Tarifa',
    vendedores: 'Vendedor',
    empresas: 'Empresa',
};

export const entityLabel = (entity: string): string => ENTITY_LABELS[entity] ?? entity;

/** Tipos que abrem o dossiê, com o tipo de dossiê correspondente. */
export const DOSSIER_ENTITIES: Record<string, 'pedido' | 'viagem' | 'cte'> = {
    pedidos: 'pedido',
    pedidos_canceladas: 'pedido',
    viagens: 'viagem',
    viagens_canceladas: 'viagem',
    ctes: 'cte',
};

export const FIELD_LABELS: Record<string, string> = {
    // pedido
    codigo: 'Código', codigo_auto: 'Código do CT-e', usuario: 'Usuário', status: 'Situação', dtsolic: 'Solicitado em', hrsolic: 'Hora da solicitação',
    remnom: 'Remetente', remuf: 'UF do remetente', desnom: 'Destinatário', desuf: 'UF do destinatário', tomador: 'Tomador', expnom: 'Expedidor',
    rednom: 'Redespacho', coleta_form: 'Coleta', faturado: 'Faturado', kgs: 'Peso (kg)', peso_real: 'Peso real (kg)', peso_cub: 'Peso cubado (kg)',
    metro3: 'Volume (m³)', rota: 'Rota',
    // cte
    empresa: 'Empresa', numero: 'Número', dt_emissao: 'Emitido em', cfop: 'CFOP', frete_valor: 'Frete', advalorem: 'Ad valorem', despacho: 'Despacho',
    outros: 'Outros', icms: 'ICMS', total: 'Total', duplicata: 'Duplicata', pedido: 'Pedido', tipo_frete: 'Tipo de frete', aliq: 'Alíquota',
    volumes: 'Volumes', peso_faturado: 'Peso faturado (kg)', valor_nfs: 'Valor das notas', gris: 'GRIS', pedagio: 'Pedágio', statuscan: 'Situação',
    cnpjres: 'CNPJ do responsável', municipios: 'Municípios', nome: 'Nome', cliente: 'Cliente',
    // nota
    nfiscalid: 'Código da nota', volume: 'Volumes', peso: 'Peso (kg)', m3: 'Volume (m³)', valor: 'Valor', temxml: 'Tem XML', cnpjdes: 'CNPJ do destinatário',
    chave_nfe: 'Chave da NF-e', dtemissao: 'Emitida em', dtentrega: 'Entregue em', descid: 'Cidade do destino', natureza: 'Natureza', dtcoleta: 'Coletado em',
    dataoco: 'Data da ocorrência', descoco: 'Ocorrência',
    // viagem
    veiculo: 'Veículo', dtsaida: 'Saída', hrsaida: 'Hora da saída', dtchegada: 'Chegada', dias: 'Dias', frete: 'Frete', manifesto: 'Manifesto',
    mdfesit: 'Situação do MDF-e', ciot_status: 'Situação do CIOT', carta: 'Carta-frete', ciot: 'CIOT',
    // capa
    motorista: 'Motorista', carreta: 'Carreta', dt_saida: 'Saída', dt_chegada: 'Chegada', km_saida: 'Km de saída', km_chegada: 'Km de chegada',
    adiantamento: 'Adiantamento', nro_averbacao: 'Averbação', cartafrete: 'Carta-frete', tr_nome: 'Cavalo', tr_documento: 'Documento do cavalo',
    ca_nome: 'Carreta', mt_nome: 'Motorista', mt_documento: 'CPF do motorista', mt2_nome: '2º motorista', observacoes: 'Observações', contatos: 'Contatos',
    // itens e MDF-e
    notas: 'Notas', ctes: 'CT-e', manifestos: 'Manifestos', itemid: 'Item', notafiscal: 'Nota fiscal', nomerem: 'Remetente', cidrem: 'Cidade do remetente',
    ufrem: 'UF do remetente', nomedes: 'Destinatário', ciddes: 'Cidade do destinatário', ufdes: 'UF do destinatário', ocorrencia: 'Ocorrência',
    sequencial: 'Sequencial', averbado_atm: 'Averbado (AT&M)', protoc_atm: 'Protocolo AT&M', remete: 'Remetente', destino: 'Destino',
    manifid: 'Código do MDF-e', serie: 'Série', chave: 'Chave', protocolo: 'Protocolo', cidade1: 'Cidade de origem', ufo: 'UF de origem',
    cidade2: 'Cidade de destino', ufd: 'UF de destino', emissora: 'Emissora', alertas: 'Alertas',
    // financeiro
    recdes: 'Receita/Despesa', historico: 'Histórico', documento: 'Documento', pessoa: 'Pessoa', desconto: 'Desconto', juros: 'Juros', multa: 'Multa',
    pago: 'Pago', dtemis: 'Emissão', dtvencto: 'Vencimento', dtpago: 'Pago em', situacao: 'Situação', nronfse: 'NFS-e', conta: 'Conta',
    // cotação
    data: 'Data', remetente: 'Remetente', destinatario: 'Destinatário', cid_coleta: 'Cidade da coleta', est_coleta: 'UF da coleta',
    cid_calculo: 'Cidade do cálculo', est_calculo: 'UF do cálculo', mercadoria: 'Mercadoria', vol: 'Volumes', cubagem: 'Cubagem', valor_nf: 'Valor da nota',
    final: 'Valor final', aprovada: 'Aprovada',
    // outros
    viagem: 'Viagem', pessoaid: 'Código da pessoa',
};

/** Rótulo do campo; sem rótulo conhecido, mostra o nome cru. */
export const fieldLabel = (key: string): string => FIELD_LABELS[key] ?? key;

const MONEY_KEY = /(^|_)(valor|frete|total|advalorem|despacho|outros|icms|gris|pedagio|adiantamento|desconto|juros|multa|pago|duplicata|final)(_|$)|^valor_nfs?$/;

/** Campos de valor/frete/total: números com cara de dinheiro viram R$. */
export const isMoneyField = (key: string): boolean => MONEY_KEY.test(key);

const DATE_LIKE = /^(\d{2}\/\d{2}\/\d{4}|\d{4}-\d{2}-\d{2})/;

function parseNumber(raw: string): number | null {
    const t = raw.trim();
    if (!/^-?\d[\d.,]*$/.test(t)) return null;
    const n = t.includes(',') ? Number(t.replace(/\./g, '').replace(',', '.')) : Number(t);
    return Number.isFinite(n) ? n : null;
}

/** Valor de um campo simples, pronto para mostrar. Datas ficam como vieram; dinheiro vira R$. */
export function formatLegacyValue(key: string, value: unknown): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'boolean') return value ? 'Sim' : 'Não';
    if (typeof value === 'object') return JSON.stringify(value);
    const text = String(value).trim();
    if (!text || DATE_LIKE.test(text) || text.startsWith('R$')) return text;
    if (isMoneyField(key)) {
        const n = parseNumber(text);
        if (n != null) return money(n);
    }
    return text;
}

export const isEmptyValue = (value: unknown): boolean =>
    value === null || value === undefined || (typeof value === 'string' && !value.trim())
    || (Array.isArray(value) && value.length === 0)
    || (typeof value === 'object' && !Array.isArray(value) && value !== null && Object.keys(value).length === 0);

/**
 * Prefere o `*edt` (já formatado pelo legado): `valoredt` vale no lugar de `valor`.
 * Devolve os pares campo/valor na ordem original, sem vazios e sem duplicatas.
 */
export function visibleEntries(data: Record<string, unknown>): Array<{ key: string; value: unknown; formatted: boolean }> {
    const out: Array<{ key: string; value: unknown; formatted: boolean }> = [];
    for (const [key, value] of Object.entries(data)) {
        if (key.endsWith('edt') && key.length > 3) {
            const base = key.slice(0, -3);
            if (base in data) continue; // entra no lugar do campo base
            if (!isEmptyValue(value)) out.push({ key: base, value, formatted: true });
            continue;
        }
        const edt = data[`${key}edt`];
        if (!isEmptyValue(edt)) out.push({ key, value: edt, formatted: true });
        else if (!isEmptyValue(value)) out.push({ key, value, formatted: false });
    }
    return out;
}

/** Resumo de uma linha: os primeiros campos preenchidos, com rótulo legível, para reconhecer o registro. */
export function summarizeLegacy(data: Record<string, unknown>, max = 6): string {
    return visibleEntries(data)
        .filter((e) => typeof e.value !== 'object')
        .slice(0, max)
        .map((e) => `${fieldLabel(e.key)}: ${(e.formatted ? String(e.value) : formatLegacyValue(e.key, e.value)).slice(0, 40)}`)
        .join(' · ');
}
