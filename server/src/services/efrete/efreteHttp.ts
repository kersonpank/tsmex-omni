import { getEfreteApiBaseUrl, type EfreteEnvironment } from './efreteConfig.js';

/**
 * A API eFrete não usa status HTTP para erro de negócio — ela responde 200 com
 * `{ Sucesso: false, Excecao: { Mensagem, Codigo } }`. `EfreteApiError` cobre os dois casos
 * (HTTP não-2xx e `Sucesso: false`) pra quem consome não precisar checar os dois formatos.
 */
export class EfreteApiError extends Error {
    httpStatus?: number;
    excecaoCodigo?: string;
    excecaoMensagem?: string;

    constructor(message: string, extra: { httpStatus?: number; excecaoCodigo?: string; excecaoMensagem?: string } = {}) {
        super(message);
        this.name = 'EfreteApiError';
        this.httpStatus = extra.httpStatus;
        this.excecaoCodigo = extra.excecaoCodigo;
        this.excecaoMensagem = extra.excecaoMensagem;
    }
}

interface EfreteEnvelope {
    Sucesso?: boolean;
    Excecao?: { Mensagem?: string; Codigo?: string };
}

export interface EfreteRequestInit {
    method: 'GET' | 'POST';
    path: string;
    body?: Record<string, unknown>;
    query?: Record<string, string | number | undefined>;
    environment?: EfreteEnvironment;
    timeoutMs?: number;
    sensitiveValues?: readonly string[];
}

function redact(value: unknown, sensitiveValues: readonly string[] = []): string | undefined {
    if (typeof value !== 'string') return undefined;
    let redacted = value;
    const forms = sensitiveValues.filter(Boolean).flatMap((secret) => {
        const formEncoded = new URLSearchParams({ s: secret }).toString().slice(2);
        return [secret, JSON.stringify(secret).slice(1, -1), formEncoded, formEncoded.replace(/\+/g, '%20')];
    });
    for (const secret of [...new Set(forms)].sort((a, b) => b.length - a.length)) {
        redacted = redacted.replaceAll(secret, '***');
    }
    return redacted;
}

export async function efreteFetchJson<T extends EfreteEnvelope = EfreteEnvelope>(init: EfreteRequestInit): Promise<T> {
    const base = getEfreteApiBaseUrl(init.environment);
    const path = init.path.startsWith('/') ? init.path : `/${init.path}`;
    const url = new URL(`${base}${path}`);
    if (init.query) {
        for (const [k, v] of Object.entries(init.query)) {
            if (v !== undefined) url.searchParams.set(k, String(v));
        }
    }

    const effectiveTimeoutMs = init.timeoutMs ?? 20_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('Timeout', 'TimeoutError')), effectiveTimeoutMs);

    let res: Response;
    let text: string;
    try {
        res = await fetch(url, {
            method: init.method,
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: init.method === 'POST' ? JSON.stringify(init.body ?? {}) : undefined,
            signal: controller.signal,
        });
        text = await res.text();
    } catch (err) {
        if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
            throw new EfreteApiError(`eFrete ${path}: timeout após ${effectiveTimeoutMs}ms aguardando resposta.`);
        }
        throw new EfreteApiError(`eFrete ${path}: falha de comunicação.`);
    } finally {
        clearTimeout(timer);
    }

    let json: unknown;
    try {
        json = text ? JSON.parse(text) : {};
    } catch {
        throw new EfreteApiError(`eFrete ${path}: resposta não-JSON (HTTP ${res.status}): ${redact(text, init.sensitiveValues)?.slice(0, 400)}`, {
            httpStatus: res.status,
        });
    }

    const envelope = json as EfreteEnvelope | null;
    if (!res.ok || envelope?.Sucesso === false) {
        const excecaoMensagem = redact(envelope?.Excecao?.Mensagem, init.sensitiveValues);
        const excecaoCodigo = redact(envelope?.Excecao?.Codigo, init.sensitiveValues);
        const details = excecaoMensagem ?? (res.ok
            ? 'requisição não teve sucesso (Sucesso: false)'
            : redact(text, init.sensitiveValues)?.slice(0, 400));
        throw new EfreteApiError(`eFrete ${path}${res.ok ? '' : ` HTTP ${res.status}`}: ${details}`, {
            httpStatus: res.status,
            excecaoCodigo,
            excecaoMensagem,
        });
    }

    return json as T;
}
