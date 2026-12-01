import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EfreteEmitter } from './efreteConfig.js';
import { runEfreteDiagnostics } from './efreteDiagnostics.js';

const emitter: EfreteEmitter = {
    id: 'emitter-1',
    efreteEnvironment: 'HOMOLOGACAO',
    efreteUser: 'dummy-user',
    efretePasswordEncrypted: 'dummy-secret',
};

describe('eFrete diagnostics', () => {
    it('checks the selected emitter and returns only a safe OK DTO', async () => {
        const result = await runEfreteDiagnostics(emitter, {
            resolveConfig: () => ({} as never),
            login: async (source) => {
                assert.strictEqual(source, emitter);
                return 'dummy-token';
            },
        });
        assert.deepEqual(result, { provider: 'EFRETE', environment: 'HOMOLOGACAO', configured: true, authentication: 'OK', baseUrl: 'https://dev.efrete.com.br' });
    });

    it('reports missing configuration safely', async () => {
        const result = await runEfreteDiagnostics({ ...emitter, efreteEnvironment: 'PRODUCAO' }, { resolveConfig: () => { throw new Error('dummy-secret'); } });
        assert.equal(result.configured, false);
        assert.equal(JSON.stringify(result).includes('dummy-secret'), false);
    });

    it('sanitizes login failures and never exposes token or credentials', async () => {
        const result = await runEfreteDiagnostics(emitter, {
            resolveConfig: () => ({} as never),
            login: async () => { throw new Error('dummy-secret dummy-token Authorization'); },
        });
        const json = JSON.stringify(result);
        assert.equal(result.authentication, 'ERROR');
        assert.equal(json.includes('dummy-secret'), false);
        assert.equal(json.includes('dummy-token'), false);
        assert.equal(json.includes('Authorization'), false);
    });
});
