import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Prisma } from '@prisma/client';
import prisma from '../../../lib/prisma.js';
import { listInvoiceableOrders, summarizeUnbilledFreight } from '../../billing/invoiceableOrders.js';
import { archiveLegacyRows, parseLegacyExport } from '../legacyArchive.js';
import { completeManifest } from '../../manifestLifecycle.js';
import { getNextOrderNumber } from '../../orderSequence.js';
import { TSM_OWN_NUMBER_FLOOR } from '../../orderNumberFloor.js';
import { getNextFiscalEmitterMinutaNumber, getNextMinutaNumber, reserveFreightFiscalNumber } from '../../freightEmission.js';
import { reserveNextMdfeNumber } from '../../acbr/mdfeNumbering.js';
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
    ['pedido_evolucao', `${delivered}|800`, { pedido: delivered, evolucaoid: '800', descricao: 'Entrega confirmada PRC', data: '12/01/2026', ocorrencia: occurrenceCode }],
    ['pedido_evolucao', `${delivered}|1`, { pedido: delivered, codigo: '1', descricao: 'Catálogo indevido', entrega: 'S', entregue: 'S' }],
    ['pedido_evolucao', `${pending}|1`, { pedido: pending, codigo: '1', descricao: 'Catálogo indevido', entrega: 'S', entregue: 'S' }],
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
        { manifid: 'prc-mdfe', chave: mdfeKey, status: 'A', protocolo: '1110001' },
        { manifid: 'prc-mdfe2', chave: cancelledMdfeKey, status: 'CANCELADO' },
    ] }],
    ['financeiro_receitas', 'prc-paid', { ...title, codigo: 'prc-paid', documento: 'PRC-1', pago: '150,25', dtpago: '2026-01-28' }],
    // `pago` repete o valor no Lonngren mesmo sem baixa: só a data de pagamento marca PAID.
    ['financeiro_receitas', 'prc-pending', { ...title, codigo: 'prc-pending', documento: 'PRC-2', pessoa: '', historico: 'CTRC(s):MIN-123, GRU-456', dtvencto: '2026-12-20', pago: '150,25', pagamento: '0000-00-00' }],
    ['financeiro_receitas', 'prc-overdue', { ...title, codigo: 'prc-overdue', documento: 'PRC-4', historico: 'CTRC(s):MIN-123', pago: '150,25', pagamento: '0000-00-00' }],
    ['financeiro_receitas', 'prc-cancelled', { ...title, codigo: 'prc-cancelled', documento: 'PRC-3', historico: 'CTRC(s):MIN-123', status: 'C', pago: '150.25' }],
];

const archived = source.map(([entity, key, data]) => ({ entity, legacyKey: ['pedido_pessoas', 'pedido_evolucao', 'ctes', 'viagem_capa', 'viagem_itens', 'viagem_mdfes', 'financeiro_receitas'].includes(entity) ? key : `tst-prc-${key}`, rowHash: key, searchText: '', data }));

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
        assert.ok(first.outcomes.some((row) => row.entity === 'pedidos' && row.result === 'rejected' && row.legacyKey === `tst-prc-${collision}` && /número já usado por pedido criado no TSM/.test(row.detail ?? '')));
        assert.ok(first.outcomes.some((row) => row.entity === 'ctes' && row.result === 'rejected' && /AP/.test(row.detail ?? '')));
        const rows = new Map((await demands()).map((row) => [String(row.orderNumber), row]));
        assert.deepEqual([delivered, oldCte, pending, cancelled].map((code) => rows.get(code)?.order?.status), ['DELIVERED', 'IN_TRANSIT', 'PENDING', 'CANCELLED']);
        assert.equal(rows.has(outOfPeriod), false);
        assert.equal(rows.get(pending)?.order?.history.length, 0);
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
        assert.equal((await prisma.orderSequenceConfig.findUniqueOrThrow({ where: { id: 'global' } })).lastNumber, Math.max(sequenceBefore, TSM_OWN_NUMBER_FLOOR));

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
        assert.equal(trip.status, 'IN_PROGRESS');
        assert.equal(trip.completedAt, null);
        assert.equal(trip.driver?.document, driver);
        assert.equal(trip.vehicleAssignments[0]?.vehicleUnit?.plate, 'PRC1D23');
        assert.deepEqual(new Set(trip.fiscalDocuments.map((doc) => `${doc.documentType}:${doc.status}:${doc.accessKey}`)), new Set([
            `MDFE:AUTHORIZED:${mdfeKey}`, `MDFE:CANCELLED:${cancelledMdfeKey}`,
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
    it('recorta pedidos e fretes pela sua janela e reavalia baixas de títulos em uma janela maior', async () => {
        const { outcomes } = await promoteLegacyArchive({
            ...opts, dryRun: false, only: ['pedidos', 'ctes', 'faturas'],
            incremental: {
                changedSince: new Date(),
                windows: { pedidos: '2026-11-01', ctes: '2026-11-01', financeiro_receitas: '2025-12-01' },
            },
        });
        assert.deepEqual(outcomes.filter((row) => row.entity === 'pedidos').map((row) => row.key), [pending]);
        assert.ok(outcomes.some((row) => row.entity === 'ctes' && row.group === 'minutas' && row.legacyKey === 'prc-min-pending'));
        assert.ok(outcomes.every((row) => row.legacyKey !== 'prc-cte'));
        assert.ok(outcomes.some((row) => row.entity === 'faturas' && row.legacyKey === 'prc-paid'));
    });

    it('substitui a evolução pelo ID e apaga apenas o histórico legado obsoleto', async () => {
        const seeded = (await demands()).find((demand) => demand.orderNumber === Number(delivered))!.order!;
        await prisma.orderHistory.createMany({ data: [
            { id: 'legado:evolucao:prc-catalogo-antigo', orderId: seeded.id, eventType: 'NOTE', description: 'Catálogo indevido' },
            { id: 'tsm-prc-native', orderId: seeded.id, eventType: 'NOTE', description: 'Evento do TSM' },
        ] });
        const body = JSON.stringify({
            evolucao: [
                { evolucaoid: '800', pedido: delivered, descricao: 'Entrega confirmada PRC', data: '12/01/2026', ocorrencia: occurrenceCode },
                // O Lonngren põe a previsão de entrega na mesma lista, sem evolucaoid.
                { datafmt: '13/01/2026 08:00', observacoes: '', previsao: 'S' },
            ],
            ocorrencias: [{ codigo: '1', entrega: 'S' }, { codigo: '2', entregue: 'S' }],
        });
        const snapshot = parseLegacyExport(body, { collection: 'evolucao' });
        const result = await archiveLegacyRows('pedido_evolucao', snapshot, {
            keyColumn: 'evolucaoid', keyPrefix: delivered, replaceId: { value: delivered, whole: false },
        });
        assert.equal(result.removed, 1);
        assert.ok(await prisma.legacyRecord.findUnique({ where: { entity_legacyKey: { entity: 'pedido_evolucao', legacyKey: `${pending}|1` } } }));
        assert.ok(await prisma.legacyRecord.findFirst({ where: { entity: 'pedido_coleta' } }));
        await promoteLegacyArchive({ ...opts, dryRun: false, only: ['pedidos'] });
        const history = await prisma.orderHistory.findMany({ where: { orderId: seeded.id } });
        assert.deepEqual(new Set(history.filter((event) => !event.id.startsWith('legado:coleta:')).map((event) => event.description)),
            new Set(['Entrega confirmada PRC', 'Evento do TSM']));
        assert.equal(history.find((event) => event.description === 'Entrega confirmada PRC')?.eventType, 'DELIVERED');
        const removed = await archiveLegacyRows('pedido_evolucao', [], { keyColumn: 'evolucaoid', keyPrefix: delivered, replaceId: { value: delivered, whole: false } });
        assert.equal(removed.removed, 2); // o evento e a previsão de entrega
        await promoteLegacyArchive({ ...opts, dryRun: false, only: ['pedidos'] });
        assert.equal(await prisma.orderHistory.count({ where: { orderId: seeded.id, id: { startsWith: 'legado:evolucao:' } } }), 0);
        assert.ok(await prisma.orderHistory.findUnique({ where: { id: 'tsm-prc-native' } }));
    });

    it('acompanha o F do Lonngren e preserva viagem encerrada pelo TSM', async () => {
        const where = { legacyRef: 'legado:viagem:prc-trip' };
        const trip = async () => prisma.manifest.findUniqueOrThrow({ where, include: { fiscalDocuments: true } });
        const origin = async (status: string) => prisma.legacyRecord.update({
            where: { entity_legacyKey: { entity: 'viagem_mdfes', legacyKey: 'prc-trip' } },
            data: { data: { manifestos: [{ manifid: 'prc-mdfe', chave: mdfeKey, status }] } },
        });
        await origin('F');
        await promoteLegacyArchive({ ...opts, dryRun: false, only: ['viagens'] });
        assert.equal((await trip()).status, 'COMPLETED');
        assert.equal((await trip()).fiscalDocuments.find((doc) => doc.accessKey === mdfeKey)?.status, 'CLOSED');
        await origin('A');
        await promoteLegacyArchive({ ...opts, dryRun: false, only: ['viagens'] });
        const open = await trip();
        assert.equal(open.status, 'IN_PROGRESS');
        const prior = await prisma.operationSettings.findUnique({ where: { id: 'global' } });
        const setCutover = (legacyCutoverAt: Date | null) => prisma.operationSettings.upsert({
            where: { id: 'global' }, create: { legacyCutoverAt }, update: { legacyCutoverAt },
        });
        try {
            await setCutover(null);
            await assert.rejects(() => completeManifest(open.id, { userId: 'admin-prc', role: 'ADMIN' }), /Registre a virada/);
            await setCutover(new Date('2026-01-01T00:00:00Z'));
            await completeManifest(open.id, { userId: 'admin-prc', role: 'ADMIN' });
            assert.equal((await trip()).status, 'COMPLETED');
            assert.equal((await prisma.fiscalClosureTask.findUnique({ where: { manifestId: open.id } }))?.status, 'PENDING');
        } finally {
            if (prior) await setCutover(prior.legacyCutoverAt);
            else await prisma.operationSettings.delete({ where: { id: 'global' } });
        }
        await prisma.manifestFiscalDocument.update({ where: { id: open.fiscalDocuments.find((doc) => doc.accessKey === mdfeKey)!.id }, data: { status: 'CLOSED', closedAt: opts.now } });
        const rerun = await promoteLegacyArchive({ ...opts, dryRun: false, only: ['viagens'] });
        assert.ok(rerun.outcomes.some((row) => row.result === 'unchanged' && /encerrado pelo TSM/.test(row.detail ?? '')));
        assert.equal((await trip()).fiscalDocuments.find((doc) => doc.accessKey === mdfeKey)?.closedAt?.toISOString(), opts.now.toISOString());
    });

    it('reserva pedido e minuta no piso e bloqueia série fiscal sem consumir números', async () => {
        const hub = await prisma.hub.findUniqueOrThrow({ where: { code: 'PRC-TEST' } });
        const person = await prisma.person.findUniqueOrThrow({ where: { document: payer } });
        const previousSettings = await prisma.operationSettings.findUnique({ where: { id: 'global' } });
        const emitter = await prisma.fiscalEmitter.create({
            data: { personId: person.id, hubId: hub.id, lastMinutaNumber: 10, environment: 'PRODUCAO', lastCteNumber: 454 },
        });
        const scope = { cnpj: payer, model: 'CTE' as const, series: 1, environment: 'PRODUCAO' as const };
        const nextCte = () => prisma.$transaction((tx) => reserveFreightFiscalNumber(scope, hub.id, emitter.id, tx));
        const setCutover = (legacyCutoverAt: Date | null) => prisma.operationSettings.upsert({
            where: { id: 'global' }, update: { legacyCutoverAt }, create: { legacyCutoverAt },
        });
        const blocked = (error: unknown) => !!error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 422;
        try {
            await prisma.orderSequenceConfig.update({ where: { id: 'global' }, data: { lastNumber: 100 } });
            await prisma.hub.update({ where: { id: hub.id }, data: { lastMinutaNumber: 70 } });
            assert.equal(await getNextOrderNumber(), 1_000_001);
            assert.equal(await getNextMinutaNumber(hub.id), 1_000_001);
            assert.equal(await getNextFiscalEmitterMinutaNumber(emitter.id), 1_000_001);
            await setCutover(null);
            await assert.rejects(nextCte, blocked);
            await assert.rejects(() => reserveNextMdfeNumber(emitter.id), blocked);
            assert.equal((await prisma.fiscalEmitter.findUniqueOrThrow({ where: { id: emitter.id } })).lastCteNumber, 454);
            await setCutover(new Date('2026-01-01T00:00:00Z'));
            await assert.rejects(nextCte, /Lonngren está à frente/);
            await assert.rejects(() => reserveNextMdfeNumber(emitter.id), /Lonngren está à frente/);
            await prisma.fiscalEmitter.update({ where: { id: emitter.id }, data: { lastCteNumber: 456, lastMdfeNumber: 1 } });
            assert.equal(await nextCte(), 457);
            assert.deepEqual(await reserveNextMdfeNumber(emitter.id), { nMDF: 2, serie: 1 });
            await setCutover(null);
            await prisma.fiscalEmitter.update({ where: { id: emitter.id }, data: { mdfeSeries: 2, lastMdfeNumber: 0 } });
            await assert.rejects(() => reserveNextMdfeNumber(emitter.id), /Até a virada do Lonngren/);
            assert.equal((await prisma.fiscalEmitter.findUniqueOrThrow({ where: { id: emitter.id } })).lastMdfeNumber, 0);
        } finally {
            if (previousSettings) await setCutover(previousSettings.legacyCutoverAt);
            else await prisma.operationSettings.delete({ where: { id: 'global' } });
            await prisma.fiscalEmitter.delete({ where: { id: emitter.id } });
        }
    });

    it('importa entregas sem MDF-e próprio, vincula a cobertura por pedido e acompanha a chegada no próximo sync', async () => {
        const departure = '02/12/2026';
        const recent = 'prc-delivery-recent';
        const old = 'prc-delivery-old';
        const monthStart = new Date('2026-12-01T03:00:00Z');
        const deliveryRows: FixtureRow[] = [
            ['viagens', `${recent}|unused`, { numero: recent, dtsaida: departure, dtchegada: '', mdfesit: '' }],
            ['viagem_capa', recent, { coleta_entrega: 'Entrega', dt_saida: departure, itens: [{ sequencial: 'prc-cte' }, { pedido: pending }] }],
            ['viagens', old, { numero: old, dtsaida: '03/02/2021', rota: 'Entregas locais', mdfesit: '' }],
        ];
        const deliveryRefs = [recent, old].map((number) => `legado:viagem:${number}`);
        const alternateKey = '5'.repeat(44);
        const previousDetail = { entity: 'viagem_mdfes', legacyKey: 'prc-trip' };
        const archivedDetail = await prisma.legacyRecord.findUniqueOrThrow({ where: { entity_legacyKey: previousDetail } });
        const authorizedMdfe = await prisma.externalFiscalDocument.findUniqueOrThrow({ where: { accessKey: mdfeKey } });
        const findTrip = (number: string) => prisma.manifest.findUniqueOrThrow({
            where: { legacyRef: `legado:viagem:${number}` }, include: { legs: { include: { order: true } }, fiscalDocuments: true, fiscalClosureTask: true },
        });
        try {
            await prisma.legacyRecord.createMany({ data: deliveryRows.map(([entity, legacyKey, data]) => ({ entity, legacyKey, data, rowHash: legacyKey, searchText: '' })) });
            const tripOpts = { ...opts, dryRun: false, only: ['viagens'] };
            const first = await promoteLegacyArchive(tripOpts);
            const opened = await findTrip(recent);
            assert.deepEqual([opened.tripType, opened.status, opened.completedAt, opened.fiscalDocuments, opened.fiscalClosureTask], ['DELIVERY', 'IN_PROGRESS', null, [], null]);
            assert.deepEqual(Object.fromEntries(opened.legs.map((leg) => [leg.order.demandId, [leg.legType, leg.legacyCoveringMdfeKey]])), {
                [(await demands()).find((demand) => demand.orderNumber === Number(oldCte))!.id]: ['ENTREGA', mdfeKey],
                [(await demands()).find((demand) => demand.orderNumber === Number(pending))!.id]: ['ENTREGA', null],
            });
            const historical = await findTrip(old);
            assert.deepEqual([historical.tripType, historical.status, historical.arrivedAt, historical.completedAt, historical.fiscalDocuments], ['DELIVERY', 'COMPLETED', null, null, []]);
            assert.match(first.outcomes.find((row) => row.key === historical.legacyRef)?.detail ?? '', /sem chegada registrada no Lonngren/);

            await prisma.externalFiscalDocument.update({ where: { accessKey: mdfeKey }, data: {
                xml: `<mdfeProc><MDFe><infMDFe><infDoc><infMunDescarga><infCTe><chCTe>${cteKey}</chCTe></infCTe></infMunDescarga></infDoc></infMDFe></MDFe></mdfeProc>`,
            } });
            await prisma.externalFiscalDocument.create({ data: {
                model: 'MDFE', emitterCnpj: payer, series: 1, number: 2, environment: 'PRODUCAO', accessKey: alternateKey,
                issuedAt: authorizedMdfe.issuedAt, authorizedAt: authorizedMdfe.authorizedAt, protocol: authorizedMdfe.protocol, xml: '<synthetic/>', xmlSha256: 'synthetic',
            } });
            await prisma.legacyRecord.update({ where: { entity_legacyKey: previousDetail }, data: { data: { manifestos: [
                { manifid: 'prc-mdfe', chave: mdfeKey, status: 'A' }, { manifid: 'prc-mdfe-alternate', chave: alternateKey, status: 'F' },
            ] } } });
            const incremental = { changedSince: monthStart, windows: { viagens: '2026-12-01' } };
            const again = await promoteLegacyArchive({ ...tripOpts, incremental });
            assert.equal(again.outcomes.find((row) => row.key === opened.legacyRef)?.result, 'unchanged');
            await prisma.legacyRecord.update({ where: { entity_legacyKey: { entity: 'viagem_capa', legacyKey: recent } }, data: {
                data: { ...deliveryRows[1][2], dt_chegada: '04/12/2026', hr_chegada: '08:10' },
            } });
            await promoteLegacyArchive({ ...tripOpts, incremental });
            const closed = await findTrip(recent);
            assert.equal(closed.status, 'COMPLETED');
            assert.equal(closed.completedAt?.toISOString(), '2026-12-04T11:10:00.000Z');
            assert.equal(closed.legs.find((leg) => leg.legacyCoveringMdfeKey)?.legacyCoveringMdfeKey, mdfeKey);
            assert.deepEqual([closed.fiscalDocuments, closed.fiscalClosureTask], [[], null]);
        } finally {
            await prisma.externalFiscalDocument.deleteMany({ where: { accessKey: alternateKey } });
            await prisma.externalFiscalDocument.update({ where: { accessKey: mdfeKey }, data: { xml: authorizedMdfe.xml } });
            await prisma.legacyRecord.update({ where: { entity_legacyKey: previousDetail }, data: { data: archivedDetail.data as Prisma.InputJsonValue } });
            await prisma.manifest.deleteMany({ where: { legacyRef: { in: deliveryRefs } } });
            await prisma.legacyRecord.deleteMany({ where: { OR: deliveryRows.map(([entity, legacyKey]) => ({ entity, legacyKey })) } });
        }
    });

});
