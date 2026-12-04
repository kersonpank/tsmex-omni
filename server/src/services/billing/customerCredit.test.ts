import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CustomerCreditStatus } from '@prisma/client';
import { AppError } from '../../middleware/errorHandler.js';
import { assertPayerCreditAllowsEmission, CREDIT_STATUS_INFO, payerCreditBlock } from './customerCredit.js';

type Terms = { creditStatus: CustomerCreditStatus; creditStatusReason: string | null; person: { legalName: string } } | null;

function fakeDb(byPerson: Record<string, Terms>) {
    const asked: string[] = [];
    const db = {
        customerTerms: {
            findUnique: async ({ where }: { where: { personId: string } }) => {
                asked.push(where.personId);
                return byPerson[where.personId] ?? null;
            },
        },
    };
    return { db: db as unknown as Parameters<typeof payerCreditBlock>[1], asked };
}

const order = (freightTerm: string | null) => ({
    freightTerm, remetentePersonId: 'rem', destinatarioPersonId: 'des', consignatarioPersonId: null,
});

describe('situação de crédito do tomador', () => {
    it('libera OK e PROTEGIDO; trava BLOQUEADO, DEVEDOR, INATIVO e RECUSADO (como no Lonngren)', () => {
        const liberadas = (Object.keys(CREDIT_STATUS_INFO) as CustomerCreditStatus[]).filter((s) => CREDIT_STATUS_INFO[s].allowsEmission);
        assert.deepEqual(liberadas.sort(), ['OK', 'PROTECTED']);
    });

    it('sem condições comerciais cadastradas, não trava', async () => {
        const { db } = fakeDb({});
        assert.equal(await payerCreditBlock(order('CIF'), db), null);
    });

    it('olha o tomador pelo frete: CIF = remetente, FOB = destinatário', async () => {
        const blocked: Terms = { creditStatus: 'DEBTOR', creditStatusReason: 'títulos vencidos', person: { legalName: 'Cliente Devedor' } };
        const cif = fakeDb({ des: blocked });
        assert.equal(await payerCreditBlock(order('CIF'), cif.db), null);
        assert.deepEqual(cif.asked, ['rem']);
        const fob = fakeDb({ des: blocked });
        const message = await payerCreditBlock(order('FOB'), fob.db);
        assert.match(message ?? '', /Cliente Devedor/);
        assert.match(message ?? '', /"Devedor"/);
        assert.match(message ?? '', /Motivo: títulos vencidos\./);
    });

    it('protegido emite mesmo devendo; recusado não emite', async () => {
        const protegido = fakeDb({ rem: { creditStatus: 'PROTECTED', creditStatusReason: null, person: { legalName: 'P' } } });
        await assertPayerCreditAllowsEmission(order('CIF'), protegido.db);
        const recusado = fakeDb({ rem: { creditStatus: 'REFUSED', creditStatusReason: null, person: { legalName: 'R' } } });
        await assert.rejects(assertPayerCreditAllowsEmission(order('CIF'), recusado.db), (error: unknown) => {
            assert.ok(error instanceof AppError);
            assert.equal(error.statusCode, 422);
            assert.match(error.message, /"Recusado"/);
            return true;
        });
    });
});
