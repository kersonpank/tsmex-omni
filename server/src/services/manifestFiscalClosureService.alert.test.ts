import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import prisma from '../lib/prisma.js';
import { sealSecret } from '../lib/secretBox.js';
import { closeFiscalDocumentsForCompletedManifest } from './manifestFiscalClosureService.js';

describe('encerramento fiscal: alerta não duplica a cada tentativa automática', () => {
    const original = {
        docs: prisma.manifestFiscalDocument.findMany,
        manifest: prisma.manifest.findUnique,
        alertFind: prisma.systemAlert.findMany,
        alertCreate: prisma.systemAlert.create,
        alertUpdate: prisma.systemAlert.update,
    };
    afterEach(() => {
        prisma.manifestFiscalDocument.findMany = original.docs;
        prisma.manifest.findUnique = original.manifest;
        prisma.systemAlert.findMany = original.alertFind;
        prisma.systemAlert.create = original.alertCreate;
        prisma.systemAlert.update = original.alertUpdate;
    });

    it('a 2ª falha do mesmo documento mescla no alerta aberto em vez de criar outro', async () => {
        const store: Record<string, any>[] = [];
        prisma.manifestFiscalDocument.findMany = (async () => [{ id: 'doc-1', documentType: 'CIOT', number: null }]) as any;
        prisma.manifest.findUnique = (async () => ({ hubId: 'hub-1' })) as any;
        prisma.systemAlert.findMany = (async () => store.filter((a) => a.status === 'OPEN')) as any;
        prisma.systemAlert.create = (async ({ data }: any) => { store.push({ id: `a${store.length}`, status: 'OPEN', createdAt: new Date(), ...data }); return data; }) as any;
        prisma.systemAlert.update = (async ({ where, data }: any) => { Object.assign(store.find((a) => a.id === where.id)!, data); return data; }) as any;

        const first = await closeFiscalDocumentsForCompletedManifest('manifest-1');
        const second = await closeFiscalDocumentsForCompletedManifest('manifest-1');
        const third = await closeFiscalDocumentsForCompletedManifest('manifest-1');
        assert.deepEqual([first, second, third], [['doc-1'], ['doc-1'], ['doc-1']]);
        assert.equal(store.length, 1);
        assert.equal(store[0].hubId, 'hub-1');
        assert.equal(store[0].context.occurrences, 3);
    });

    it('encerra na AILOG com o job da operação mesmo quando o emitente mudou para e-Frete', async () => {
        const restores: Array<() => void> = [];
        const mockMethod = (model: any, method: string, implementation: (...args: any[]) => any) => {
            const originalMethod = model[method];
            let calls = 0;
            model[method] = (...args: any[]) => { calls += 1; return implementation(...args); };
            restores.push(() => { model[method] = originalMethod; });
            return { mock: { callCount: () => calls } };
        };
        const previousKey = process.env.FISCAL_SECRET_KEY;
        process.env.FISCAL_SECRET_KEY = 'ailog-close-fiscal-test-secret';
        try {
            const code = '560000617007';
            mockMethod(prisma.manifestFiscalDocument, 'findMany', async () => [{
                id: 'doc-1', documentType: 'CIOT', number: code, environment: 'HOMOLOGACAO', fiscalEmitterId: 'e-1',
            }]);
            mockMethod(prisma.ciotEmissionJob, 'findFirst', async ({ where }: any) => {
                assert.equal(where.codigoIdentificacaoOperacao, code);
                return { provider: 'AILOG', environment: 'HOMOLOGACAO' };
            });
            mockMethod(prisma.manifest, 'findUnique', async () => ({ fiscalEmitterId: 'e-1', totalWeight: 1000 }));
            mockMethod(prisma.fiscalEmitter, 'findUnique', async () => ({
                id: 'e-1', ciotProvider: 'EFRETE', ailogEnvironment: 'PRODUCAO', ailogAccessKeyEncrypted: sealSecret('ailog-close-test'),
            }));
            const update = mockMethod(prisma.manifestFiscalDocument, 'updateMany', async () => ({ count: 1 }));
            const post = mockMethod(globalThis, 'fetch', async (url: string, init: RequestInit) => {
                assert.equal(url, 'https://way-hml.webrouter.com.br/AilogBankService/api/ciot/v3/encerrar');
                assert.deepEqual(JSON.parse(String(init.body)), { idOperacaoTransporte: code, carga: { peso: 1000 } });
                return Response.json({ idOperacaoTransporte: code, protocolo: 'ENCERRADO-1' });
            });
            assert.deepEqual(await closeFiscalDocumentsForCompletedManifest('manifest-1'), []);
            assert.equal(post.mock.callCount(), 1);
            assert.equal(update.mock.callCount(), 1);
        } finally {
            for (const restore of restores.reverse()) restore();
            if (previousKey === undefined) delete process.env.FISCAL_SECRET_KEY;
            else process.env.FISCAL_SECRET_KEY = previousKey;
        }
    });
});
