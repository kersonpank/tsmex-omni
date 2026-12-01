import { createHash } from 'node:crypto';
import {
    getEfreteCredentialEnvironment,
    getEfreteCredentials,
    type EfreteCredentials,
    type EfreteCredentialSource,
    type EfreteEmitter,
    type EfreteEnvironment,
} from './efreteConfig.js';
import { EfreteApiError, efreteFetchJson, type EfreteRequestInit } from './efreteHttp.js';

interface LoginResponse {
    Sucesso?: boolean;
    Token?: string;
    Excecao?: { Mensagem?: string; Codigo?: string };
}

interface EfreteSession {
    credentialsHash: string;
    cached?: { token: string; expiresAtMs: number };
    pending?: Promise<string>;
}

// TTL conservador: o manual não documenta expiração do token de login, então renovamos
// preventivamente em vez de arriscar usar um token expirado numa emissão de CIOT.
const TOKEN_TTL_MS = 20 * 60 * 1000;

const sessions = new Map<string, EfreteSession>();

export function clearEfreteTokenCache(): void {
    sessions.clear();
}

/**
 * A sessão do eFrete pode expirar no provedor antes do nosso TTL. Nesse caso a API responde com erro de
 * negócio ("Usuário não logado", "token inválido", "sessão expirada"). A chamada NÃO foi processada, então
 * é seguro descartar o token, autenticar de novo e repetir UMA vez.
 */
export function isEfreteSessionInvalid(err: unknown): boolean {
    if (!(err instanceof EfreteApiError)) return false;
    const text = [err.excecaoMensagem, err.message].filter(Boolean).join(' ')
        .toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '');
    return /nao (esta )?logad|token (invalido|expirado)|sessao (expirada|invalida)|usuario nao autenticado/.test(text);
}

function discardEfreteToken(session: EfreteSession, usedToken: string): void {
    // Só descarta se ainda é o token que falhou: outra chamada pode já ter renovado a sessão.
    if (session.cached?.token === usedToken) session.cached = undefined;
}

function getEfreteSession(source: EfreteCredentialSource) {
    const environment = getEfreteCredentialEnvironment(source);
    const credentials = getEfreteCredentials(source);
    const key = JSON.stringify([environment, typeof source === 'string' ? null : source.id]);
    // Alterações de usuário, senha ou hash invalidam a sessão do emitente imediatamente.
    const credentialsHash = createHash('sha256')
        .update(JSON.stringify([credentials.usuario, credentials.senha, credentials.integrador])).digest('hex');
    let session = sessions.get(key);
    if (session?.credentialsHash !== credentialsHash) {
        session = { credentialsHash };
        sessions.set(key, session);
    }
    return { environment, credentials, session };
}

function loginRejected({ usuario, senha }: EfreteCredentials): EfreteApiError {
    return new EfreteApiError(
        'eFrete Login rejeitado. Campos enviados: Usuario, Senha, Integrador, Versao. '
            + `usuario.length=${usuario.length}${/\s/.test(usuario) ? ' (contém espaço)' : ''}, `
            + `senha.length=${senha.length}${/\s/.test(senha) ? ' (contém espaço)' : ''}. `
            + 'Confira se Usuario é o CPF/e-mail exato cadastrado e se a Senha está correta.',
        { excecaoCodigo: 'LOGIN_REJECTED' },
    );
}

async function getSessionToken(
    { environment, credentials, session }: ReturnType<typeof getEfreteSession>,
): Promise<string> {
    if (session.cached && session.cached.expiresAtMs > Date.now()) return session.cached.token;
    if (session.pending) return session.pending;

    session.pending = (async (): Promise<string> => {
        const { usuario, senha, integrador } = credentials;
        // Login/Logout têm mensagens de erro silenciosas por design (manual v8.1) —
        // `Sucesso: false` sem `Excecao.Mensagem` útil é o comportamento esperado em
        // credencial inválida, não uma falha de parsing nossa.
        const res = await efreteFetchJson<LoginResponse>({
            method: 'POST',
            path: '/services/Logon/Login',
            body: { Usuario: usuario, Senha: senha, Integrador: integrador, Versao: 1 },
            environment,
            sensitiveValues: [usuario, senha, integrador],
        }).catch((err: unknown) => {
            if (err instanceof EfreteApiError && err.httpStatus === undefined) throw err;
            // Códigos e mensagens de Login não são erros da operação de CIOT.
            throw loginRejected(credentials);
        });
        if (!res?.Token) throw loginRejected(credentials);
        session.cached = { token: res.Token, expiresAtMs: Date.now() + TOKEN_TTL_MS };
        return res.Token;
    })().finally(() => {
        session.pending = undefined;
    });

    return session.pending;
}

export async function getEfreteToken(source: EfreteCredentialSource): Promise<string> {
    return getSessionToken(getEfreteSession(source));
}

async function withEfreteToken<T>(
    emitter: EfreteEmitter,
    call: (token: string, credentials: EfreteCredentials, environment: EfreteEnvironment) => Promise<T>,
): Promise<T> {
    const context = getEfreteSession(emitter);
    const { session, credentials, environment } = context;
    const token = await getSessionToken(context);
    try {
        return await call(token, credentials, environment);
    } catch (err) {
        if (!isEfreteSessionInvalid(err)) throw err;
        discardEfreteToken(session, token);
        return call(await getSessionToken(context), credentials, environment);
    }
}

/**
 * POST autenticado: injeta `Integrador`/`Token`/`Versao` no corpo automaticamente. Todo
 * endpoint eFrete além de Login/Logout espera esses três campos no payload (não em header).
 */
export async function efreteAuthedPost<T extends { Sucesso?: boolean; Excecao?: { Mensagem?: string; Codigo?: string } }>(
    path: string,
    body: Record<string, unknown>,
    opts: { emitter: EfreteEmitter; versao?: number; query?: EfreteRequestInit['query'] },
): Promise<T> {
    return withEfreteToken(opts.emitter, (token, { usuario, senha, integrador }, environment) => efreteFetchJson<T>({
        method: 'POST',
        path,
        query: opts.query,
        body: { ...body, Integrador: integrador, Token: token, Versao: opts.versao ?? 8 },
        environment,
        sensitiveValues: [usuario, senha, integrador, token],
    }));
}

export async function efreteAuthedGet<T extends { Sucesso?: boolean; Excecao?: { Mensagem?: string; Codigo?: string } }>(
    path: string,
    query: Record<string, string | number | undefined>,
    opts: { emitter: EfreteEmitter },
): Promise<T> {
    return withEfreteToken(opts.emitter, (token, { usuario, senha, integrador }, environment) => efreteFetchJson<T>({
        method: 'GET',
        path,
        query: { ...query, Integrador: integrador, Token: token },
        environment,
        sensitiveValues: [usuario, senha, integrador, token],
    }));
}

export async function logoutEfrete(emitter: EfreteEmitter): Promise<void> {
    const { environment, credentials: { usuario, senha, integrador }, session } = getEfreteSession(emitter);
    const token = session.cached?.token;
    if (!token) return;
    try {
        await efreteFetchJson({
            method: 'POST',
            path: '/services/Logon/Logout',
            body: { Integrador: integrador, Token: token, Versao: 1 },
            environment,
            sensitiveValues: [usuario, senha, integrador, token],
        });
    } finally {
        discardEfreteToken(session, token);
    }
}
