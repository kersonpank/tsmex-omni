import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma.js';
import { AppError } from '../../middleware/errorHandler.js';
import { archiveLegacyRows, searchLegacyArchive } from './legacyArchive.js';
import { legacyArchiveTestLock } from './legacyArchiveTestLock.js';
import { buildLegacyDossier, legacyFacets } from './legacyDossier.js';
import { legacyFileMetadata } from './legacyFiles.js';

const fixture = `dossier_${randomUUID().replaceAll('-', '')}`;
const numericPrefix = randomInt(100_000_000_000, 1_000_000_000_000);
let nextId = 0;
const newKey = () => `${numericPrefix}${String(++nextId).padStart(2, '0')}`;
const issuedAt = new Date('2025-10-02T15:00:00.000Z');

function record(entity: string, legacyKey: string, data: Prisma.InputJsonObject) {
    return { entity, legacyKey, data, sourceFile: fixture, rowHash: randomUUID(), searchText: '' };
}

function createFile(ref: string, extension: 'pdf' | 'jpg') {
    const data = legacyFileMetadata(fixture, `id-${newKey()}.${extension}`, Buffer.from(`fixture ${extension}`), {
        manifest: { ref },
    });
    return prisma.legacyFile.create({ data });
}

function createFiscalDocument(legacyRef: string, model: 'CTE' | 'MDFE') {
    return prisma.externalFiscalDocument.create({
        data: {
            legacyRef, model, issuedAt, number: 74, series: 1, environment: 'HOMOLOGACAO',
            accessKey: BigInt(`0x${randomUUID().replaceAll('-', '')}`).toString().padStart(44, '0'),
            emitterCnpj: '00000000000000', authorizationCStat: 100, protocol: '123456789012345', authorizedAt: issuedAt,
            status: model === 'MDFE' ? 'CLOSED' : 'AUTHORIZED',
            xml: model === 'CTE' ? '<cteProc/>' : '<mdfeProc/>', xmlSha256: fixture, sourceNote: fixture,
        },
    });
}

describe('dossiê do legado', { skip: !process.env.DATABASE_URL && 'DATABASE_URL ausente' }, () => {
    const lock = legacyArchiveTestLock();
    before(() => lock.acquire());
    after(async () => {
        try {
            await prisma.$transaction([
                prisma.legacyRecord.deleteMany({ where: { sourceFile: fixture } }),
                prisma.legacyFile.deleteMany({ where: { entity: fixture } }),
                prisma.externalFiscalDocument.deleteMany({ where: { sourceNote: fixture } }),
            ]);
        } finally {
            await lock.release();
        }
    });

    it('reúne detalhes, notas, CT-e com e sem XML e comprovante do pedido', async () => {
        const pedido = newKey();
        const cteComXml = newKey();
        const cteSemXml = newKey();
        const nota = newKey();
        const notaCancelada = newKey();
        const evolucaoLinha = newKey();
        const imagemLinha = newKey();
        const refComXml = `cte:${cteComXml}`;
        const refSemXml = `cte:${cteSemXml}`;
        await prisma.legacyRecord.createMany({
            data: [
                record('pedidos', pedido, { codigo: pedido, status: 'aberto' }),
                record('pedidos_canceladas', pedido, { codigo: pedido, status: 'cancelado' }),
                record('pedido_pessoas', pedido, { remetente: 'Remetente de teste' }),
                record('pedido_evolucao', evolucaoLinha, { pedido: Number(pedido), descricao: 'Em trânsito' }),
                record('pedido_coleta', `${evolucaoLinha}-col`, { pedido, dtcoleta: '01/10/2026' }),
                record('pedido_evolucao', pedido, { historico: [{ descricao: 'Recebido' }] }),
                record('pedido_imagens', imagemLinha, { pedido }),
                record('ctes', cteComXml, { codigo_auto: Number(cteComXml), pedido }),
                record('ctes', cteSemXml, { codigo_auto: cteSemXml, pedido: Number(pedido), empresa: 'MIN' }),
                record('notas', nota, { nfiscalid: nota, pedido }),
                record('notas_canceladas', notaCancelada, { nfiscalid: notaCancelada, pedido: Number(pedido) }),
                record('notas', pedido, { nfiscalid: pedido, pedido: newKey() }),
                record(`${fixture}_outro`, evolucaoLinha, { pedido: Number(pedido) }),
            ],
        });
        const [document, pdfComXml, pdfSemXml, comprovante] = await Promise.all([
            createFiscalDocument(refComXml, 'CTE'),
            createFile(refComXml, 'pdf'),
            createFile(refSemXml, 'pdf'),
            createFile(`pedido:${pedido}`, 'jpg'),
        ]);
        await createFile(refComXml, 'jpg');

        const dossier = await buildLegacyDossier('pedido', pedido);

        assert.equal(dossier.kind, 'pedido');
        assert.equal(dossier.key, pedido);
        assert.equal(dossier.base?.entity, 'pedidos');
        assert.deepEqual(dossier.base?.data, { codigo: pedido, status: 'aberto' });
        assert.equal(typeof dossier.base?.updatedAt, 'string');
        assert.deepEqual(Object.fromEntries(dossier.sections.map(({ entity, records }) => [entity, records.map((r) => r.legacyKey).sort()])), {
            pedido_pessoas: [pedido],
            pedido_coleta: [`${evolucaoLinha}-col`],
            pedido_evolucao: [pedido, evolucaoLinha].sort(),
            pedido_imagens: [imagemLinha],
            ctes: [cteComXml, cteSemXml].sort(),
            notas: [nota],
            notas_canceladas: [notaCancelada],
        });
        assert.equal(dossier.fiscal.length, 2);
        assert.deepEqual(dossier.fiscal.find((f) => f.ref === refComXml), {
            ref: refComXml, accessKey: document.accessKey, model: 'CTE', number: '74', status: 'AUTHORIZED',
            issuedAt: issuedAt.toISOString(), hasPdf: true, pdfFileId: pdfComXml.id, minuta: false,
        });
        const semXml = dossier.fiscal.find((f) => f.ref === refSemXml);
        assert.ok(semXml);
        assert.equal(semXml.accessKey, null);
        assert.equal(semXml.hasPdf, true);
        assert.equal(semXml.pdfFileId, pdfSemXml.id);
        assert.equal(semXml.minuta, true);
        assert.equal(dossier.links.find((l) => `${l.kind}:${l.key}` === refSemXml)?.label, `Minuta ${cteSemXml}`);
        assert.deepEqual(dossier.files.map((f) => f.id).sort(), [pdfComXml.id, pdfSemXml.id, comprovante.id].sort());
        assert.deepEqual(dossier.files.find((f) => f.id === comprovante.id), {
            id: comprovante.id, entity: comprovante.entity, legacyKey: comprovante.legacyKey, ref: comprovante.ref,
            kind: 'image', fileName: comprovante.fileName, mimeType: 'image/jpeg', size: comprovante.size,
        });
        assert.ok(dossier.files.every((f) => !('storageKey' in f)));
        assert.deepEqual(dossier.links.map(({ kind, key }) => `${kind}:${key}`).sort(), [refComXml, refSemXml].sort());
    });

    it('preserva os detalhes inteiros da viagem e vincula CIOT, MDF-e, CT-e e pedidos distintos', async () => {
        const viagem = newKey();
        const pedido = newKey();
        const outroPedido = newKey();
        const cte = newKey();
        const mdfe = newKey();
        const capa = { numero: viagem, motorista: 'Motorista de teste', contatos: [{ nome: 'Contato' }] };
        const itens = {
            notas: [{ pedido: Number(pedido), notafiscal: '99' }, { pedido: outroPedido, notafiscal: '100' }],
            ctes: [{ sequencial: cte, pedido }, { sequencial: Number(cte), pedido: Number(pedido) }],
            manifestos: [],
        };
        const mdfes = { manifestos: [{ manifid: Number(mdfe), manifesto: '74' }], emissora: 'Emissora', alertas: [] };
        const ciotLinhaString = newKey();
        const ciotLinhaNumero = newKey();
        const financas = { titulos: [{ valor: '100,00' }] };
        await prisma.legacyRecord.createMany({
            data: [
                record('viagens_canceladas', `${viagem}|74`, { numero: viagem, manifesto: '74' }),
                record('viagens_canceladas', `${viagem}|75`, { numero: viagem, manifesto: '75' }),
                record('viagem_capa', viagem, capa),
                record('viagem_itens', viagem, itens),
                record('viagem_mdfes', viagem, mdfes),
                record('viagem_ciot', ciotLinhaString, { viagem, ciot: '101' }),
                record('viagem_ciot', ciotLinhaNumero, { viagem: Number(viagem), ciot: '102' }),
                record('viagem_financas', viagem, financas),
            ],
        });
        const refCte = `cte:${cte}`;
        const refMdfe = `mdfe:${mdfe}`;
        const [docCte, docMdfe, pdfMdfe] = await Promise.all([
            createFiscalDocument(refCte, 'CTE'),
            createFiscalDocument(refMdfe, 'MDFE'),
            createFile(refMdfe, 'pdf'),
        ]);

        const dossier = await buildLegacyDossier('viagem', viagem);

        assert.equal(dossier.base?.entity, 'viagens_canceladas');
        assert.equal(dossier.base?.legacyKey, `${viagem}|74`);
        const sections = new Map(dossier.sections.map(({ entity, records }) => [entity, records]));
        assert.equal(sections.size, 5);
        assert.deepEqual(sections.get('viagem_capa')?.map((r) => r.data), [capa]);
        assert.deepEqual(sections.get('viagem_itens')?.map((r) => r.data), [itens]);
        assert.deepEqual(sections.get('viagem_mdfes')?.map((r) => r.data), [mdfes]);
        assert.deepEqual(sections.get('viagem_financas')?.map((r) => r.data), [financas]);
        assert.deepEqual(sections.get('viagem_ciot')?.map((r) => r.legacyKey).sort(), [ciotLinhaString, ciotLinhaNumero].sort());
        assert.deepEqual(dossier.links.map(({ kind, key }) => `${kind}:${key}`).sort(), [`pedido:${pedido}`, `pedido:${outroPedido}`, refCte].sort());
        assert.equal(dossier.fiscal.length, 2);
        assert.deepEqual(dossier.fiscal.find((f) => f.ref === refMdfe), {
            ref: refMdfe, accessKey: docMdfe.accessKey, model: 'MDFE', number: '74', status: 'CLOSED',
            issuedAt: issuedAt.toISOString(), hasPdf: true, pdfFileId: pdfMdfe.id, minuta: false,
        });
        assert.deepEqual(dossier.fiscal.find((f) => f.ref === refCte), {
            ref: refCte, accessKey: docCte.accessKey, model: 'CTE', number: '74', status: 'AUTHORIZED',
            issuedAt: issuedAt.toISOString(), hasPdf: false, pdfFileId: null, minuta: false,
        });
        assert.deepEqual(dossier.files.map((f) => f.id), [pdfMdfe.id]);
    });

    it('vincula o CT-e ao pedido e às suas próprias referências fiscais', async () => {
        const cte = newKey();
        const pedido = newKey();
        const ref = `cte:${cte}`;
        await prisma.legacyRecord.create({ data: record('ctes', cte, { codigo_auto: cte, pedido: Number(pedido) }) });
        const [doc, pdf] = await Promise.all([createFiscalDocument(ref, 'CTE'), createFile(ref, 'pdf')]);

        const dossier = await buildLegacyDossier('cte', cte);

        assert.equal(dossier.base?.legacyKey, cte);
        assert.deepEqual(dossier.sections, []);
        assert.deepEqual(dossier.fiscal.map((f) => [f.ref, f.accessKey, f.pdfFileId]), [[ref, doc.accessKey, pdf.id]]);
        assert.deepEqual(dossier.files.map((f) => f.id), [pdf.id]);
        assert.deepEqual(dossier.links.map(({ kind, key }) => [kind, key]), [['pedido', pedido]]);
        assert.ok(dossier.links[0]?.label);
    });

    it('retorna as seções sem registro base e limita cada seção a 500 registros', async () => {
        const pedido = newKey();
        await prisma.legacyRecord.createMany({
            data: Array.from({ length: 501 }, (_, index) => record('pedido_imagens', `${pedido}-${index}`, { pedido })),
        });

        const dossier = await buildLegacyDossier('pedido', pedido);

        assert.equal(dossier.base, null);
        assert.deepEqual(dossier.sections.map(({ entity, records }) => [entity, records.length]), [['pedido_imagens', 500]]);
    });

    it('retorna AppError 404 quando não há base nem seções', async () => {
        await assert.rejects(
            () => buildLegacyDossier('pedido', `${fixture}_ausente`),
            (error: unknown) => error instanceof AppError && error.statusCode === 404,
        );
    });

    it('agrupa e ordena facetas com a mesma busca por termos e documento do arquivo', async () => {
        const geral = `${fixture}_geral`;
        const fiscal = `${fixture}_fiscal`;
        const documento = newKey().replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
        await archiveLegacyRows(geral, [
            { codigo: newKey(), cliente: `${fixture} São João`, documento },
            { codigo: newKey(), cliente: `${fixture} São Paulo`, documento },
            { codigo: newKey(), cliente: `${fixture} São João`, documento: newKey() },
        ], { keyColumn: 'codigo', sourceFile: fixture });
        await archiveLegacyRows(fiscal, [
            { codigo: newKey(), cliente: `${fixture} São João`, documento },
            { codigo: newKey(), cliente: `${fixture} Curitiba`, documento },
        ], { keyColumn: 'codigo', sourceFile: fixture });
        const expected = [{ entity: geral, count: 2 }, { entity: fiscal, count: 1 }];
        for (const q of [`${fixture} SÃO ${documento}`, `${fixture} sao ${documento.replace(/\D/g, '')}`]) {
            const facets = await legacyFacets(q);
            assert.deepEqual(facets, expected);
            assert.equal(facets.reduce((sum, f) => sum + f.count, 0), (await searchLegacyArchive({ q })).total);
        }
    });
});
