import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { sealSecret } from '../../lib/secretBox.js';
import {
    getEfreteCredentials,
    isEfreteCredentialsConfigured,
    resolveMatrizCnpj,
    resolveCiotContratante,
    resolveEfreteConfig,
    type EfreteEmitter,
} from './efreteConfig.js';

const homologacao: EfreteEmitter = {
    id: 'hom-emitter',
    efreteEnvironment: 'HOMOLOGACAO',
    efreteUser: null,
    efretePasswordEncrypted: null,
};
const producao: EfreteEmitter = { ...homologacao, id: 'prod-emitter', efreteEnvironment: 'PRODUCAO' };

describe('efreteConfig credential & context resolver', () => {
    const originalEnv = { ...process.env };

    beforeEach(() => {
        // Clear all EFRETE_ variables before each test
        for (const key of Object.keys(process.env)) {
            if (key.startsWith('EFRETE_')) {
                delete process.env[key];
            }
        }
    });

    afterEach(() => {
        // Restore environment
        for (const key of Object.keys(process.env)) {
            if (key.startsWith('EFRETE_')) {
                delete process.env[key];
            }
        }
        for (const [k, v] of Object.entries(originalEnv)) {
            if (k.startsWith('EFRETE_') && v !== undefined) {
                process.env[k] = v;
            }
        }
    });

    it('selects HOMOLOGACAO vars vs PRODUCAO vars based on explicit argument rather than EFRETE_ENV alone', () => {
        process.env.EFRETE_ENV = 'homologacao';
        process.env.EFRETE_HOMOLOGACAO_USUARIO = 'user-homolog';
        process.env.EFRETE_HOMOLOGACAO_SENHA = 'secret-pass-homolog';
        process.env.EFRETE_HOMOLOGACAO_INTEGRADOR = 'int-homolog-uuid';
        process.env.EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ = '11111111000199';

        process.env.EFRETE_PRODUCAO_USUARIO = 'user-producao';
        process.env.EFRETE_PRODUCAO_SENHA = 'secret-pass-producao';
        process.env.EFRETE_PRODUCAO_INTEGRADOR = 'int-producao-uuid';
        process.env.EFRETE_PRODUCAO_INTEGRADOR_CNPJ = '22222222000188';

        // When requesting homologacao explicitly
        const homCreds = getEfreteCredentials(homologacao);
        assert.equal(homCreds.usuario, 'user-homolog');
        assert.equal(homCreds.integrador, 'int-homolog-uuid');
        assert.equal(homCreds.integradorCnpj, '11111111000199');

        // When requesting producao explicitly (even if EFRETE_ENV=homologacao)
        const prodCreds = getEfreteCredentials(producao);
        assert.equal(prodCreds.usuario, 'user-producao');
        assert.equal(prodCreds.integrador, 'int-producao-uuid');
        assert.equal(prodCreds.integradorCnpj, '22222222000188');

        // resolveEfreteConfig context contains correct environment and baseUrl
        const homConfig = resolveEfreteConfig(homologacao);
        assert.equal(homConfig.environment, 'homologacao');
        assert.equal(homConfig.baseUrl, 'https://dev.efrete.com.br');
        assert.equal(homConfig.usuario, 'user-homolog');

        const prodConfig = resolveEfreteConfig(producao);
        assert.equal(prodConfig.environment, 'producao');
        assert.equal(prodConfig.baseUrl, 'https://sistema.efrete.com.br');
        assert.equal(prodConfig.usuario, 'user-producao');
    });

    it('prioriza a conta do emitente e usa o integrador do ambiente selecionado', (t) => {
        const key = 'test-fiscal-key';
        const oldKey = process.env.FISCAL_SECRET_KEY;
        process.env.FISCAL_SECRET_KEY = key;
        t.after(() => {
            if (oldKey === undefined) delete process.env.FISCAL_SECRET_KEY;
            else process.env.FISCAL_SECRET_KEY = oldKey;
        });
        process.env.EFRETE_HOMOLOGACAO_INTEGRADOR = 'hom-integrador';
        process.env.EFRETE_PRODUCAO_INTEGRADOR = 'prod-integrador';
        process.env.EFRETE_PRODUCAO_INTEGRADOR_CNPJ = '22222222000188';
        const emitter = {
            ...producao,
            efreteUser: '  usuario-emitente  ',
            efretePasswordEncrypted: sealSecret(' senha do emitente ', key),
        };

        assert.deepEqual(getEfreteCredentials(emitter), {
            usuario: 'usuario-emitente',
            senha: ' senha do emitente ',
            integrador: 'prod-integrador',
            integradorCnpj: '22222222000188',
        });
    });

    it('usa o par de fallback completo e avisa sem expor os valores', (t) => {
        process.env.EFRETE_PRODUCAO_USUARIO = 'global-user';
        process.env.EFRETE_PRODUCAO_SENHA = 'global-password';
        process.env.EFRETE_PRODUCAO_INTEGRADOR = 'global-integrator';
        const warn = t.mock.method(console, 'warn', () => {});
        assert.deepEqual(getEfreteCredentials({ ...producao, efreteUser: 'usuario-parcial' }), {
            usuario: 'global-user',
            senha: 'global-password',
            integrador: 'global-integrator',
        });
        assert.equal(warn.mock.callCount(), 1);
        assert.match(JSON.stringify(warn.mock.calls[0].arguments), /fallback/);
        assert.doesNotMatch(JSON.stringify(warn.mock.calls[0].arguments), /global-|usuario-parcial/);
    });

    it('não usa fallback quando a credencial cifrada cadastrada não pode ser aberta', () => {
        process.env.EFRETE_PRODUCAO_USUARIO = 'global-user';
        process.env.EFRETE_PRODUCAO_SENHA = 'global-password';
        process.env.EFRETE_PRODUCAO_INTEGRADOR = 'global-integrator';
        assert.equal(isEfreteCredentialsConfigured({
            ...producao, efreteUser: 'usuario-emitente', efretePasswordEncrypted: 'invalid-ciphertext',
        }), false);
    });

    it('legacy EFRETE_* vars are used only as temporary HOMOLOGACAO fallback', () => {
        process.env.EFRETE_USUARIO = 'legacy-user';
        process.env.EFRETE_SENHA = 'legacy-pass';
        process.env.EFRETE_INTEGRADOR = 'legacy-int';
        process.env.EFRETE_INTEGRADOR_CNPJ = '33333333000177';

        // Homologacao succeeds using legacy fallback
        assert.equal(isEfreteCredentialsConfigured(homologacao), true);
        const homCreds = getEfreteCredentials(homologacao);
        assert.equal(homCreds.usuario, 'legacy-user');
        assert.equal(homCreds.integrador, 'legacy-int');
        assert.equal(homCreds.integradorCnpj, '33333333000177');

        // Producao MUST NOT fall back to legacy credentials
        assert.equal(isEfreteCredentialsConfigured(producao), false);
        assert.throws(() => getEfreteCredentials(producao), /PRODUCAO/);
    });

    it('does not expose secret values in errors or diagnostics', () => {
        const dummyPassword = 'super-secret-password-xyz';
        process.env.EFRETE_PRODUCAO_SENHA = dummyPassword;
        // missing user and integrador for producao
        assert.throws(() => getEfreteCredentials(producao), (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.doesNotMatch(err.message, new RegExp(dummyPassword));
            return true;
        });

        // When resolved, check safe diagnostics do not expose secrets
        process.env.EFRETE_HOMOLOGACAO_USUARIO = 'hom-user';
        process.env.EFRETE_HOMOLOGACAO_SENHA = dummyPassword;
        process.env.EFRETE_HOMOLOGACAO_INTEGRADOR = 'hom-int';

        const config = resolveEfreteConfig(homologacao);
        assert.doesNotMatch(JSON.stringify(config.toSafeDiagnostics()), new RegExp(dummyPassword));
    });

    it('resolveMatrizCnpj uses homologacao integrador CNPJ in homologacao and fiscalEmitterCnpj in producao', () => {
        process.env.EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ = '99999999000199';
        process.env.EFRETE_PRODUCAO_INTEGRADOR_CNPJ = '88888888000188';

        const emitterCnpj = '12345678000100';

        // Homologacao uses integrador CNPJ
        assert.equal(resolveMatrizCnpj(emitterCnpj, 'homologacao'), '99999999000199');

        // Producao uses fiscal emitter CNPJ
        assert.equal(resolveMatrizCnpj(emitterCnpj, 'producao'), emitterCnpj);
    });

    it('homologação troca CPF/CNPJ, razão social e endereço pela pessoa canônica do integrador', () => {
        process.env.EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ = '99.999.999/0001-99';
        const emitter = { document: '12345678000100', legalName: 'Emitente', address: 'Rua do emitente' };
        const integrator = { document: '99999999000199', legalName: 'Integrador', address: 'Rua do integrador' };
        assert.equal(resolveMatrizCnpj(emitter.document, 'homologacao'), integrator.document);
        assert.strictEqual(resolveCiotContratante(emitter, integrator, 'homologacao'), integrator);
        assert.strictEqual(resolveCiotContratante(emitter, integrator, 'producao'), emitter);
    });

    it('recusa misturar documento do integrador com nome/endereço do emitente', () => {
        process.env.EFRETE_INTEGRADOR_CNPJ = '99999999000199';
        const emitter = { document: '12345678000100' };
        assert.throws(() => resolveCiotContratante(emitter, null, 'homologacao'), /Cadastre a pessoa do CNPJ do integrador/);
        assert.throws(() => resolveCiotContratante(emitter, emitter, 'homologacao'), /Cadastre a pessoa do CNPJ do integrador/);
    });

    it('preserva a pessoa quando o integrador é o próprio emitente ou não há override e rejeita CNPJ incompleto', () => {
        const emitter = { document: '12345678000100' };
        assert.strictEqual(resolveCiotContratante(emitter, null, 'homologacao'), emitter);
        process.env.EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ = emitter.document;
        assert.strictEqual(resolveCiotContratante(emitter, null, 'homologacao'), emitter);
        const completed = { ...emitter, legalName: 'Integrador completo' };
        assert.strictEqual(resolveCiotContratante(emitter, completed, 'homologacao'), completed);
        process.env.EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ = '123';
        assert.throws(() => resolveMatrizCnpj(emitter.document, 'homologacao'), /14 dígitos/);
        assert.strictEqual(resolveCiotContratante(emitter, null, 'producao'), emitter);
    });
});
