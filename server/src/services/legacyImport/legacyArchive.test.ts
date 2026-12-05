import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import prisma from '../../lib/prisma.js';
import { legacyIdFromFileName } from './fileName.js';
import { legacyArchiveTestLock } from './legacyArchiveTestLock.js';
import { archiveLegacyRows, detectKeyColumn, legacyArchiveSummary, parseLegacyExport, searchLegacyArchive } from './legacyArchive.js';

const detail = { Numero: '142', totregs: 2, notas: [{ totregs: 1 }, { Chave: '123' }], ctes: [{ numero: 8 }], manifestos: [] };

it('lê o objeto inteiro do detalhe como uma linha com suas coleções', () => {
    assert.deepEqual(parseLegacyExport(JSON.stringify(detail), { whole: true }), [detail]);
    assert.throws(() => parseLegacyExport('[]', { whole: true }), /objeto JSON/);
});

describe('arquivo do legado', () => {
    const clean = () => prisma.legacyRecord.deleteMany({ where: { entity: { in: ['pedidos_teste', 'titulos_teste', 'detalhe_objeto_inteiro'] } } });
    const lock = legacyArchiveTestLock();
    before(async () => { await lock.acquire(); await clean(); });
    after(async () => { try { await clean(); } finally { await lock.release(); } });

    it('lê CSV, JSON com coleção e JSON Lines', () => {
        assert.equal(parseLegacyExport('Número;Remetente\n10;ACME\n').length, 1);
        assert.deepEqual(parseLegacyExport('{"total":2,"dados":{"itens":[{"a":1},{"a":2}]}}', { collection: 'dados.itens' }), [{ a: 1 }, { a: 2 }]);
        assert.equal(parseLegacyExport('{"totais":{"x":1},"lista":[{"a":1},{"a":2},{"a":3}]}').length, 3);
        assert.equal(parseLegacyExport('{"a":1}\n{"a":2}\n').length, 2);
        // JSON do legado com aspas sem escape e quebra de linha crua dentro do valor
        const broken = parseLegacyExport('[{"codigo": "1", "nome": "ACME "MATRIZ"", "obs": "a\nb"}, {"totregs": 1}]');
        assert.equal((broken[0] as { nome: string }).nome, 'ACME "MATRIZ"');
    });

    it('chave automática só quando preenchida e única', () => {
        assert.equal(detectKeyColumn([{ numero: '1' }, { numero: '2' }]), 'numero');
        assert.equal(detectKeyColumn([{ numero: '1' }, { numero: '1' }]), null);
        assert.throws(() => detectKeyColumn([{ a: 1 }], 'inexistente'), /não existe/);
    });

    it('idempotente: reimportar não duplica; linha alterada atualiza e conta revisão', async () => {
        const rows = parseLegacyExport('Número;Remetente;CNPJ;Valor\n1001;Transportes São João;11.222.333/0001-81;1.234,56\n1002;ACME;99.888.777/0001-66;10,00\n1002;ACME;99.888.777/0001-66;10,00\n');
        const first = await archiveLegacyRows('Pedidos Teste', rows, { sourceFile: 'pedidos-2025.csv' });
        assert.deepEqual([first.entity, first.keyColumn, first.created, first.unchanged], ['pedidos_teste', null, 2, 1]);
        // Sem chave única (1002 repetido), reimportar o mesmo arquivo não cria nada novo.
        const again = await archiveLegacyRows('pedidos_teste', rows);
        assert.deepEqual([again.created, again.updated], [0, 0]);

        const keyed = parseLegacyExport('numero;situacao\nT-1;aberto\nT-2;pago\n');
        await archiveLegacyRows('titulos_teste', keyed);
        const changed = await archiveLegacyRows('titulos_teste', parseLegacyExport('numero;situacao\nT-1;pago\nT-2;pago\n'));
        assert.deepEqual([changed.keyColumn, changed.created, changed.updated, changed.unchanged], ['numero', 0, 1, 1]);
        const t1 = await prisma.legacyRecord.findUniqueOrThrow({ where: { entity_legacyKey: { entity: 'titulos_teste', legacyKey: 'T-1' } } });
        assert.equal(t1.revisions, 1);
        assert.deepEqual(t1.data, { numero: 'T-1', situacao: 'pago' });
    });

    it('pula a linha de totais e aceita chave composta', async () => {
        const rows = [{ totregs: 2, frete: 10 }, { divisao: '9', rota: 'GRU-SLZ', tarifa: 1 }, { divisao: '9', rota: 'GRU-IMP', tarifa: 2 }];
        const r = await archiveLegacyRows('titulos_teste', rows, { keyColumn: 'divisao+rota', metaKey: 'totregs' });
        assert.deepEqual([r.total, r.created, r.keyColumn], [2, 2, 'divisao+rota']);
        assert.ok(await prisma.legacyRecord.findUnique({ where: { entity_legacyKey: { entity: 'titulos_teste', legacyKey: '9|GRU-SLZ' } } }));
        await prisma.legacyRecord.deleteMany({ where: { entity: 'titulos_teste', legacyKey: { contains: '|' } } });
    });

    it('recusa chave que não é única (mesma chave, linhas diferentes) em vez de perder linha', async () => {
        const rows = [{ codigo: '7', documento: '111' }, { codigo: '7', documento: '222' }];
        await assert.rejects(() => archiveLegacyRows('titulos_teste', rows, { keyColumn: 'codigo' }), /não é única/);
        const ok = await archiveLegacyRows('titulos_teste', rows, { keyColumn: 'codigo+documento' });
        assert.equal(ok.created, 2);
        await prisma.legacyRecord.deleteMany({ where: { entity: 'titulos_teste', legacyKey: { startsWith: '7|' } } });
    });

    it('detalhe em linhas de ids diferentes não se sobrescreve (prefixo do id de origem na chave)', async () => {
        const evolucao = (pedido: string) => [{ pedido, id: '1', descricao: `coleta ${pedido}` }, { pedido, id: '2', descricao: `entrega ${pedido}` }];
        const a = await archiveLegacyRows('titulos_teste', evolucao('100'), { keyPrefix: '100' });
        const b = await archiveLegacyRows('titulos_teste', evolucao('200'), { keyPrefix: '200' });
        assert.deepEqual([a.created, b.created, b.updated], [2, 2, 0]);
        const keys = (await prisma.legacyRecord.findMany({ where: { entity: 'titulos_teste', legacyKey: { in: ['100|1', '100|2', '200|1', '200|2'] } }, select: { legacyKey: true } })).map((r) => r.legacyKey).sort();
        assert.deepEqual(keys, ['100|1', '100|2', '200|1', '200|2']);
        await prisma.legacyRecord.deleteMany({ where: { entity: 'titulos_teste', legacyKey: { in: keys } } });
    });

    it('detalhe por id aceita linha sem a chave (previsão de entrega) e substitui pelo conteúdo', async () => {
        const replaceId = { value: '300', whole: false };
        const forecast = (data: string) => ({ datafmt: data, observacoes: '', previsao: 'S' });
        const entity = 'previsao_teste';
        const first = await archiveLegacyRows(entity, [forecast('13/01/2026 08:00')], { keyColumn: 'evolucaoid', keyPrefix: '300', replaceId });
        assert.equal(first.created, 1);
        const second = await archiveLegacyRows(entity, [{ evolucaoid: '9', descricao: 'Coleta realizada' }, forecast('14/01/2026 08:00')], { keyColumn: 'evolucaoid', keyPrefix: '300', replaceId });
        assert.deepEqual([second.created, second.removed], [2, 1]);
        assert.ok(await prisma.legacyRecord.findUnique({ where: { entity_legacyKey: { entity, legacyKey: '300|9' } } }));
        await prisma.legacyRecord.deleteMany({ where: { entity } });
    });

    it('busca por nome sem acento, por CNPJ com ou sem máscara, e resumo por tipo', async () => {
        assert.equal((await searchLegacyArchive({ q: 'sao joao' })).total, 1);
        assert.equal((await searchLegacyArchive({ q: '11222333000181' })).total, 1);
        assert.equal((await searchLegacyArchive({ q: '11.222.333/0001-81', entity: 'pedidos_teste' })).total, 1);
        assert.equal((await searchLegacyArchive({ entity: 'titulos_teste' })).total, 2);
        const summary = await legacyArchiveSummary();
        assert.deepEqual(summary.filter((s) => s.entity.endsWith('_teste')).map((s) => [s.entity, s.count]), [['pedidos_teste', 2], ['titulos_teste', 2]]);
    });

    it('arquiva o detalhe sob o ID do arquivo sem alterar suas chaves e dados', async () => {
        const entity = 'detalhe_objeto_inteiro';
        const sourceFile = 'id-7-p1.json';
        const rows = parseLegacyExport(JSON.stringify(detail), { whole: true });
        const result = await archiveLegacyRows(entity, rows, { sourceFile, metaKey: 'totregs', legacyKey: legacyIdFromFileName(sourceFile) });
        assert.deepEqual([result.total, result.created], [1, 1]);
        const stored = await prisma.legacyRecord.findMany({ where: { entity }, select: { legacyKey: true, data: true } });
        assert.deepEqual(stored, [{ legacyKey: '7', data: detail }]);
    });
});
