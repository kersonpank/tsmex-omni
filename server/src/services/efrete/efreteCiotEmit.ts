import { efreteAuthedGet, efreteAuthedPost } from './efreteAuth.js';
import type { AdicionarOperacaoTransporteV2Payload } from './efreteCiotMapper.js';
import type { EfreteEmitter } from './efreteConfig.js';
import { EfreteApiError } from './efreteHttp.js';

interface AdicionarOperacaoTransporteResponse {
    Sucesso?: boolean;
    CodigoIdentificacaoOperacao?: string;
    ProtocoloServico?: string | number;
    Excecao?: { Mensagem?: string; Codigo?: string };
}

/** O e-Frete devolve o protocolo como número; o documento fiscal guarda texto. */
export const efreteProtocolo = (value: string | number | null | undefined): string | undefined =>
    value === null || value === undefined || value === '' ? undefined : String(value);

export interface SubmitCiotResult {
    codigoIdentificacaoOperacao: string;
    protocoloServico?: string;
    raw: AdicionarOperacaoTransporteResponse;
}

/** POST /services/Pef/AdicionarOperacaoTransporteV2 — nunca chamar sem antes checar idempotência via consultarStatusCiot. */
export async function submitCiotToEfrete(payload: AdicionarOperacaoTransporteV2Payload, emitter: EfreteEmitter): Promise<SubmitCiotResult> {
    const res = await efreteAuthedPost<AdicionarOperacaoTransporteResponse>(
        '/services/Pef/AdicionarOperacaoTransporteV2',
        payload as unknown as Record<string, unknown>, { emitter },
    );
    if (!res.CodigoIdentificacaoOperacao) {
        throw new Error('eFrete AdicionarOperacaoTransporteV2: resposta sem CodigoIdentificacaoOperacao.');
    }
    return { codigoIdentificacaoOperacao: res.CodigoIdentificacaoOperacao, protocoloServico: efreteProtocolo(res.ProtocoloServico), raw: res };
}

interface ConsultarCiotResponse {
    Sucesso?: boolean;
    CodigoIdentificacaoOperacao?: string;
    EstadoCiot?: 'EmViagem' | 'Encerrado' | 'Cancelado';
    ProtocoloServico?: string | number;
    Excecao?: { Mensagem?: string; Codigo?: string };
}

interface ObterCiotPdfResponse {
    Sucesso?: boolean;
    Pdf?: string;
    Excecao?: { Mensagem?: string; Codigo?: string };
}

export type EfreteGet = typeof efreteAuthedGet;

/**
 * Obtém o PDF obrigatório do CIOT autorizado. Em homologação o GET é recusado com "Requisição
 * inválida": como a consulta de operação, este serviço só responde a POST com Versao 1.
 */
export async function obterCiotPdf(
    codigoIdentificacaoOperacao: string,
    emitter: EfreteEmitter,
    documentoViagem?: string,
    post: typeof efreteAuthedPost = efreteAuthedPost,
): Promise<string> {
    const res = await post<ObterCiotPdfResponse>(
        '/Services/Pef/ObterOperacaoTransportePdf',
        { CodigoIdentificacaoOperacao: codigoIdentificacaoOperacao, ...(documentoViagem ? { DocumentoViagem: documentoViagem } : {}) },
        { emitter, versao: 1 },
    );
    const pdf = res.Pdf?.trim();
    if (!pdf || !/^[A-Za-z0-9+/]*={0,2}$/.test(pdf) || pdf.length % 4 !== 0) {
        throw new Error('eFrete CIOT: resposta PDF inválida.');
    }
    const bytes = Buffer.from(pdf, 'base64');
    if (!bytes.length || bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
        throw new Error('eFrete CIOT: conteúdo retornado não é um PDF.');
    }
    return pdf;
}

export interface ConsultarCiotResult {
    exists: boolean;
    codigoIdentificacaoOperacao?: string;
    estado?: 'EmViagem' | 'Encerrado' | 'Cancelado';
    protocoloServico?: string;
}

/**
 * Consulta por `IdOperacaoCliente` — chave de idempotência. Deve ser chamada SEMPRE antes de
 * `submitCiotToEfrete` (inclusive em retry após timeout): se já existir CIOT pra esse id, reusa
 * em vez de reemitir (evita CIOT duplicado / multa ANTT).
 */
export async function consultarStatusCiot(idOperacaoCliente: string, matrizCnpj: string, emitter: EfreteEmitter): Promise<ConsultarCiotResult> {
    try {
        const res = await efreteAuthedPost<ConsultarCiotResponse>(
            '/services/Pef/ObterCodigoIdentificacaoOperacaoTransportePorIdOperacaoCliente',
            { MatrizCNPJ: matrizCnpj, IdOperacaoCliente: idOperacaoCliente }, { emitter, versao: 1 },
        );
        if (!res.CodigoIdentificacaoOperacao) return { exists: false };
        return { exists: true, codigoIdentificacaoOperacao: res.CodigoIdentificacaoOperacao, estado: res.EstadoCiot, protocoloServico: efreteProtocolo(res.ProtocoloServico) };
    } catch (err) {
        // Só "operação inexistente" autoriza a emissão. Auth, timeout, rede, 5xx e resposta ilegível
        // PROPAGAM: o CIOT pode já existir na eFrete — tratar como "não existe" reemitiria (duplicado/multa ANTT).
        if (isCiotNotFoundError(err)) return { exists: false };
        throw err;
    }
}

/**
 * A consulta por IdOperacaoCliente respondeu de forma DEFINITIVA que a operação não existe?
 * O manual eFrete v8.2 (§2.5.3) não documenta o código/mensagem de "não encontrado": aceitamos HTTP 404 ou
 * uma exceção de negócio (`Sucesso:false`) cuja mensagem indique inexistência, mais códigos extras
 * configuráveis em EFRETE_CONSULTA_NOT_FOUND_CODES (validar em sandbox e ajustar sem deploy). Na dúvida,
 * NÃO é not-found (falha visível e reprocessável em vez de CIOT duplicado).
 */
export function isCiotNotFoundError(err: unknown): boolean {
    if (!(err instanceof EfreteApiError)) return false;
    if (err.httpStatus === 404) return true;
    // Sem excecaoMensagem/excecaoCodigo = timeout, rede, JSON inválido ou HTTP de infraestrutura.
    if (!err.excecaoMensagem && !err.excecaoCodigo) return false;
    if (err.httpStatus !== undefined && err.httpStatus !== 200) return false;
    if (err.excecaoCodigo === 'Operacao.Nao.Localizada') return true;
    const extraCodes = (process.env.EFRETE_CONSULTA_NOT_FOUND_CODES ?? '').split(',').map((c) => c.trim()).filter(Boolean);
    if (err.excecaoCodigo && extraCodes.includes(err.excecaoCodigo)) return true;
    return /n[aã]o\s+(foi\s+)?(encontrad|localizad|existe)|inexist|n[aã]o\s+h[aá]\s+opera|nenhuma\s+opera/i.test(err.excecaoMensagem ?? '');
}

interface CancelarEncerrarResponse {
    Sucesso?: boolean;
    CodigoIdentificacaoOperacao?: string;
    Protocolo?: string;
    Data?: string;
    Excecao?: { Mensagem?: string; Codigo?: string };
}

export async function cancelarCiot(codigoIdentificacaoOperacao: string, justificativa: string, emitter: EfreteEmitter, environment: string | null): Promise<void> {
    if (environment !== 'PRODUCAO' && environment !== 'HOMOLOGACAO') throw new Error('Ambiente original do CIOT desconhecido; confira o documento antes de cancelar.');
    await efreteAuthedPost<CancelarEncerrarResponse>('/Services/Pef/CancelarOperacaoTransporte', {
        CodigoIdentificacaoOperacao: codigoIdentificacaoOperacao,
        Motivo: justificativa,
    }, { versao: 1, emitter: { ...emitter, efreteEnvironment: environment } });
}

/**
 * Encerra a operação de transporte. O manual v8.2 (§2.5.10) diz "Versao = 2" no texto e "3" na
 * tabela; a versão padrão (8) é recusada com "Versão inválida". Tenta a 2 e, só nesse erro, a 3.
 */
export async function encerrarCiot(
    codigoIdentificacaoOperacao: string,
    emitter: EfreteEmitter,
    environment: string | null,
    pesoCargaKg?: number | null,
    post: typeof efreteAuthedPost = efreteAuthedPost,
): Promise<void> {
    if (environment !== 'PRODUCAO' && environment !== 'HOMOLOGACAO') throw new Error('Ambiente original do CIOT desconhecido; confira o documento antes de encerrar.');
    if (!pesoCargaKg || pesoCargaKg <= 0) throw new Error('Informe o peso transportado (kg) para encerrar o CIOT: o e-Frete não aceita peso zero.');
    const body = { CodigoIdentificacaoOperacao: codigoIdentificacaoOperacao, PesoCarga: pesoCargaKg };
    const operationEmitter = { ...emitter, efreteEnvironment: environment } as const;
    try {
        await post<CancelarEncerrarResponse>('/Services/Pef/EncerrarOperacaoTransporte', body, { emitter: operationEmitter, versao: 2 });
    } catch (err) {
        const invalidVersion = err instanceof EfreteApiError && /vers[aã]o inv[aá]lida/i.test(`${err.excecaoMensagem ?? ''} ${err.message}`);
        if (!invalidVersion) throw err;
        await post<CancelarEncerrarResponse>('/Services/Pef/EncerrarOperacaoTransporte', body, { emitter: operationEmitter, versao: 3 });
    }
}
