import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma.js';
import { normalizeHeader, parseCsv } from './csv.js';
import { parseLegacyJson } from './repairJson.js';

/**
 * Arquivo do sistema legado (LegacyRecord): guarda cada linha exportada de lá como veio.
 * - idempotente: a mesma linha (entidade + chave) entra uma vez; se mudou, atualiza e conta revisão;
 * - chave: a coluna informada, ou a primeira coluna-chave conhecida, ou o hash da linha;
 * - busca: texto sem acento + dígitos de todos os valores (nome, CNPJ, número, chave de CT-e…).
 */
export type LegacyRow = Record<string, unknown>;

export interface ArchiveResult {
    entity: string;
    keyColumn: string | null;
    created: number;
    updated: number;
    unchanged: number;
    removed: number;
    total: number;
}

const KEY_CANDIDATES = ['id', 'codigo', 'cod', 'numero', 'num', 'nr', 'chave', 'chave_acesso', 'documento', 'cnpj_cpf', 'cpf_cnpj', 'cnpj', 'cpf', 'placa'];
const CHUNK = 500;
const registryEntity = /^(?:pessoa_detalhe|cliente_detalhe|cliente_vinculos|motorista_detalhe|veiculo_detalhe|vendedor_detalhe|usuarios|agentes|cat_.+)$/;
// Inclui a senha do FTP de EDI do cliente (`edi_ftp_pw`) e afins: o arquivo do legado nunca guarda credencial.
const credentialKey = /senha|password|pass$|token|secret|(?:^|_)pw$/i;

export function redactLegacyCredentials(row: LegacyRow): LegacyRow {
    return JSON.parse(JSON.stringify(row, (key, value) => credentialKey.test(key) ? '[removido]' : value)) as LegacyRow;
}

export function normalizeEntity(entity: string): string {
    const e = normalizeHeader(entity);
    if (!e) throw new Error('Informe o tipo da listagem (ex.: pessoas, pedidos, viagens, ctes, titulos).');
    return e.slice(0, 60);
}

export function protectsLegacyCredentials(entity: string): boolean {
    return registryEntity.test(normalizeEntity(entity));
}

/** Normaliza as chaves do objeto (cabeçalhos do legado variam de acento/caixa entre telas). */
function normalizeKeys(row: LegacyRow): LegacyRow {
    return Object.fromEntries(Object.entries(row).map(([k, v]) => [normalizeHeader(k) || k, v]));
}

function stableStringify(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function flattenText(value: unknown, out: string[] = []): string[] {
    if (value === null || value === undefined) return out;
    if (typeof value === 'object') {
        for (const v of Array.isArray(value) ? value : Object.values(value as object)) flattenText(v, out);
        return out;
    }
    const s = String(value).trim();
    if (s) {
        out.push(s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase());
        const d = s.replace(/\D/g, '');
        if (d.length >= 3 && d !== s) out.push(d);
    }
    return out;
}

export function detectKeyColumn(rows: LegacyRow[], requested?: string | null): string | null {
    if (requested) {
        // Chave composta: "divisao+rota".
        const parts = requested.split('+').map((p) => normalizeHeader(p)).filter(Boolean);
        for (const k of parts) {
            if (!rows.some((r) => r[k] !== undefined)) throw new Error(`A coluna-chave "${k}" não existe no arquivo.`);
        }
        return parts.join('+');
    }
    const first = rows[0] ?? {};
    for (const c of KEY_CANDIDATES) {
        if (first[c] === undefined) continue;
        const values = rows.map((r) => String(r[c] ?? '').trim());
        // Só serve de chave se preenchida e sem repetição no arquivo.
        if (values.every(Boolean) && new Set(values).size === values.length) return c;
    }
    return null;
}

export async function archiveLegacyRows(
    entityRaw: string,
    rawRows: LegacyRow[],
    options: { keyColumn?: string | null; sourceFile?: string | null; metaKey?: string | null; legacyKey?: string; keyPrefix?: string; replaceId?: { value: string; whole: boolean } } = {},
): Promise<ArchiveResult> {
    const entity = normalizeEntity(entityRaw);
    const fixedKey = options.legacyKey;
    if (fixedKey !== undefined && (!fixedKey || rawRows.length !== 1)) throw new Error('Arquivar o objeto inteiro exige uma linha e a chave do arquivo.');
    // Linha de totais/metadados que o legado mistura aos registros (ex.: { totregs }): não é histórico.
    const meta = options.metaKey ? normalizeHeader(options.metaKey) : null;
    const safeRows = protectsLegacyCredentials(entity) ? rawRows.map(redactLegacyCredentials) : rawRows;
    const rows = fixedKey === undefined ? safeRows.map(normalizeKeys).filter((r) => !(meta && meta in r)) : safeRows;
    // Detalhe por id: o Lonngren mistura linhas sem a chave (ex.: a "previsão de entrega" na evolução do pedido, sem
    // evolucaoid). Essas linhas ficam com chave pelo conteúdo, ainda dentro do id; a substituição continua correta.
    const requestedMissing = !!options.replaceId && !!options.keyColumn && fixedKey === undefined
        && options.keyColumn.split('+').map(normalizeHeader).some((key) => !rows.some((row) => row[key] !== undefined));
    const keyColumn = fixedKey === undefined && rows.length ? detectKeyColumn(rows, requestedMissing ? null : options.keyColumn) : null;
    const keyOf = (row: LegacyRow) => keyColumn?.split('+').map((k) => String(row[k] ?? '').trim());
    const hasKey = (row: LegacyRow) => !!keyColumn && keyOf(row)!.every(Boolean);
    const result: ArchiveResult = { entity, keyColumn, created: 0, updated: 0, unchanged: 0, removed: 0, total: rows.length };

    // Linhas idênticas repetidas no mesmo arquivo (comum em export paginado) contam uma vez.
    const prepared = new Map<string, { legacyKey: string; data: LegacyRow; rowHash: string; searchText: string }>();
    const collisions: string[] = [];
    for (const data of rows) {
        const canonical = stableStringify(data);
        const rowHash = createHash('sha256').update(canonical).digest('hex');
        const rowKey = keyColumn && (!options.replaceId || hasKey(data))
            ? keyOf(data)!.join('|')
            : `h:${rowHash.slice(0, 40)}`;
        // Detalhe em linhas baixado por id (ex.: rastreamento do pedido 7): a chave da linha só é única dentro
        // do arquivo; o id de origem na frente evita que o pedido 8 sobrescreva o 7.
        const legacyKey = fixedKey ?? (options.keyPrefix ? `${options.keyPrefix}|${rowKey}` : rowKey).slice(0, 200);
        const prev = prepared.get(legacyKey);
        if (prev && prev.rowHash !== rowHash) collisions.push(legacyKey);
        prepared.set(legacyKey, { legacyKey, data, rowHash, searchText: flattenText(data).join(' ').slice(0, 20000) });
    }
    // Mesma chave com conteúdo diferente no mesmo arquivo = a chave não identifica a linha. Guardar só a
    // última perderia histórico em silêncio: recusa e pede chave composta (ex.: codigo+documento).
    if (collisions.length > 0) {
        const sample = [...new Set(collisions)].slice(0, 5).join(', ');
        throw new Error(`A chave "${keyColumn}" não é única em ${entity}: ${new Set(collisions).size} chave(s) com linhas diferentes (ex.: ${sample}). Use uma chave composta, ex.: --key ${keyColumn}+documento.`);
    }
    result.unchanged += rows.length - prepared.size;

    const save = async (db: Prisma.TransactionClient) => {
        const items = [...prepared.values()];
        for (let i = 0; i < items.length; i += CHUNK) {
            const chunk = items.slice(i, i + CHUNK);
            const existing = await db.legacyRecord.findMany({
                where: { entity, legacyKey: { in: chunk.map((c) => c.legacyKey) } },
                select: { id: true, legacyKey: true, rowHash: true },
            });
            const byKey = new Map(existing.map((e) => [e.legacyKey, e]));
            const toCreate = chunk.filter((c) => !byKey.has(c.legacyKey));
            if (toCreate.length) {
                const created = await db.legacyRecord.createMany({
                    data: toCreate.map((c) => ({ entity, legacyKey: c.legacyKey, data: c.data as Prisma.InputJsonValue, rowHash: c.rowHash, searchText: c.searchText, sourceFile: options.sourceFile ?? null })),
                    skipDuplicates: true,
                });
                result.created += created.count;
                result.unchanged += toCreate.length - created.count;
            }
            for (const c of chunk) {
                const prev = byKey.get(c.legacyKey);
                if (!prev) continue;
                if (prev.rowHash === c.rowHash) { result.unchanged++; continue; }
                await db.legacyRecord.update({
                    where: { id: prev.id },
                    data: { data: c.data as Prisma.InputJsonValue, rowHash: c.rowHash, searchText: c.searchText, sourceFile: options.sourceFile ?? undefined, revisions: { increment: 1 } },
                });
                result.updated++;
                }
        }
    };
    const replacement = options.replaceId;
    if (!replacement) {
        await save(prisma);
    } else {
        const key = replacement.value;
        if (!key || key.includes('|') || (replacement.whole ? fixedKey !== key && rows.length > 0 : options.keyPrefix !== key)) {
            throw new Error('ID inv?lido para substituir detalhe do legado.');
        }
        await prisma.$transaction(async (tx) => {
            const lock = `legado:arquivo:${entity}:${key}`;
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${lock}))::text`;
            const obsolete = await tx.legacyRecord.findMany({
                where: { entity, legacyKey: { ...(replacement.whole ? { equals: key } : { startsWith: `${key.replace(/[\\%_]/g, '\\$&')}|` }), notIn: [...prepared.keys()] } },
                select: { id: true },
            });
            await save(tx);
            if (obsolete.length) {
                result.removed = (await tx.legacyRecord.deleteMany({ where: { id: { in: obsolete.map((row) => row.id) } } })).count;
            }
        }, { timeout: 60_000 });
    }
    return result;
}

/**
 * Lê o conteúdo exportado: CSV (; ou ,) ou JSON (array, ou objeto com a coleção em `collection`,
 * caminho com pontos — ex.: "dados.itens"). JSON Lines também.
 */
export function parseLegacyExport(content: string, options: { format?: 'csv' | 'json'; collection?: string | null; whole?: boolean; wholeList?: boolean; strictList?: boolean } = {}): LegacyRow[] {
    const text = content.replace(/^﻿/, '').trim();
    if (options.whole) {
        const parsed = parseLegacyJson(text);
        if (options.wholeList && Array.isArray(parsed)) return [{ items: parsed }];
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('O detalhe deve ser um objeto JSON.');
        return [parsed as LegacyRow];
    }
    const looksJson = text.startsWith('[') || text.startsWith('{');
    if (options.format === 'csv' || (!options.format && !looksJson)) return parseCsv(text);
    let parsed: unknown;
    try {
        parsed = parseLegacyJson(text);
    } catch {
        parsed = text.split(/\r?\n/).filter(Boolean).map((l) => parseLegacyJson(l));
    }
    let node: unknown = parsed;
    if (options.collection) {
        for (const part of options.collection.split('.')) node = (node as Record<string, unknown> | undefined)?.[part];
    } else if (!Array.isArray(node) && node && typeof node === 'object') {
        // Sem caminho: usa a maior coleção de objetos do primeiro nível.
        const arrays = Object.values(node as Record<string, unknown>).filter((v): v is unknown[] => Array.isArray(v) && v.every((x) => x && typeof x === 'object'));
        node = arrays.sort((a, b) => b.length - a.length)[0] ?? [node];
    }
    if (!Array.isArray(node)) throw new Error('Não encontrei a lista de registros no JSON (informe a coleção).');
    const rows = node.filter((x): x is LegacyRow => Boolean(x) && typeof x === 'object' && !Array.isArray(x));
    if (options.strictList && rows.length !== node.length) throw new Error('O detalhe contém linhas que não são objetos.');
    return rows;
}

export async function legacyArchiveSummary() {
    const rows = await prisma.legacyRecord.groupBy({ by: ['entity'], _count: { _all: true }, _max: { updatedAt: true } });
    return rows.map((r) => ({ entity: r.entity, count: r._count._all, lastImportAt: r._max.updatedAt })).sort((a, b) => a.entity.localeCompare(b.entity));
}

export function legacySearchWhere(params: { entity?: string; q?: string }): Prisma.LegacyRecordWhereInput {
    const terms = (params.q ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
    return {
        ...(params.entity ? { entity: normalizeEntity(params.entity) } : {}),
        ...(terms.length ? { AND: terms.map((t) => ({ searchText: { contains: /^[\d./-]+$/.test(t) ? t.replace(/\D/g, '') || t : t } })) } : {}),
    };
}

export async function searchLegacyArchive(params: { entity?: string; q?: string; page?: number; pageSize?: number }) {
    const page = Math.max(1, params.page ?? 1);
    const pageSize = Math.min(200, Math.max(1, params.pageSize ?? 50));
    const where = legacySearchWhere(params);
    const [total, rows] = await Promise.all([
        prisma.legacyRecord.count({ where }),
        prisma.legacyRecord.findMany({ where, orderBy: [{ entity: 'asc' }, { legacyKey: 'asc' }], skip: (page - 1) * pageSize, take: pageSize, select: { id: true, entity: true, legacyKey: true, data: true, revisions: true, sourceFile: true, updatedAt: true } }),
    ]);
    return { total, page, pageSize, rows };
}
