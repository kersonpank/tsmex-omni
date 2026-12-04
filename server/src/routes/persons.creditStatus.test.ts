import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../lib/prisma.js';
import { personsRouter } from './persons.js';
import { errorHandler } from '../middleware/errorHandler.js';

describe('PATCH /persons/:id/credit-status — situação de crédito do cliente', () => {
    let server: ReturnType<express.Express['listen']>;
    let base: string;
    let roles: string[];
    let saved: any;
    const original = { user: prisma.user.findUnique, person: prisma.person.findUnique, upsert: prisma.customerTerms.upsert };
    const oldSecret = process.env.JWT_SECRET;
    before(async () => {
        process.env.JWT_SECRET = 'credit-test';
        prisma.user.findUnique = (async () => ({ id: 'admin-1', active: true, roles, hubId: null })) as any;
        prisma.person.findUnique = (async ({ where }: any) => where.id === 'p' ? { id: 'p' } : null) as any;
        prisma.customerTerms.upsert = (async (args: any) => { saved = args; return { id: 't', personId: 'p', ...args.update }; }) as any;
        const app = express(); app.use(express.json()); app.use('/persons', personsRouter); app.use(errorHandler);
        server = app.listen(0); await new Promise<void>((resolve) => server.once('listening', resolve));
        base = `http://127.0.0.1:${(server.address() as any).port}`;
    });
    beforeEach(() => { roles = ['ADMIN']; saved = undefined; });
    after(async () => {
        prisma.user.findUnique = original.user; prisma.person.findUnique = original.person; prisma.customerTerms.upsert = original.upsert;
        if (oldSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldSecret;
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const patch = (id: string, body: unknown) => fetch(`${base}/persons/${id}/credit-status`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${jwt.sign({ userId: 'admin-1' }, 'credit-test')}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });

    it('bloqueio exige motivo', async () => {
        assert.equal((await patch('p', { status: 'DEBTOR' })).status, 400);
        assert.equal(saved, undefined);
    });

    it('grava situação, motivo, data e quem mudou (cria as condições se faltarem)', async () => {
        assert.equal((await patch('p', { status: 'REFUSED', reason: ' CNPJ negativado ' })).status, 200);
        assert.equal(saved.where.personId, 'p');
        assert.equal(saved.update.creditStatus, 'REFUSED');
        assert.equal(saved.update.creditStatusReason, 'CNPJ negativado');
        assert.equal(saved.update.creditStatusChangedByUserId, 'admin-1');
        assert.ok(saved.update.creditStatusSince instanceof Date);
        assert.equal(saved.create.personId, 'p');
    });

    it('liberar (OK/PROTEGIDO) não exige motivo e limpa o anterior', async () => {
        assert.equal((await patch('p', { status: 'PROTECTED' })).status, 200);
        assert.equal(saved.update.creditStatusReason, null);
    });

    it('rejeita situação inexistente, pessoa inexistente e quem não é ADMIN', async () => {
        assert.equal((await patch('p', { status: 'SUSPENSO', reason: 'x' })).status, 400);
        assert.equal((await patch('nao-existe', { status: 'OK' })).status, 404);
        roles = ['HUB'];
        assert.equal((await patch('p', { status: 'OK' })).status, 403);
    });
});
