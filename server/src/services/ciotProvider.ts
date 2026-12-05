import type { CiotProvider as CiotProviderName } from '@prisma/client';
import { createAilogCiotProvider, type AilogEmitter } from './ailog/ailogCiotProvider.js';
import type { AilogCiotDetails } from './ailog/ailogCiotMapper.js';
import {
    cancelarCiot, consultarStatusCiot, encerrarCiot, obterCiotPdf, submitCiotToEfrete,
} from './efrete/efreteCiotEmit.js';
import { buildCiotPayload, type CiotMapperInput } from './efrete/efreteCiotMapper.js';
import type { EfreteEmitter } from './efrete/efreteConfig.js';

export type CiotEmitter = EfreteEmitter & Partial<AilogEmitter>;
export type CiotProviderInput = CiotMapperInput & { ailog?: AilogCiotDetails };

export interface CiotSearchResult {
    exists: boolean;
    codigoIdentificacaoOperacao?: string;
    protocoloServico?: string;
    estado?: 'EmViagem' | 'Encerrado' | 'Cancelado';
}
export interface CiotOperation {
    codigoIdentificacaoOperacao: string;
    protocoloServico?: string;
}

export interface CiotProvider {
    searchByClientId(idOperacaoCliente: string, matrizCnpj: string): Promise<CiotSearchResult>;
    emit(input: CiotProviderInput, beforeSubmit?: () => Promise<void>): Promise<CiotOperation & { payload: object; raw: object }>;
    close(operation: CiotOperation, weight?: number | null): Promise<void>;
    cancel(operation: CiotOperation, reason: string): Promise<void>;
    receiptPdf(operation: CiotOperation): Promise<string>;
    lookupCarrier?(input: CiotCarrierLookup): Promise<{ rntrcAtivo?: boolean }>;
}

export interface CiotCarrierLookup {
    documento: string;
    rntrc?: string;
    documentoInteressado?: string;
}

const efreteDeps = { consultarStatusCiot, submitCiotToEfrete, obterCiotPdf };

export function ciotOperationEnvironment(provider: CiotProviderName, emitter: CiotEmitter, original?: string | null) {
    if (original === 'PRODUCAO' || original === 'HOMOLOGACAO') return original;
    return provider === 'AILOG' ? emitter.ailogEnvironment ?? 'HOMOLOGACAO' : emitter.efreteEnvironment;
}

export function createCiotProvider(
    provider: CiotProviderName | undefined,
    emitter: CiotEmitter,
    originalEnvironment: string | null,
    deps = efreteDeps,
): CiotProvider {
    if (provider === 'AILOG') return createAilogCiotProvider(emitter, originalEnvironment);

    const operationEmitter = { ...emitter, efreteEnvironment: ciotOperationEnvironment('EFRETE', emitter, originalEnvironment) };
    return {
        searchByClientId: (id, matriz) => deps.consultarStatusCiot(id, matriz, operationEmitter),
        emit: async (input) => {
            const payload = buildCiotPayload(input);
            return { ...await deps.submitCiotToEfrete(payload, operationEmitter), payload };
        },
        close: (op, weight) => encerrarCiot(op.codigoIdentificacaoOperacao, emitter, originalEnvironment, weight),
        cancel: (op, reason) => cancelarCiot(op.codigoIdentificacaoOperacao, reason, emitter, originalEnvironment),
        receiptPdf: (op) => deps.obterCiotPdf(op.codigoIdentificacaoOperacao, operationEmitter),
    };
}
