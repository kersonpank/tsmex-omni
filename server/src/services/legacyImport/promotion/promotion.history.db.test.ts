import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Prisma } from '@prisma/client';
import prisma from '../../../lib/prisma.js';
import { listInvoiceableOrders, summarizeUnbilledFreight } from '../../billing/invoiceableOrders.js';
import { legacyArchiveTestLock } from '../legacyArchiveTestLock.js';
import { cnpjFrom, cpfFrom } from './promotion.testkit.js';
import { promoteLegacyArchive } from './run.js';

const codes = ['181991', '181992', '181993', '181994', '181995', '181996'];
const [delivered, oldCte, pending, cancelled, outOfPeriod, collision] = codes;
const payer = cnpjFrom('231719320001');
const recipient = cnpjFrom('630277310001');
const driver = cpfFrom('947002985');
const cteKey = '1'.repeat(44);
const mdfeKey = '2'.repeat(44);
const nfKey = '3'.repeat(44);
const cancelledMdfeKey = '4'.repeat(44);
const steps = ['pessoas', 'clientes', 'motoristas', 'veiculos', 'catalogos', 'clientes_tsm', 'pedidos', 'ctes', 'viagens', 'faturas'];
const occurrenceCode = 'PRC-ENTREGUE';
const opts = { only: steps, now: new Date('2026-12-04T12:00:00Z'), hubMap: { GRU: 'PRC-TEST', MIN: 'PRC-TEST' } };
const order = { remnom: 'TSM PRC Remetente', remuf: 'SP', desnom: 'TSM PRC Destinatário', desuf: 'MA', tomador: 'CIF', dtsolic: '10/01/2026', hrsolic: '08:15:00', peso_real: '51,5', metro3: '0.75' };
const title = { dtemis: '2026-01-20', dtvencto: '2026-02-20', valor: '150,25', pessoa: payer };
type FixtureRow = [entity: string, legacyKey: string, data: Prisma.InputJsonObject];
const source: FixtureRow[] = [
    ['pessoas', 'payer', { pessoaid: 'prc-payer', documento: payer, tipodoc: '1', nome: order.remnom }],
    ['clientes', 'payer', { codigo: 'prc-payer', documento: payer, tipodoc: '1', nome: order.remnom }],
    ['motoristas', 'driver', { documento: driver, tipodoc: '2', nome: 'Motorista PRC' }],
    ['veiculos', 'traction', { placa: 'PRC1D23', tipvei: 'CAVALO MECANICO', proprietario: payer }],
    ['pedidos', delivered, { ...order, codigo: delivered }],
    ['pedidos', oldCte, { ...order, codigo: oldCte }],
    ['pedidos', pending, { ...order, codigo: pending, dtsolic: '22/11/2026' }],
    ['pedidos_canceladas', cancelled, { ...order, codigo: cancelled, status: 'C' }],
    ['pedidos', outOfPeriod, { ...order, codigo: outOfPeriod, dtsolic: '31/12/2022' }],
    ['pedidos', collision, { ...order, codigo: collision }],
    ...[delivered, oldCte].map((code): FixtureRow => ['pedido_pessoas', code, {
        remnom: order.remnom, remedt: payer, tpdocrem: '1', remcid: 'Guarulhos', remuf: 'SP', remibge: '3518800',
        desnom: order.desnom, desedt: recipient, tpdocdes: '1', descid: 'São Luís', desuf: 'MA', desibge: '2111300',
    }]),
    ['cat_ocorrencias', 'ocorrencias', { items: [{ codigo: occurrenceCode, descricao: 'Entrega', entrega: 'S', entregue: 'S' }] }],
    ['pedido_evolucao', `${delivered}|1`, { pedido: delivered, descricao: 'Entrega confirmada PRC', entregue: '12/01/2026', ocorrencia_edi: occurrenceCode }],
    ['pedido_coleta', `${delivered}|1`, { pedido: delivered, observacao: 'PRC coleta' }],
    ['notas', 'nf', { pedido: delivered, numero: '991', chave_nfe: nfKey, valor: '999,42', peso: '50.3', dtemissao: '09/01/2026' }],
    ['ctes', 'prc-cte', { codigo_auto: 'prc-cte', pedido: oldCte, empresa: 'GRU', numero: '456', dt_emissao: '2026-01-12', duplicata: 'PRC-1', total: '100.25', frete_valor: '95.00' }],
    ['ctes', 'prc-min', { codigo_auto: 'prc-min', pedido: delivered, empresa: 'MIN', numero: '123', dt_emissao: '2026-01-12', duplicata: 'PRC-1', total: '50' }],
    ['ctes', 'prc-min-pending', { codigo_auto: 'prc-min-pending', pedido: pending, empresa: 'MIN', numero: '125', dt_emissao: '2026-11-25', total: '30' }],
    ['ctes', 'prc-no-xml', { codigo_auto: 'prc-no-xml', pedido: oldCte, empresa: 'GRU', numero: '127', dt_emissao: '2026-01-12', total: '22' }],
    ['ctes', 'prc-unmapped', { codigo_auto: 'prc-unmapped', pedido: pending, empresa: 'AP', numero: '126', dt_emissao: '2026-11-25', total: '30' }],
    ['viagens', 'prc-trip|prc-mdfe', { numero: 'prc-trip', empresa: 'GRU', veiculo: 'PRC1D23', dtsaida: '2026-11-20', dtchegada: '2026-11-21', rota: 'Guarulhos > São Luís', manifesto: 'prc-mdfe' }],
    ['viagens', 'prc-trip|prc-mdfe2', { numero: 'prc-trip', empresa: 'GRU', veiculo: 'PRC1D23', dtsaida: '2026-11-20', dtchegada: '2026-11-21', roteiro: 'Guarulhos > São Luís', manifesto: 'prc-mdfe2' }],
    ['viagem_capa', 'prc-trip', { veiculo: 'PRC1D23', mt_documento: driver, dt_saida: '2026-11-20', dt_chegada: '2026-11-21', km_saida: '200', km_chegada: '300' }],
    ['viagem_itens', 'prc-trip', { notas: [{ pedido: delivered }], ctes: [{ sequencial: 'prc-cte', pedido: oldCte }] }],
    ['viagem_mdfes', 'prc-trip', { manifestos: [
        { manifid: 'prc-mdfe', chave: mdfeKey, status: 'AUTORIZADO', protocolo: '1110001' },
        { manifid: 'prc-mdfe2', chave: cancelledMdfeKey, status: 'CANCELADO' },
    ] }],
    ['financeiro_receitas', 'prc-paid', { ...title, codigo: 'prc-paid', documento: 'PRC-1', pago: '150,25', dtpago: '2026-01-28' }],
    // `pago` repete o valor no Lonngren mesmo sem baixa: só a data de pagamento marca PAID.
    ['financeiro_receitas', 'prc-pending', { ...title, codigo: 'prc-pending', documento: 'PRC-2', pessoa: '', historico: 'CTRC(s):MIN-123, GRU-456', dtvencto: '2026-12-20', pago: '150,25', pagamento: '0000-00-00' }],
    ['financeiro_receitas', 'prc-overdue', { ...title, codigo: 'prc-overdue', documento: 'PRC-4', historico: 'CTRC(s):MIN-123', pago: '150,25', pagamento: '0000-00-00' }],
    ['financeiro_receitas', 'prc-cancelled', { ...title, codigo: 'prc-cancelled', documento: 'PRC-3', historico: 'CTRC(s):MIN-123', status: 'C', pago: '150.25' }],
];

const archived = source.map(([entity, key, data]) => ({ entity, legacyKey: ['pedido_pessoas', 'ctes', 'viagem_capa', 'viagem_itens', 'viagem_mdfes', 'financeiro_receitas'].includes(entity) ? key : `tst-prc-${key}`, rowHash: key, searchText: '', data }));

const refs = codes.map((code) => `legado:pedido:${code}`);
const demands = () => prisma.demand.findMany({ where: { sourceType: 'LEGACY', externalReference: { in: refs } }, include: {
    client: { include: { user: true } },
    order: { include: { remetentePerson: true, destinatarioPerson: true, history: true, invoicesRel: true, freightCalculations: true } },
} });

describe('promoção do histórico Lonngren nas entidades do TSM', () => {
    let sequenceBefore = 0;
    let hadSequence = false;
    let seeded = false;

    const lock = legacyArchiveTestLock();
    before(async () => {
        await lock.acquire();
        const entities = [...new Set(source.map(([entity]) => entity))];
        assert.equal(await prisma.legacyRecord.count({ where: { entity: { in: entities }, legacyKey: { not: { startsWith: 'tst-prc-' } } } }), 0, 'Use um banco de teste sem arquivo legado.');
        assert.equal(await prisma.demand.count({ where: { orderNumber: { in: codes.map(Number) } } }), 0);
        const sequence = await prisma.orderSequenceConfig.findUnique({ where: { id: 'global' } });
        hadSequence = Boolean(sequence);
        sequenceBefore = sequence?.lastNumber ?? 0;
        seeded = true;
        await prisma.hub.create({ data: { code: 'PRC-TEST', name: 'Hub PR C', city: 'Guarulhos', state: 'SP', coverageCities: [], roles: [] } });
        await prisma.vehicleType.create({ data: { name: 'Veículo PR C', code: 'PRC-VEHICLE', maxWeight: 10000, maxVolume: 100, maxValue: 100000 } });
        await prisma.demand.create({ data: { orderNumber: Number(collision), externalReference: 'tst-prc-collision', sourceType: 'FORM', nfNumber: '', nfValue: 0, origin: 'SP', destination: 'MA', commodity: '', weight: 0, volume: 0, riskClass: 'C', intentType: 'COLLECT' } });
        const fiscal = { emitterCnpj: payer, environment: 'PRODUCAO' as const, series: 1, issuedAt: new Date('2026-01-12T09:00:00Z'), authorizedAt: new Date('2026-01-12T09:00:00Z'), protocol: '1110001', xml: '<synthetic/>', xmlSha256: 'synthetic' };
        await prisma.externalFiscalDocument.createMany({ data: [
            { ...fiscal, model: 'CTE', accessKey: cteKey, number: 456, legacyRef: 'cte:prc-cte' },
            { ...fiscal, model: 'MDFE', accessKey: mdfeKey, number: 1, legacyRef: 'mdfe:prc-mdfe' },
        ] });
        await prisma.legacyRecord.createMany({ data: archived });
    });

    after(async () => {
        if (!seeded) return;
        await prisma.invoiceItem.deleteMany({ where: { invoice: { legacyRef: { startsWith: 'legado:fatura:prc-' } } } });
        await prisma.invoice.deleteMany({ where: { legacyRef: { startsWith: 'legado:fatura:prc-' } } });
        await prisma.manifest.deleteMany({ where: { legacyRef: 'legado:viagem:prc-trip' } });
        await prisma.demand.deleteMany({ where: { externalReference: { in: [...refs, 'tst-prc-collision'] } } });
        await prisma.occurrenceType.deleteMany({ where: { code: occurrenceCode } });
        await prisma.user.deleteMany({ where: { person: { document: { in: [payer, recipient] } } } });
        await prisma.account.deleteMany({ where: { companies: { some: { cnpj: payer } } } });
        await prisma.driver.deleteMany({ where: { document: driver } });
        await prisma.vehicleUnit.deleteMany({ where: { plate: 'PRC1D23' } });
        await prisma.person.deleteMany({ where: { document: { in: [payer, recipient, driver] } } });
        await prisma.vehicleType.deleteMany({ where: { code: 'PRC-VEHICLE' } });
        await prisma.hub.deleteMany({ where: { code: 'PRC-TEST' } });
        await prisma.externalFiscalDocument.deleteMany({ where: { accessKey: { in: [cteKey, mdfeKey] } } });
        await prisma.legacyRecord.deleteMany({ where: { OR: archived.map(({ entity, legacyKey }) => ({ entity, legacyKey })) } });
        if (hadSequence) await prisma.orderSequenceConfig.update({ where: { id: 'global' }, data: { lastNumber: sequenceBefore } });
        else await prisma.orderSequenceConfig.deleteMany({ where: { id: 'global' } });
    });
    // Registrado depois da limpeza: o node:test roda os `after` na ordem em que foram declarados.
    after(() => lock.release());

    it('simula todas as dependências, sem gravar nem reservar numeração', async () => {
        const { outcomes } = await promoteLegacyArchive({ ...opts, dryRun: true });
        for (const [entity, count] of [['clientes_tsm', 1], ['pedidos', 4], ['ctes', 4], ['viagens', 1], ['faturas', 4]] as const) {
            assert.equal(outcomes.filter((row) => row.entity === entity && row.result === 'created').length, count, JSON.stringify(outcomes));
        }
        assert.equal(await prisma.user.count({ where: { person: { document: payer } } }), 0);
        assert.equal((await demands()).length, 0);
        assert.equal(await prisma.manifest.count({ where: { legacyRef: 'legado:viagem:prc-trip' } }), 0);
        assert.equal(await prisma.invoice.count({ where: { legacyRef: { startsWith: 'legado:fatura:prc-' } } }), 0);
        assert.equal((await prisma.orderSequenceConfig.findUnique({ where: { id: 'global' } }))?.lastNumber ?? 0, sequenceBefore);
    });

    it('promove pedidos, fretes, viagem e títulos, preserva as filas e atualiza revisões', async () => {
        const first = await promoteLegacyArchive({ ...opts, dryRun: false });
        assert.equal(first.outcomes.filter((row) => row.entity === 'pedidos' && row.result === 'created').length, 4);
        assert.ok(first.outcomes.some((row) => row.entity === 'pedidos' && row.result === 'rejected' && row.legacyKey === `tst-prc-${collision}`));
        assert.ok(first.outcomes.some((row) => row.entity === 'ctes' && row.result === 'rejected' && /AP/.test(row.detail ?? '')));
        const rows = new Map((await demands()).map((row) => [String(row.orderNumber), row]));
        assert.deepEqual([delivered, oldCte, pending, cancelled].map((code) => rows.get(code)?.order?.status), ['DELIVERED', 'DELIVERED', 'PENDING', 'CANCELLED']);
        assert.equal(rows.has(outOfPeriod), false);
        const deliveredDemand = rows.get(delivered)!;
        const deliveredOrder = deliveredDemand.order!;
        assert.equal(deliveredOrder.intakeMode, 'LEGADO');
        assert.equal(deliveredOrder.createdAt.toISOString(), '2026-01-10T11:15:00.000Z');
        assert.deepEqual([deliveredDemand.weight, deliveredDemand.volume, deliveredDemand.nfValue], [51.5, 0.75, 999.42]);
        assert.deepEqual([deliveredOrder.remetentePerson?.document, deliveredOrder.destinatarioPerson?.document], [payer, recipient]);
        assert.deepEqual([deliveredOrder.origemIbgeCode, deliveredOrder.fimIbgeCode], ['3518800', '2111300']);
        const occurrence = await prisma.occurrenceType.findUniqueOrThrow({ where: { code: occurrenceCode } });
        assert.equal(deliveredOrder.history.find((event) => event.description.includes('Entrega confirmada PRC'))?.occurrenceTypeId, occurrence.id);
        assert.ok(deliveredOrder.history.some((event) => event.description.includes('PRC coleta')));
        assert.deepEqual(deliveredOrder.invoicesRel.map((note) => [note.nfNumber, note.nfKey, note.value, note.weight]), [['991', nfKey, 999.42, 50.3]]);
        assert.ok(deliveredDemand.client?.accountId);
        assert.equal(deliveredDemand.client?.user.active, false);
        assert.match(deliveredDemand.client?.user.email ?? '', /@comercial\.tsmex\.local$/);
        assert.equal((await prisma.orderSequenceConfig.findUniqueOrThrow({ where: { id: 'global' } })).lastNumber, Math.max(sequenceBefore, Number(cancelled)));

        const ctes = rows.get(oldCte)!.order!.freightCalculations;
        const cte = ctes.find((calc) => calc.legacyRef === 'legado:cte:prc-cte')!;
        const noXml = ctes.find((calc) => calc.legacyRef === 'legado:cte:prc-no-xml')!;
        const minuta = deliveredOrder.freightCalculations[0];
        assert.deepEqual([cte.documentType, cte.status, cte.cteAccessKey, cte.cteXml, cte.fiscalEmitterId], ['CTE', 'CTE_AUTHORIZED', cteKey, null, null]);
        assert.deepEqual([noXml.documentType, noXml.status, noXml.cteNumber, noXml.cteAccessKey], ['CTE', 'CALCULATED', '127', null]);
        assert.deepEqual([minuta.documentType, minuta.status, minuta.minutaNumber, minuta.fiscalEmitterId], ['MINUTA', 'MINUTA_EMITTED', '123', null]);
        assert.equal((await prisma.hub.findUniqueOrThrow({ where: { id: cte.emissorId } })).code, 'PRC-TEST');

        const trip = await prisma.manifest.findUniqueOrThrow({ where: { legacyRef: 'legado:viagem:prc-trip' }, include: {
            fiscalDocuments: true, legs: true, driver: true, vehicleAssignments: { include: { vehicleUnit: true } },
        } });
        assert.equal(trip.status, 'COMPLETED');
        assert.equal(trip.completedAt?.toISOString().slice(0, 10), '2026-11-21');
        assert.equal(trip.driver?.document, driver);
        assert.equal(trip.vehicleAssignments[0]?.vehicleUnit?.plate, 'PRC1D23');
        assert.deepEqual(new Set(trip.fiscalDocuments.map((doc) => `${doc.documentType}:${doc.status}:${doc.accessKey}`)), new Set([
            `MDFE:CLOSED:${mdfeKey}`, `MDFE:CANCELLED:${cancelledMdfeKey}`,
        ]));
        assert.deepEqual(new Set(trip.legs.map((leg) => leg.orderId)), new Set([deliveredOrder.id, rows.get(oldCte)!.order!.id]));

        const invoices = await prisma.invoice.findMany({ where: { legacyRef: { startsWith: 'legado:fatura:prc-' } }, include: { items: true, receipts: true }, orderBy: { invoiceNumber: 'asc' } });
        assert.deepEqual(invoices.map((inv) => [inv.invoiceNumber, inv.status, inv.items.length, inv.receipts.length]), [
            ['LEG-PRC-1', 'PAID', 2, 0], ['LEG-PRC-2', 'PENDING', 2, 0], ['LEG-PRC-3', 'CANCELLED', 1, 0], ['LEG-PRC-4', 'OVERDUE', 1, 0],
        ]);
        assert.equal(invoices[0].total.toFixed(2), '150.25');
        assert.equal(invoices[0].paidAt?.toISOString().slice(0, 10), '2026-01-28');

        const pendingId = rows.get(pending)!.order!.id;
        const list = () => listInvoiceableOrders({ limit: 100, offset: 0 });
        assert.ok(!(await list()).items.some((item) => item.id === pendingId));
        const dashboard = await summarizeUnbilledFreight();
        await prisma.order.update({ where: { id: pendingId }, data: { legadoPendenteFaturar: true } });
        assert.ok((await list()).items.some((item) => item.id === pendingId));
        assert.equal((await summarizeUnbilledFreight()).count, dashboard.count + 1);

        const second = await promoteLegacyArchive({ ...opts, dryRun: false });
        assert.deepEqual(second.outcomes.filter((row) => row.result === 'created' || row.result === 'updated'), []);
        await prisma.legacyRecord.update({ where: { entity_legacyKey: { entity: 'notas', legacyKey: 'tst-prc-nf' } }, data: {
            data: { pedido: delivered, numero: '991', chave_nfe: nfKey, valor: '1000.42', peso: '50.3', dtemissao: '09/01/2026' },
        } });
        const revision = await promoteLegacyArchive({ ...opts, dryRun: false, only: ['pedidos'] });
        assert.equal(revision.outcomes.filter((row) => row.result === 'updated').length, 1);
        const revised = (await demands()).find((row) => String(row.orderNumber) === delivered)!;
        assert.equal(revised.nfValue, 1000.42);
        assert.equal(revised.order?.invoicesRel[0]?.id, deliveredOrder.invoicesRel[0].id);
    });
});
