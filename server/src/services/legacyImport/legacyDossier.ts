import type { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma.js';
import { AppError } from '../../middleware/errorHandler.js';
import { legacySearchWhere, type LegacyRow } from './legacyArchive.js';

type DossierKind = 'pedido' | 'viagem' | 'cte';

const recordSelect = { id: true, entity: true, legacyKey: true, data: true, updatedAt: true } as const;
const fileSelect = { id: true, entity: true, legacyKey: true, ref: true, kind: true, fileName: true, mimeType: true, size: true } as const;

type StoredRecord = Prisma.LegacyRecordGetPayload<{ select: typeof recordSelect }>;
type LegacyRecordLite = Omit<StoredRecord, 'data' | 'updatedAt'> & { data: LegacyRow; updatedAt: string };
type DossierSection = { entity: string; records: LegacyRecordLite[] };
type DossierLink = { kind: DossierKind; key: string; label: string };
type LegacyFiscalLink = {
    ref: string;
    accessKey: string | null;
    model: string | null;
    number: string | null;
    status: string | null;
    issuedAt: string | null;
    hasPdf: boolean;
    pdfFileId: string | null;
    /** CT-e da emissora `MIN` do legado = Minuta: documento interno, nunca teve XML fiscal. */
    minuta: boolean;
};

/** No Lonngren, a "emissora" MIN é a série de Minutas (sem SEFAZ, sem XML). */
const MINUTA_EMPRESA = 'MIN';
const minutaIds = (rows: LegacyRow[], idField: string) =>
    uniqueKeys(rows.filter((row) => String(row.empresa ?? '').trim().toUpperCase() === MINUTA_EMPRESA).map((row) => row[idField]));

type LegacyDossier = {
    kind: DossierKind;
    key: string;
    base: LegacyRecordLite | null;
    sections: DossierSection[];
    fiscal: LegacyFiscalLink[];
    files: Prisma.LegacyFileGetPayload<{ select: typeof fileSelect }>[];
    links: DossierLink[];
};

const baseEntities: Record<DossierKind, string[]> = {
    pedido: ['pedidos', 'pedidos_canceladas'],
    viagem: ['viagens', 'viagens_canceladas'],
    cte: ['ctes'],
};
const SECTION_LIMIT = 500;

function isLegacyRow(value: unknown): value is LegacyRow {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toRecordLite(row: StoredRecord): LegacyRecordLite {
    return { ...row, data: isLegacyRow(row.data) ? row.data : {}, updatedAt: row.updatedAt.toISOString() };
}

function byJsonId(field: 'pedido' | 'viagem', key: string): Prisma.LegacyRecordWhereInput[] {
    const path = [field];
    const conditions: Prisma.LegacyRecordWhereInput[] = [{ data: { path, equals: key } }];
    const numericKey = Number(key);
    if (/^-?\d+$/.test(key) && Number.isSafeInteger(numericKey)) {
        conditions.push({ data: { path, equals: numericKey } });
    }
    return conditions;
}

function sectionFilters(kind: DossierKind, key: string): Array<Prisma.LegacyRecordWhereInput & { entity: string }> {
    const byKey = { legacyKey: key };
    if (kind === 'pedido') {
        const byPedido = byJsonId('pedido', key);
        return [
            { entity: 'pedido_pessoas', ...byKey },
            { entity: 'pedido_coleta', OR: [byKey, ...byPedido] },
            { entity: 'pedido_evolucao', OR: [byKey, ...byPedido] },
            { entity: 'pedido_imagens', OR: [byKey, ...byPedido] },
            { entity: 'ctes', OR: byPedido },
            { entity: 'notas', OR: byPedido },
            { entity: 'notas_canceladas', OR: byPedido },
        ];
    }
    if (kind === 'viagem') {
        const byViagem = byJsonId('viagem', key);
        return [
            { entity: 'viagem_capa', ...byKey },
            { entity: 'viagem_itens', ...byKey },
            { entity: 'viagem_mdfes', ...byKey },
            { entity: 'viagem_ciot', OR: [byKey, ...byViagem] },
            { entity: 'viagem_financas', OR: [byKey, ...byViagem] },
        ];
    }
    return [];
}

function uniqueKeys(values: unknown[]): string[] {
    const keys = new Set<string>();
    for (const value of values) {
        if (typeof value !== 'string' && typeof value !== 'number') continue;
        const key = String(value).trim();
        if (key) keys.add(key);
    }
    return [...keys];
}

function childRows(value: unknown): LegacyRow[] {
    return Array.isArray(value) ? value.filter(isLegacyRow) : [];
}

function relatedKeys(kind: DossierKind, key: string, base: LegacyRecordLite | null, sections: DossierSection[]) {
    const records = (entity: string) => sections.find((section) => section.entity === entity)?.records ?? [];
    if (kind === 'pedido') {
        const rows = records('ctes').map(({ data }) => data);
        return { ctes: uniqueKeys(rows.map((data) => data.codigo_auto)), mdfes: [], pedidos: [], minutas: minutaIds(rows, 'codigo_auto') };
    }
    if (kind === 'viagem') {
        const itens = records('viagem_itens');
        const ctes = itens.flatMap(({ data }) => childRows(data.ctes));
        const notas = itens.flatMap(({ data }) => childRows(data.notas));
        const manifestos = records('viagem_mdfes').flatMap(({ data }) => childRows(data.manifestos));
        return {
            ctes: uniqueKeys(ctes.map((cte) => cte.sequencial)),
            mdfes: uniqueKeys(manifestos.map((manifesto) => manifesto.manifid)),
            pedidos: uniqueKeys([...notas, ...ctes].map((item) => item.pedido)),
            minutas: minutaIds(ctes, 'sequencial'),
        };
    }
    return { ctes: [key], mdfes: [], pedidos: uniqueKeys([base?.data.pedido]), minutas: base ? minutaIds([{ ...base.data, codigo_auto: key }], 'codigo_auto') : [] };
}

async function loadFiscalAndFiles(refs: string[], pedidoRef: string | null, minutaRefs: Set<string>) {
    const fileFilters: Prisma.LegacyFileWhereInput[] = [];
    if (refs.length) fileFilters.push({ kind: 'pdf', ref: { in: refs } });
    if (pedidoRef) fileFilters.push({ kind: 'image', ref: pedidoRef });

    const [documents, files] = await Promise.all([
        refs.length ? prisma.externalFiscalDocument.findMany({
            where: { legacyRef: { in: refs } },
            select: { legacyRef: true, accessKey: true, model: true, number: true, status: true, issuedAt: true },
            orderBy: [{ issuedAt: 'desc' }, { accessKey: 'asc' }],
            distinct: ['legacyRef'],
        }) : [],
        fileFilters.length ? prisma.legacyFile.findMany({
            where: { OR: fileFilters },
            select: fileSelect,
            orderBy: [{ entity: 'asc' }, { legacyKey: 'asc' }],
        }) : [],
    ]);

    const documentByRef = new Map(documents.map((document) => [document.legacyRef, document]));
    const pdfIdByRef = new Map<string, string>();
    for (const file of files) {
        if (file.kind === 'pdf' && file.ref && !pdfIdByRef.has(file.ref)) pdfIdByRef.set(file.ref, file.id);
    }
    const fiscal: LegacyFiscalLink[] = refs.map((ref) => {
        const document = documentByRef.get(ref);
        return {
            ref,
            accessKey: document?.accessKey ?? null,
            model: document?.model ?? null,
            number: document ? String(document.number) : null,
            status: document?.status ?? null,
            issuedAt: document?.issuedAt.toISOString() ?? null,
            hasPdf: pdfIdByRef.has(ref),
            pdfFileId: pdfIdByRef.get(ref) ?? null,
            minuta: minutaRefs.has(ref),
        };
    });
    return { fiscal, files };
}

export async function buildLegacyDossier(kind: DossierKind, key: string): Promise<LegacyDossier> {
    const entities = baseEntities[kind];
    const [bases, loadedSections] = await Promise.all([
        prisma.legacyRecord.findMany({ where: { entity: { in: entities }, OR: [{ legacyKey: key }, { legacyKey: { startsWith: `${key}|` } }] }, select: recordSelect, orderBy: { legacyKey: 'asc' } }),
        Promise.all(sectionFilters(kind, key).map(async (where) => ({
            entity: where.entity,
            records: (await prisma.legacyRecord.findMany({
                where,
                select: recordSelect,
                orderBy: { legacyKey: 'asc' },
                take: SECTION_LIMIT,
            })).map(toRecordLite),
        }))),
    ]);
    const baseRow = bases.find((row) => row.entity === entities[0]) ?? bases[0];
    const base = baseRow ? toRecordLite(baseRow) : null;
    const sections = loadedSections.filter(({ records }) => records.length > 0);
    if (!base && sections.length === 0) throw new AppError('Registro do legado não encontrado.', 404);

    const { ctes, mdfes, pedidos, minutas } = relatedKeys(kind, key, base, sections);
    const refs = [...mdfes.map((id) => `mdfe:${id}`), ...ctes.map((id) => `cte:${id}`)];
    const minutaRefs = new Set(minutas.map((id) => `cte:${id}`));
    const { fiscal, files } = await loadFiscalAndFiles(refs, kind === 'pedido' ? `pedido:${key}` : null, minutaRefs);
    const links: DossierLink[] = pedidos.map((id) => ({ kind: 'pedido', key: id, label: `Pedido ${id}` }));
    if (kind !== 'cte') links.push(...ctes.map((id): DossierLink => ({ kind: 'cte', key: id, label: `${minutaRefs.has(`cte:${id}`) ? 'Minuta' : 'CT-e'} ${id}` })));

    return { kind, key, base, sections, fiscal, files, links };
}

export async function legacyFacets(q: string): Promise<Array<{ entity: string; count: number }>> {
    const rows = await prisma.legacyRecord.groupBy({
        by: ['entity'],
        where: legacySearchWhere({ q }),
        _count: { _all: true },
        orderBy: [{ _count: { entity: 'desc' } }, { entity: 'asc' }],
    });
    return rows.map(({ entity, _count }) => ({ entity, count: _count._all }));
}
