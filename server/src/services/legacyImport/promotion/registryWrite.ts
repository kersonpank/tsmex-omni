import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@prisma/client';
import prisma from '../../../lib/prisma.js';
import { paddedDocumentDigits, resolveLegacyDocument, type ResolvedDocument } from './documents.js';
import { forEachLegacyBatch } from './source.js';
import type { LegacySourceRow, PromotionContext, PromotionOutcome } from './types.js';

export class RegistryRejection extends Error {}

export function registryDocument(raw: unknown, type?: unknown): ResolvedDocument {
    const doc = resolveLegacyDocument(raw, type);
    if (!doc) throw new RegistryRejection('CPF/CNPJ ausente ou com dígito verificador inválido');
    return doc;
}

export const documentKey = paddedDocumentDigits;

type Row = { id: string };

export class RegistryWrite {
    changed = false;

    constructor(readonly tx: Prisma.TransactionClient, readonly dryRun: boolean) {}

    async save<D extends object>(
        current: Row | null | undefined,
        data: D,
        create: (data: D) => Promise<Row>,
        update: (id: string, patch: Partial<D>) => Promise<Row>,
        overwrite: ReadonlyArray<keyof D> = [],
    ): Promise<string> {
        if (!current) {
            this.changed = true;
            return this.dryRun ? randomUUID() : (await create(data)).id;
        }
        const previous = current as Row & Partial<D>;
        const patch: Partial<D> = {};
        for (const key of Object.keys(data) as Array<keyof D>) {
            const next = data[key];
            const old = previous[key];
            if (next == null || next === '') continue;
            if ((old == null || old === '' || overwrite.includes(key)) && !isDeepStrictEqual(old, next)) patch[key] = next;
        }
        if (Object.keys(patch).length > 0) {
            this.changed = true;
            if (!this.dryRun) await update(current.id, patch);
        }
        return current.id;
    }
}

interface RowResult {
    key: string;
    exists: boolean;
    detail?: string;
}

export async function promoteRegistryRow(
    ctx: PromotionContext,
    entity: string,
    legacyKey: string,
    key: string,
    work: (write: RegistryWrite) => Promise<RowResult>,
): Promise<PromotionOutcome> {
    const run = async (tx: Prisma.TransactionClient): Promise<PromotionOutcome> => {
        const write = new RegistryWrite(tx, ctx.dryRun);
        const result = await work(write);
        return { entity, legacyKey, key: result.key, detail: result.detail, result: write.changed ? result.exists ? 'updated' : 'created' : 'unchanged' };
    };
    for (let attempt = 0; ; attempt++) {
        try {
            return await (ctx.dryRun ? run(prisma) : prisma.$transaction(run, { isolationLevel: 'Serializable' }));
        } catch (error) {
            const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined;
            if (attempt < 2 && (code === 'P2034' || code === 'P2002')) continue;
            // Mensagens do Prisma podem conter a linha completa. Relate somente o erro conhecido.
            const detail = error instanceof RegistryRejection ? error.message : code ? `Falha de persistência (${code})` : 'Falha ao promover a linha';
            return { entity, legacyKey, key, result: 'rejected', detail };
        }
    }
}

export async function promoteRegistryRows(
    ctx: PromotionContext,
    source: string,
    entity: string,
    handle: (row: LegacySourceRow) => Promise<PromotionOutcome>,
) {
    const outcomes: PromotionOutcome[] = [];
    await forEachLegacyBatch(source, 500, async (rows) => {
        for (const row of rows) outcomes.push(await handle(row));
        ctx.log(`${entity}: ${outcomes.length} linhas`);
    }, ctx.incremental?.changedSince);
    return outcomes;
}
