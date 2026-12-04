import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import { assertSeriesFreeFromLegacy, type LegacySeriesScope } from './fiscal/external/numberingStatus.js';
import { TSM_OWN_NUMBER_FLOOR } from './orderNumberFloor.js';

async function reserveMinuta(db: Prisma.TransactionClient, table: 'Hub' | 'FiscalEmitter', id: string): Promise<number> {
    const model = table === 'Hub' ? Prisma.raw('"Hub"') : Prisma.raw('"FiscalEmitter"');
    const [row] = await db.$queryRaw<Array<{ lastMinutaNumber: number }>>`
        UPDATE ${model} SET "lastMinutaNumber" = GREATEST("lastMinutaNumber", ${TSM_OWN_NUMBER_FLOOR}) + 1,
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE id = ${id} RETURNING "lastMinutaNumber"
    `;
    if (!row) throw new AppError('Emissor da minuta não encontrado.', 404);
    return row.lastMinutaNumber;
}

export const getNextMinutaNumber = (hubId: string, db: Prisma.TransactionClient = prisma) => reserveMinuta(db, 'Hub', hubId);
export const getNextFiscalEmitterMinutaNumber = (emitterId: string, db: Prisma.TransactionClient = prisma) => reserveMinuta(db, 'FiscalEmitter', emitterId);

export async function reserveFreightFiscalNumber(scope: LegacySeriesScope & { model: 'CTE' | 'DCE' }, hubId: string, emitterId: string | null, tx: Prisma.TransactionClient) {
    const field = scope.model === 'CTE' ? 'lastCteNumber' : 'lastDceNumber';
    if (emitterId) {
        await tx.$queryRaw`SELECT id FROM "FiscalEmitter" WHERE id = ${emitterId} FOR UPDATE`;
        const emitter = await tx.fiscalEmitter.findUniqueOrThrow({
            where: { id: emitterId }, select: { lastCteNumber: true, lastDceNumber: true, cteSeries: true, environment: true },
        });
        if (emitter.cteSeries !== scope.series || emitter.environment !== scope.environment) {
            throw new AppError('Série ou ambiente do emitente alterados. Atualize o cálculo antes de emitir.', 409);
        }
        await assertSeriesFreeFromLegacy(tx, scope, emitter[field] + 1);
        return (await tx.fiscalEmitter.update({ where: { id: emitterId }, data: { [field]: { increment: 1 } } }))[field];
    }
    await tx.$queryRaw`SELECT id FROM "Hub" WHERE id = ${hubId} FOR UPDATE`;
    const hub = await tx.hub.findUniqueOrThrow({ where: { id: hubId }, select: { lastCteNumber: true, lastDceNumber: true } });
    await assertSeriesFreeFromLegacy(tx, scope, hub[field] + 1);
    return (await tx.hub.update({ where: { id: hubId }, data: { [field]: { increment: 1 } } }))[field];
}

// --- DTOs para Minuta e CT-e ---

export interface DocumentoParteDto {
    nome: string;
    document: string;
    ie?: string | null;
    endereco?: string;
    municipio?: string;
    uf?: string;
    cep?: string;
    fone?: string | null;
}

export interface DocumentoEmitenteDto extends DocumentoParteDto {
    rntrc?: string | null;
}

export interface DocumentoMercadoriaDto {
    produtoPredominante: string;
    pesoBruto: number;
    pesoFaturado: number;
    volumes: number;
    cubagemM3: number;
    valorTotal: number;
}

export interface DocumentoFreteComponentesDto {
    freightBase: number;
    adValorem: number;
    gris: number;
    toll: number;
    dispatch: number;
    others: number;
    icms: number;
    cityFee?: number;
}

export interface MinutaPayloadDto {
    numero: number;
    serie?: number;
    documentLabel: 'MINUTA' | 'DACTE';
    watermark?: string;
    modelo?: string;
    chaveAcesso?: string | null;
    codigoBarras?: string | null;
    qrCodeUrl?: string | null;
    protocolo?: string | null;
    autorizacaoEm?: string | null;
    tipoServico: string;
    cfop: string | null;
    cst?: string | null;
    origemPrestacao: string;
    destinoPrestacao: string;
    emitente: DocumentoEmitenteDto;
    remetente: DocumentoParteDto | null;
    destinatario: DocumentoParteDto | null;
    tomador: DocumentoParteDto | null;
    expedidor: DocumentoParteDto | null;
    recebedor: DocumentoParteDto | null;
    mercadoria: DocumentoMercadoriaDto;
    componentesFrete: DocumentoFreteComponentesDto;
    freightTotal: number;
    valorReceber?: number;
    icmsBase?: number;
    icmsAliquota?: number;
    icmsValor?: number;
    impostos?: {
        icms?: { cst?: string | null; base: number; aliquota: number; valor: number };
        ibsCbs?: { cst?: string | null; classTrib?: string | null; base?: number; valorIbs?: number; valorCbs?: number };
    };
    ide?: {
        naturezaOperacao: string;
        modal: string;
        tipoCte: string;
        tipoServico: string;
        dataHoraEmissao: string;
        ambiente: string;
    };
    observacoes?: string | null;
    documentosOriginarios?: Array<{ tipo: string; cnpjEmitente?: string; serieNumero: string; chaveNFe?: string | null }>;
    recibo?: {
        declaracao: string;
        documentoNumero: string;
    };
}

/** Formato genérico para envio à API de CT-e (SEFAZ/agregador). */
export interface CtePayloadDto {
    numero: number;
    serie?: number;
    documentLabel?: 'MINUTA' | 'DACTE';
    watermark?: string;
    modelo?: string;
    chaveAcesso?: string | null;
    codigoBarras?: string | null;
    qrCodeUrl?: string | null;
    protocolo?: string | null;
    autorizacaoEm?: string | null;
    tipoServico: string;
    cfop: string | null;
    cst?: string | null;
    origemPrestacao: string;
    destinoPrestacao: string;
    emitente: DocumentoEmitenteDto;
    remetente: DocumentoParteDto | null;
    destinatario: DocumentoParteDto | null;
    tomador: DocumentoParteDto | null;
    expedidor: DocumentoParteDto | null;
    recebedor: DocumentoParteDto | null;
    mercadoria: DocumentoMercadoriaDto;
    componentesFrete: DocumentoFreteComponentesDto;
    valorTotal: number;
    valorReceber?: number;
    icms?: { base: number; aliquota: number; valor: number };
    impostos?: MinutaPayloadDto['impostos'];
    ide?: MinutaPayloadDto['ide'];
    observacoes?: string | null;
    documentosOriginarios?: Array<{ tipo: string; cnpjEmitente?: string; serieNumero: string; chaveNFe?: string | null }>;
}

function personToParteDto(p: { legalName: string; document: string; stateRegistration?: string | null; address?: string | null; neighborhood?: string | null; number?: string | null; city?: string | null; state?: string | null; cep?: string | null } | null): DocumentoParteDto | null {
    if (!p) return null;
    const endereco = [p.address, p.number, p.neighborhood].filter(Boolean).join(', ');
    return {
        nome: p.legalName,
        document: p.document,
        ie: p.stateRegistration ?? null,
        endereco: endereco || undefined,
        municipio: p.city ?? undefined,
        uf: p.state ?? undefined,
        cep: p.cep ?? undefined,
    };
}

function hubPersonToEmitenteDto(hub: { name: string; code: string; phone?: string | null; rntrc?: string | null }, person: { legalName: string; document: string; stateRegistration?: string | null; address?: string | null; neighborhood?: string | null; number?: string | null; city?: string | null; state?: string | null; cep?: string | null }): DocumentoEmitenteDto {
    const base = personToParteDto(person)!;
    return {
        ...base,
        rntrc: hub.rntrc ?? null,
    };
}

/** Monta o payload para Minuta (documento interno). */
export function buildMinutaPayload(params: {
    calc: {
        originCity: string | null;
        destCity: string | null;
        cfop: string | null;
        cst?: string | null;
        tipoFrete: string | null;
        observacoes: string | null;
        volumes: number;
        weight: number;
        effectiveWeight: number | null;
        cubage: number | null;
        nfValue: number;
        commodity: string | null;
        freightTotal: number;
        breakdown: unknown;
        icmsValue: number | null;
    };
    order: {
        freightTerm: string | null;
        remetentePerson: { legalName: string; document: string; stateRegistration?: string | null; address?: string | null; neighborhood?: string | null; number?: string | null; city?: string | null; state?: string | null; cep?: string | null } | null;
        destinatarioPerson: { legalName: string; document: string; stateRegistration?: string | null; address?: string | null; neighborhood?: string | null; number?: string | null; city?: string | null; state?: string | null; cep?: string | null } | null;
        consignatarioPerson: { legalName: string; document: string; stateRegistration?: string | null; address?: string | null; neighborhood?: string | null; number?: string | null; city?: string | null; state?: string | null; cep?: string | null } | null;
        expedidorPerson: { legalName: string; document: string; stateRegistration?: string | null; address?: string | null; neighborhood?: string | null; number?: string | null; city?: string | null; state?: string | null; cep?: string | null } | null;
        invoicesRel?: Array<{ nfNumber: string; type: string; nfKey?: string | null; nature?: string | null }>;
        collectionData?: unknown;
    };
    hub: { name: string; code: string; phone?: string | null; rntrc?: string | null };
    person: { legalName: string; document: string; stateRegistration?: string | null; address?: string | null; neighborhood?: string | null; number?: string | null; city?: string | null; state?: string | null; cep?: string | null };
    numero: number;
    serie?: number;
    ambiente?: string;
    documentLabel?: 'MINUTA' | 'DACTE';
    chaveAcesso?: string | null;
    protocolo?: string | null;
    autorizacaoEm?: string | null;
    qrCodeUrl?: string | null;
    /** Apenas impressão/preview: marca dágua de rascunho e número “—” quando numero === 0 */
    previewDraft?: boolean;
}): MinutaPayloadDto {
    const { calc, order, hub, person, numero } = params;
    const tomador = order.freightTerm === 'CIF'
        ? order.remetentePerson
        : order.freightTerm === 'FOB'
            ? order.destinatarioPerson
            : (order.consignatarioPerson ?? order.destinatarioPerson);

    const breakdown = (calc.breakdown as Record<string, number>) || {};
    const componentes: DocumentoFreteComponentesDto = {
        freightBase: breakdown.freightBase ?? 0,
        adValorem: breakdown.adValorem ?? 0,
        gris: breakdown.gris ?? 0,
        toll: breakdown.toll ?? 0,
        dispatch: breakdown.dispatch ?? 0,
        others: breakdown.others ?? 0,
        ...(breakdown.cityFee > 0 ? { cityFee: breakdown.cityFee } : {}),
        icms: breakdown.icms ?? calc.icmsValue ?? 0,
    };

    const pesoFaturado = calc.effectiveWeight ?? calc.weight;

    const natureFromNfe = order.invoicesRel?.find(
        (inv) => inv.type === 'NFE' && typeof inv.nature === 'string' && inv.nature.trim().length > 0,
    )?.nature?.trim();
    const produtoPredominante = [natureFromNfe, calc.commodity?.trim()].find((s) => Boolean(s && String(s).trim())) || 'Não informado';

    const docs = order.invoicesRel?.map((inv) => ({
        tipo: inv.type === 'NFE' ? 'NF-E' : 'OUTRAS',
        serieNumero: inv.nfNumber,
        chaveNFe: inv.nfKey?.trim() ? inv.nfKey.trim() : null,
    })) ?? [];

    const previewDraft = Boolean(params.previewDraft);
    const watermarkDefault = params.documentLabel === 'DACTE'
        ? (params.ambiente === 'HOMOLOGACAO' ? 'CT-E EMITIDO EM AMBIENTE DE HOMOLOGAÇÃO - SEM VALOR FISCAL' : undefined)
        : 'MINUTA - SEM VALOR FISCAL';
    const watermarkPreview = params.documentLabel === 'DACTE'
        ? 'PRÉ-VISUALIZAÇÃO – LAYOUT CT-e (não autorizado / rascunho)'
        : 'PRÉ-VISUALIZAÇÃO – MINUTA NÃO EMITIDA';

    return {
        numero,
        serie: params.serie ?? 1,
        documentLabel: params.documentLabel ?? 'MINUTA',
        watermark: previewDraft ? watermarkPreview : watermarkDefault,
        modelo: '57',
        chaveAcesso: params.chaveAcesso ?? null,
        codigoBarras: params.chaveAcesso ?? null,
        qrCodeUrl: params.qrCodeUrl ?? null,
        protocolo: params.protocolo ?? null,
        autorizacaoEm: params.autorizacaoEm ?? null,
        tipoServico: calc.tipoFrete || 'Normal',
        cfop: calc.cfop,
        cst: calc.cst ?? null,
        origemPrestacao: calc.originCity || '',
        destinoPrestacao: calc.destCity || '',
        emitente: hubPersonToEmitenteDto(hub, person),
        remetente: personToParteDto(order.remetentePerson),
        destinatario: personToParteDto(order.destinatarioPerson),
        tomador: personToParteDto(tomador),
        expedidor: personToParteDto(order.expedidorPerson),
        recebedor: null,
        mercadoria: {
            produtoPredominante,
            pesoBruto: calc.weight,
            pesoFaturado,
            volumes: calc.volumes,
            cubagemM3: calc.cubage ?? 0,
            valorTotal: calc.nfValue,
        },
        componentesFrete: componentes,
        freightTotal: calc.freightTotal,
        valorReceber: calc.freightTotal,
        icmsBase: calc.freightTotal - (calc.icmsValue ?? 0),
        icmsAliquota: calc.icmsValue ? 12 : 0,
        icmsValor: calc.icmsValue ?? undefined,
        impostos: {
            icms: {
                cst: calc.cst ?? null,
                base: calc.freightTotal - (calc.icmsValue ?? 0),
                aliquota: calc.icmsValue ? 12 : 0,
                valor: calc.icmsValue ?? 0,
            },
        },
        ide: {
            naturezaOperacao: 'TRANSPORTE RODOVIARIO DE CARGAS',
            modal: 'Rodoviário',
            tipoCte: 'Normal',
            tipoServico: calc.tipoFrete || 'Normal',
            dataHoraEmissao: new Date().toISOString(),
            ambiente: params.ambiente ?? 'OPERACIONAL',
        },
        observacoes: calc.observacoes,
        documentosOriginarios: docs.length ? docs : undefined,
        recibo: {
            declaracao: 'Declaro que recebi os volumes deste documento em perfeito estado.',
            documentoNumero: previewDraft && numero === 0 ? '—' : String(numero),
        },
    };
}

/** Monta o payload para CT-e (envio à API fiscal). */
export function buildCtePayload(params: Parameters<typeof buildMinutaPayload>[0]): CtePayloadDto {
    const m = buildMinutaPayload({ ...params, documentLabel: 'DACTE' });
    return {
        numero: m.numero,
        serie: m.serie,
        documentLabel: 'DACTE',
        watermark: m.watermark,
        modelo: m.modelo,
        chaveAcesso: m.chaveAcesso,
        codigoBarras: m.codigoBarras,
        qrCodeUrl: m.qrCodeUrl,
        protocolo: m.protocolo,
        autorizacaoEm: m.autorizacaoEm,
        tipoServico: m.tipoServico,
        cfop: m.cfop,
        cst: m.cst,
        origemPrestacao: m.origemPrestacao,
        destinoPrestacao: m.destinoPrestacao,
        emitente: m.emitente,
        remetente: m.remetente,
        destinatario: m.destinatario,
        tomador: m.tomador,
        expedidor: m.expedidor,
        recebedor: m.recebedor,
        mercadoria: m.mercadoria,
        componentesFrete: m.componentesFrete,
        valorTotal: m.freightTotal,
        icms: m.icmsValor != null ? { base: m.freightTotal - m.icmsValor, aliquota: 12, valor: m.icmsValor } : undefined,
        ide: m.ide,
        impostos: m.impostos,
        valorReceber: m.valorReceber,
        observacoes: m.observacoes,
        documentosOriginarios: m.documentosOriginarios,
    };
}
