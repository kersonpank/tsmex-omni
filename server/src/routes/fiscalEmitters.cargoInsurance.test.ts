import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../lib/prisma.js';
import { openSecret, sealSecret } from '../lib/secretBox.js';
import { errorHandler } from '../middleware/errorHandler.js';

describe('fiscalEmitters routes — seguro da carga e credenciais e-Frete', () => {
    const jwtSecret = `it-secret-fiscal-insurance-${Date.now()}`;
    const fiscalSecret = 'test-secret-test-secret-test-secret';
    const previousSecret = process.env.JWT_SECRET;
    const previousFiscalSecret = process.env.FISCAL_SECRET_KEY;
    const original = {
        userFindUnique: prisma.user.findUnique,
        personFindUnique: prisma.person.findUnique,
        fiscalEmitterCreate: prisma.fiscalEmitter.create,
        fiscalEmitterFindUnique: prisma.fiscalEmitter.findUnique,
        fiscalEmitterUpdate: prisma.fiscalEmitter.update,
        checkpointFindUnique: prisma.fiscalDistribuicaoCheckpoint.findUnique,
    };
    let emitter: Record<string, unknown> = {};
    let updateCalls: Array<{ data: Record<string, unknown> }> = [];
    let baseUrl = '';
    let token = '';
    let server: ReturnType<express.Express['listen']> | null = null;

    before(async () => {
        process.env.JWT_SECRET = jwtSecret;
        process.env.FISCAL_SECRET_KEY = fiscalSecret;
        prisma.user.findUnique = (async ({ where }: any) => ({
            id: where.id, email: 'a@tsmex.test', roles: ['ADMIN'], active: true, hubId: null, permissions: [], admin: { id: 'admin-1' }, client: null, link: null,
        })) as any;
        prisma.person.findUnique = (async () => emitter.person) as unknown as typeof original.personFindUnique;
        prisma.fiscalEmitter.create = (async ({ data }: { data: Record<string, unknown> }) => {
            emitter = { ...emitter, ...data };
            return emitter;
        }) as unknown as typeof original.fiscalEmitterCreate;
        prisma.fiscalEmitter.findUnique = (async () => emitter) as any;
        prisma.fiscalEmitter.update = (async (args: any) => {
            updateCalls.push(args);
            emitter = { ...emitter, ...args.data };
            return emitter;
        }) as any;
        prisma.fiscalDistribuicaoCheckpoint.findUnique = (async () => null) as any;
        const { fiscalEmittersRouter } = await import('./fiscalEmitters.js');
        const app = express();
        app.use(express.json());
        app.use('/api/fiscal-emitters', fiscalEmittersRouter);
        app.use(errorHandler);
        server = app.listen(0);
        await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('porta');
        baseUrl = `http://127.0.0.1:${address.port}`;
        token = jwt.sign({ userId: 'admin-1' }, jwtSecret);
    });

    beforeEach(() => {
        updateCalls = [];
        emitter = { id: 'fe-1', personId: 'p-1', person: { documentType: 'CNPJ', document: '12345678000199', legalName: 'T' }, provider: 'SIMULATED', environment: 'HOMOLOGACAO' };
    });

    after(async () => {
        if (server) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
        prisma.user.findUnique = original.userFindUnique;
        prisma.person.findUnique = original.personFindUnique;
        prisma.fiscalEmitter.create = original.fiscalEmitterCreate;
        prisma.fiscalEmitter.findUnique = original.fiscalEmitterFindUnique;
        prisma.fiscalEmitter.update = original.fiscalEmitterUpdate;
        prisma.fiscalDistribuicaoCheckpoint.findUnique = original.checkpointFindUnique;
        if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret;
        if (previousFiscalSecret === undefined) delete process.env.FISCAL_SECRET_KEY; else process.env.FISCAL_SECRET_KEY = previousFiscalSecret;
    });

    const write = async (method: 'POST' | 'PATCH', body: object) => {
        const path = method === 'PATCH' ? '/api/fiscal-emitters/fe-1' : '/api/fiscal-emitters';
        const response = await fetch(`${baseUrl}${path}`, {
            method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() as { data: Record<string, unknown>; error: string } };
    };
    const patch = (body: object) => write('PATCH', body);

    it('grava e devolve seguradora, CNPJ só com dígitos e apólice', async () => {
        const res = await patch({ cargoInsurerName: ' Porto Seguro ', cargoInsurerCnpj: '61.198.164/0001-60', cargoInsurancePolicyNumber: 'APL-9' });
        assert.equal(res.status, 200);
        assert.deepEqual(updateCalls[0].data, { cargoInsurerName: 'Porto Seguro', cargoInsurerCnpj: '61198164000160', cargoInsurancePolicyNumber: 'APL-9' });
        assert.equal(res.body.data.cargoInsurerName, 'Porto Seguro');
        assert.equal(res.body.data.cargoInsurerCnpj, '61198164000160');
        assert.equal(res.body.data.cargoInsurancePolicyNumber, 'APL-9');
    });

    it('recusa CNPJ da seguradora que não tem 14 dígitos e não grava', async () => {
        const res = await patch({ cargoInsurerCnpj: '123' });
        assert.equal(res.status, 400);
        assert.match(res.body.error, /14 dígitos/);
        assert.equal(updateCalls.length, 0);
    });

    it('campo vazio limpa o valor', async () => {
        const res = await patch({ cargoInsurerName: '', cargoInsurerCnpj: '' });
        assert.equal(res.status, 200);
        assert.deepEqual(updateCalls[0].data, { cargoInsurerName: null, cargoInsurerCnpj: null });
    });

    it('averbação AT&M: cifra a senha, não a devolve e senha vazia não altera', async () => {
        const res = await patch({ averbacaoProvider: 'ATM', atmCode: ' COD ', atmUser: 'usr', atmPassword: 'senha-secreta', atmEnvironment: 'PRODUCAO', cargoTracked: true, cargoLoadUnloadCovered: true });
        assert.equal(res.status, 200);
        const data = updateCalls[0].data as Record<string, unknown>;
        assert.match(String(data.atmPasswordEncrypted), /^v1:/);
        assert.ok(!JSON.stringify(data).includes('senha-secreta'));
        assert.equal(data.atmCode, 'COD');
        assert.equal(data.cargoTracked, true);
        assert.equal(res.body.data.hasAtmPassword, true);
        assert.equal(res.body.data.atmPasswordEncrypted, undefined);
        assert.ok(!JSON.stringify(res.body).includes('senha-secreta'));

        updateCalls = [];
        const blank = await patch({ atmUser: 'outro', atmPassword: '' });
        assert.equal(blank.status, 200);
        assert.equal('atmPasswordEncrypted' in (updateCalls[0].data as object), false);
        assert.equal(blank.body.data.hasAtmPassword, true);
    });

    it('cadastra usuário e senha e-Frete e omite a senha da resposta', async () => {
        const efretePassword = ' e-frete-secreta! ';
        const res = await write('POST', {
            personId: 'adc6a521-81f7-429a-9dd2-76240ace71ca',
            efreteEnvironment: 'PRODUCAO',
            efreteUser: ' loja-ciot ',
            efretePassword,
        });
        assert.equal(res.status, 201);
        assert.equal(emitter.efreteUser, 'loja-ciot');
        assert.equal(emitter.efreteEnvironment, 'PRODUCAO');
        assert.equal('efretePassword' in emitter, false);
        assert.equal(openSecret(String(emitter.efretePasswordEncrypted)), efretePassword);
        assert.equal(res.body.data.efreteUser, 'loja-ciot');
        assert.equal(res.body.data.hasEfretePassword, true);
        assert.equal('efretePassword' in res.body.data, false);
        assert.equal('efretePasswordEncrypted' in res.body.data, false);
    });

    it('atualiza a senha e-Frete e a preserva em patches com senha vazia ou ausente', async () => {
        const efretePassword = 'e-frete-secreta!';
        const res = await patch({ efreteUser: ' loja-ciot ', efretePassword });
        assert.equal(res.status, 200);
        const sealed = String(updateCalls[0].data.efretePasswordEncrypted);
        assert.equal(openSecret(sealed), efretePassword);
        assert.equal('efretePassword' in updateCalls[0].data, false);
        assert.equal(res.body.data.efreteUser, 'loja-ciot');
        assert.equal(res.body.data.hasEfretePassword, true);
        assert.equal('efretePassword' in res.body.data, false);
        assert.equal('efretePasswordEncrypted' in res.body.data, false);

        for (const body of [{ efretePassword: '' }, { efretePassword: '   ' }, {}]) {
            const unchanged = await patch({ efreteUser: 'novo-usuario', ...body });
            assert.equal(unchanged.status, 200);
            assert.deepEqual(updateCalls.at(-1)?.data, { efreteUser: 'novo-usuario' });
            assert.equal(emitter.efretePasswordEncrypted, sealed);
            assert.equal(unchanged.body.data.hasEfretePassword, true);
        }
    });

    it('valida o limite do usuário e da senha e-Frete', async () => {
        assert.equal((await patch({ efreteUser: 'x'.repeat(121) })).status, 400);
        assert.equal((await patch({ efretePassword: 'x'.repeat(201) })).status, 400);
        assert.equal(updateCalls.length, 0);
    });

    it('grava a escolha do CIOT e cifra a chave AILOG, com indicação booleana na resposta', async () => {
        const key = 'segredo-ailog-ficticio';
        const result = await patch({ ciotProvider: 'AILOG', ailogEnvironment: 'PRODUCAO', ailogAccessKey: ` ${key} ` });
        assert.equal(result.status, 200);
        assert.equal(result.body.data.ciotProvider, 'AILOG');
        assert.equal(result.body.data.ailogEnvironment, 'PRODUCAO');
        assert.equal(result.body.data.hasAilogAccessKey, true);
        const changes = updateCalls[0].data;
        assert.equal(openSecret(String(changes.ailogAccessKeyEncrypted)), key);
        assert.ok(!JSON.stringify(changes).includes(key));
        assert.equal('ailogAccessKeyEncrypted' in result.body.data, false);
        assert.ok(!JSON.stringify(result.body).includes(key));
        const blank = await patch({ ailogAccessKey: '   ' });
        assert.equal(blank.body.data.hasAilogAccessKey, true);
        assert.deepEqual(updateCalls[1].data, {});
    });

    it('diagnostica a autenticação e-Frete com as credenciais do emitente', async (t) => {
        const previousIntegrator = process.env.EFRETE_PRODUCAO_INTEGRADOR;
        const integrador = 'hash-integrador-de-teste';
        const usuario = 'usuario-do-emitente';
        const senha = 'senha-do-emitente';
        process.env.EFRETE_PRODUCAO_INTEGRADOR = integrador;
        emitter = {
            ...emitter,
            efreteEnvironment: 'PRODUCAO',
            efreteUser: usuario,
            efretePasswordEncrypted: sealSecret(senha),
        };
        const request = globalThis.fetch;
        let loginBody: unknown;
        t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
            const [input, init] = args;
            const url = String(input);
            if (url.startsWith(baseUrl)) return request(...args);
            assert.equal(url, 'https://sistema.efrete.com.br/services/Logon/Login');
            loginBody = JSON.parse(String(init?.body));
            return Response.json({ Sucesso: true, Token: 'token-de-teste' });
        });
        try {
            const res = await fetch(`${baseUrl}/api/fiscal-emitters/fe-1/efrete-diagnostics`, { headers: { authorization: `Bearer ${token}` } });
            assert.equal(res.status, 200);
            assert.deepEqual(loginBody, { Usuario: usuario, Senha: senha, Integrador: integrador, Versao: 1 });
            assert.deepEqual(await res.json(), {
                success: true,
                data: {
                    provider: 'EFRETE', environment: 'PRODUCAO', authentication: 'OK', configured: true,
                    baseUrl: 'https://sistema.efrete.com.br',
                },
            });
        } finally {
            if (previousIntegrator === undefined) delete process.env.EFRETE_PRODUCAO_INTEGRADOR;
            else process.env.EFRETE_PRODUCAO_INTEGRADOR = previousIntegrator;
        }
    });
});
