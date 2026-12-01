import type { FiscalEmitter } from '@prisma/client';
import { openSecret } from '../../lib/secretBox.js';
import { digits } from './efreteUtil.js';

export type EfreteEnvironment = 'homologacao' | 'producao';
export type EfreteEmitter = Pick<FiscalEmitter, 'id' | 'efreteEnvironment' | 'efreteUser' | 'efretePasswordEncrypted'>;
/** O ambiente avulso é usado pelo diagnóstico de conectividade do deploy. */
export type EfreteCredentialSource = EfreteEmitter | EfreteEnvironment;

export function normalizeEfreteEnvironment(env?: string | null): EfreteEnvironment {
    const raw = env?.trim().toLowerCase();
    return raw === 'producao' ? 'producao' : 'homologacao';
}

export function getEfreteEnvironment(): EfreteEnvironment {
    return normalizeEfreteEnvironment(process.env.EFRETE_ENV);
}

export function getEfreteApiBaseUrl(env?: EfreteEnvironment | string): string {
    const resolved = normalizeEfreteEnvironment(env ?? getEfreteEnvironment());
    return resolved === 'producao' ? 'https://sistema.efrete.com.br' : 'https://dev.efrete.com.br';
}

interface EfreteIntegratorConfig {
    integrador: string;
    integradorCnpj?: string;
}

export interface EfreteCredentials extends EfreteIntegratorConfig {
    usuario: string;
    senha: string;
}

export interface EfreteConfigContext extends EfreteCredentials {
    environment: EfreteEnvironment;
    baseUrl: string;
    toSafeDiagnostics(): {
        environment: EfreteEnvironment;
        baseUrl: string;
        hasUsuario: boolean;
        hasSenha: boolean;
        hasIntegrador: boolean;
        hasIntegradorCnpj: boolean;
    };
}

export function getEfreteCredentialEnvironment(source: EfreteCredentialSource): EfreteEnvironment {
    return typeof source === 'string' ? source : normalizeEfreteEnvironment(source.efreteEnvironment);
}

function readEnvironmentSetting(environment: EfreteEnvironment, key: 'USUARIO' | 'SENHA' | 'INTEGRADOR' | 'INTEGRADOR_CNPJ'): string | undefined {
    return process.env[`EFRETE_${environment.toUpperCase()}_${key}`]?.trim()
        || (environment === 'homologacao' ? process.env[`EFRETE_${key}`]?.trim() : undefined);
}

export function getEfreteIntegratorConfig(environment: EfreteEnvironment): EfreteIntegratorConfig {
    const integrador = readEnvironmentSetting(environment, 'INTEGRADOR');
    if (!integrador) {
        throw new Error(`Integrador da eFrete para ${environment.toUpperCase()} não configurado no servidor.`);
    }
    const integradorCnpj = readEnvironmentSetting(environment, 'INTEGRADOR_CNPJ');
    return { integrador, ...(integradorCnpj ? { integradorCnpj } : {}) };
}

export function getEfreteCredentials(source: EfreteCredentialSource): EfreteCredentials {
    const environment = getEfreteCredentialEnvironment(source);
    const integrator = getEfreteIntegratorConfig(environment);
    const emitter = typeof source === 'string' ? undefined : source;
    const emitterUser = emitter?.efreteUser?.trim();
    if (emitterUser && emitter?.efretePasswordEncrypted) {
        const senha = openSecret(emitter.efretePasswordEncrypted);
        if (!senha) throw new Error('Senha da eFrete do emitente não configurada.');
        return { usuario: emitterUser, senha, ...integrator };
    }

    const usuario = readEnvironmentSetting(environment, 'USUARIO');
    const senha = readEnvironmentSetting(environment, 'SENHA');
    if (!usuario || !senha) {
        throw new Error(`Usuário e senha da eFrete para ${environment.toUpperCase()} não configurados.`);
    }
    console.warn('[e-Frete] Usando credenciais de fallback do servidor.', { environment, fiscalEmitterId: emitter?.id });
    return { usuario, senha, ...integrator };
}

export function resolveEfreteConfig(source: EfreteCredentialSource): EfreteConfigContext {
    const resolved = getEfreteCredentialEnvironment(source);
    const creds = getEfreteCredentials(source);
    return {
        environment: resolved,
        baseUrl: getEfreteApiBaseUrl(resolved),
        ...creds,
        toSafeDiagnostics() {
            return {
                environment: resolved,
                baseUrl: getEfreteApiBaseUrl(resolved),
                hasUsuario: Boolean(creds.usuario),
                hasSenha: Boolean(creds.senha),
                hasIntegrador: Boolean(creds.integrador),
                hasIntegradorCnpj: Boolean(creds.integradorCnpj),
            };
        },
    };
}

export function isEfreteCredentialsConfigured(emitter: EfreteEmitter): boolean {
    try {
        getEfreteCredentials(emitter);
        return true;
    } catch {
        return false;
    }
}

/**
 * Em homologação, só integradores cadastrados existem na eFrete — o próprio manual orienta
 * usar o CNPJ do integrador como `MatrizCNPJ`/`Contratante` nos testes, em vez do CNPJ real
 * do Hub/FiscalEmitter do TSM. Em produção, usa o CNPJ do FiscalEmitter normalmente.
 */
export function resolveMatrizCnpj(fiscalEmitterCnpj: string, env?: EfreteEnvironment | string): string {
    const resolved = normalizeEfreteEnvironment(env ?? getEfreteEnvironment());
    if (resolved === 'homologacao') {
        const cnpj = readEnvironmentSetting(resolved, 'INTEGRADOR_CNPJ');
        if (cnpj) {
            const normalized = digits(cnpj);
            if (normalized.length !== 14) throw new Error('CNPJ do integrador eFrete inválido: configure 14 dígitos em EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ.');
            return normalized;
        }
    }
    return fiscalEmitterCnpj;
}

/**
 * v8.2, §2.5.1: homologação usa o integrador tanto na matriz quanto no contratante.
 * Troca a pessoa inteira para preservar razão social/endereço do titular do CNPJ de teste.
 */
export function resolveCiotContratante<T extends { document: string }>(
    fiscalEmitterPerson: T,
    integradorPerson: T | null | undefined,
    env?: EfreteEnvironment | string,
): T {
    const document = digits(fiscalEmitterPerson.document);
    const cnpj = resolveMatrizCnpj(document, env);
    if (normalizeEfreteEnvironment(env ?? getEfreteEnvironment()) === 'producao' || (cnpj === document && !integradorPerson)) return fiscalEmitterPerson;
    if (!integradorPerson || digits(integradorPerson.document) !== cnpj) {
        throw new Error('Cadastre a pessoa do CNPJ do integrador eFrete com razão social e endereço completos para o CIOT em homologação.');
    }
    return integradorPerson;
}
