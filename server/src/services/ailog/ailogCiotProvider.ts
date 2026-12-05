import type { FiscalEnvironment } from '@prisma/client';
import { openSecret } from '../../lib/secretBox.js';
import type { CiotCarrierLookup, CiotOperation, CiotProvider } from '../ciotProvider.js';
import { AppError } from '../../middleware/errorHandler.js';
import { buildAilogCiotPayload } from './ailogCiotMapper.js';

export interface AilogEmitter {
    ailogEnvironment: FiscalEnvironment;
    ailogAccessKeyEncrypted: string | null;
}

export class AilogApiError extends Error {
    constructor(message: string, readonly rejected = false, readonly httpStatus?: number) {
        super(message);
        this.name = 'AilogApiError';
    }
}

const urls = {
    HOMOLOGACAO: 'https://way-hml.webrouter.com.br/AilogBankService',
    PRODUCAO: 'https://way.webrouter.com.br/AilogBankService',
};
const path = '/api/ciot/v3';
const receiptPath = '/crud/crud/portal/ciot/v3/recibo';

export function ailogAccessKeyFor(emitter: Partial<AilogEmitter>): string {
    if (emitter.ailogAccessKeyEncrypted) {
        try {
            return openSecret(emitter.ailogAccessKeyEncrypted);
        } catch {
            throw new AppError('Não foi possível ler a chave AILOG do emitente fiscal. Confira a configuração da credencial.', 503);
        }
    }
    throw new AppError('Configure a chave AILOG do emitente fiscal antes de operar o CIOT.', 503);
}

type AilogResponse = {
    idOperacaoTransporte?: unknown;
    idViagemCliente?: unknown;
    mensagens?: unknown;
    mensagem?: unknown;
    message?: unknown;
    motivoRejeicao?: unknown;
    protocolo?: unknown;
    numeroProtocolo?: unknown;
    status?: unknown;
    dataHoraEmissao?: unknown;
    rntrcAtivo?: unknown;
};

function responseObject(value: unknown): AilogResponse {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function responseMessage(value: unknown, safeText: (value: unknown) => string) {
    const response = responseObject(value);
    return [response.motivoRejeicao, ...Array.isArray(response.mensagens) ? response.mensagens : [],
        response.mensagem, response.message].map(safeText).filter(Boolean).join(' | ').slice(0, 800);
}

export function createAilogCiotProvider(emitter: Partial<AilogEmitter>, environment: string | null): CiotProvider {
    if (environment !== 'PRODUCAO' && environment !== 'HOMOLOGACAO') {
        throw new AppError('Ambiente original do CIOT AILOG desconhecido. Confira a emissão original.', 409);
    }
    return createAilogClient(() => ailogAccessKeyFor(emitter), environment);
}

export async function lookupAilogCarrierInHomologation(accessKey: string, input: CiotCarrierLookup) {
    return createAilogClient(() => accessKey, 'HOMOLOGACAO').lookupCarrier(input);
}

function createAilogClient(readKey: () => string, environment: FiscalEnvironment): CiotProvider & Required<Pick<CiotProvider, 'lookupCarrier'>> {
    const base = (process.env.NODE_ENV === 'test' ? process.env.AILOG_BASE_URL || urls[environment] : urls[environment]).replace(/\/+$/, '');

    async function post(action: string, endpoint: string, body: object, options: {
        search?: boolean; receipt?: boolean; beforeSubmit?: () => Promise<void>;
    } = {}) {
        const key = readKey();
        const safeText = (value: unknown) => typeof value === 'string'
            ? value.replaceAll(key, '[credencial]').replace(/\s+/g, ' ').trim().slice(0, 800) : '';
        const prefix = `AILOG (${action})`;
        const url = options.receipt ? new URL(endpoint, base).href : `${base}${path}/${endpoint}`;
        await options.beforeSubmit?.();
        let response: Response;
        let raw: string;
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: { chaveAcesso: key, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(15_000),
                redirect: 'error',
            });
            raw = await response.text();
        } catch (error) {
            const name = error instanceof Error ? error.name : '';
            const reason = name === 'TimeoutError' || name === 'AbortError' ? 'tempo limite excedido' : 'falha de comunicação';
            throw new AilogApiError(`${prefix}: ${reason}.`);
        }
        if (options.search && response.status === 404) return { found: false as const, value: null, safeText };
        if (response.status === 401 || response.status === 403) {
            throw new AilogApiError(`${prefix}: chave de acesso recusada. Confira a credencial e o ambiente do emitente.`, false, response.status);
        }
        if (response.status >= 500 || [408, 409, 429].includes(response.status)) {
            throw new AilogApiError(`${prefix}: serviço indisponível ou resultado incerto (HTTP ${response.status}).`, false, response.status);
        }
        let value: unknown;
        try {
            value = JSON.parse(raw);
        } catch {
            value = options.receipt ? raw.trim() : undefined;
        }
        if (!response.ok) {
            const reason = responseMessage(value, safeText);
            const data = responseObject(value);
            const rejected = Boolean(reason) && (response.status === 400 || response.status === 422)
                && !data.idOperacaoTransporte && !data.protocolo && !data.numeroProtocolo;
            throw new AilogApiError(`${prefix}: ${reason || `falha na solicitação (HTTP ${response.status})`}.`, rejected, response.status);
        }
        return { found: true as const, value, safeText };
    }

    function operation(result: Awaited<ReturnType<typeof post>>, action: string): CiotOperation {
        const response = responseObject(result.value);
        const { safeText } = result;
        const code = safeText(response.idOperacaoTransporte);
        const protocol = safeText(response.protocolo) || safeText(response.numeroProtocolo);
        if (/^\d{12}(?:\/\d+)?$/.test(code) && protocol && !protocol.includes('[credencial]')) {
            return { codigoIdentificacaoOperacao: code, protocoloServico: protocol };
        }
        const reason = responseMessage(result.value, safeText);
        const rejected = !code && !protocol && Boolean(reason);
        throw new AilogApiError(`AILOG (${action}): ${reason || 'resposta sem número de CIOT válido e protocolo de autorização'}.`, rejected);
    }

    async function changeStatus(action: 'encerrar' | 'cancelar', op: CiotOperation, body: object) {
        const result = await post(action, action, { idOperacaoTransporte: op.codigoIdentificacaoOperacao, ...body });
        if (operation(result, action).codigoIdentificacaoOperacao !== op.codigoIdentificacaoOperacao) {
            throw new AilogApiError(`AILOG (${action}): confirmação retornada para outro CIOT.`);
        }
    }

    return {
        async searchByClientId(id) {
            const result = await post('pesquisar', 'pesquisar', { idViagem: id }, { search: true });
            if (!result.found) return { exists: false };
            const data = responseObject(result.value);
            if (data.idViagemCliente && data.idViagemCliente !== id) {
                throw new AilogApiError('AILOG (pesquisar): a resposta se refere a outra viagem.');
            }
            if (data.status && data.status !== 'ABERTO') {
                const reason = responseMessage(result.value, result.safeText);
                throw new AilogApiError(`AILOG (pesquisar): CIOT existente sem autorização em aberto${reason ? ` (${reason})` : ''}. Confira a operação antes de prosseguir.`);
            }
            return { exists: true, ...operation(result, 'pesquisar'), estado: 'EmViagem' };
        },
        async emit(input, beforeSubmit) {
            if (!input.ailog) throw new AppError('Dados da viagem indisponíveis para montar o CIOT AILOG.', 400);
            const payload = buildAilogCiotPayload(input, input.ailog);
            const result = await post('emitir', 'emitir', payload, { beforeSubmit });
            const op = operation(result, 'emitir');
            return { ...op, payload, raw: { ...op, dataHoraEmissao: result.safeText(responseObject(result.value).dataHoraEmissao) } };
        },
        close: (op, weight) => changeStatus('encerrar', op, weight && weight > 0 ? { carga: { peso: weight } } : {}),
        cancel: (op, reason) => changeStatus('cancelar', op, { motivo: reason }),
        async receiptPdf(op) {
            const result = await post('recibo', receiptPath, {
                idOperacaoTransporte: op.codigoIdentificacaoOperacao, protocolo: op.protocoloServico,
            }, { receipt: true });
            const pdf = typeof result.value === 'string' ? result.value.trim() : '';
            if (!pdf || !/^[A-Za-z0-9+/]*={0,2}$/.test(pdf) || pdf.length % 4 !== 0
                || Buffer.from(pdf, 'base64').subarray(0, 5).toString('ascii') !== '%PDF-') {
                throw new AilogApiError('AILOG (recibo): o serviço não retornou um PDF válido.');
            }
            return pdf;
        },
        async lookupCarrier(input) {
            const result = await post('consultar transportador', 'transportador/consultar', input);
            const { rntrcAtivo } = responseObject(result.value);
            if (typeof rntrcAtivo !== 'boolean') {
                const reason = responseMessage(result.value, result.safeText);
                throw new AilogApiError(`AILOG (consultar transportador): ${reason || 'resposta sem situação do RNTRC'}.`);
            }
            return { rntrcAtivo };
        },
    };
}
