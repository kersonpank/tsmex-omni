import type { LegacySyncTier, Prisma } from '@prisma/client';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import prisma from '../lib/prisma.js';

const count = z.number().int().nonnegative();
const archiveSchema = z.record(z.object({ created: count, updated: count, unchanged: count, removed: count }));
const promotionSchema = z.record(z.object({ created: count, updated: count, unchanged: count, rejected: count }));
const resultSchema = z.object({ archive: archiveSchema, promotion: promotionSchema });
const errors = new Set([
    'Falha ao iniciar a rodada.',
    'Falha na autenticação do Lonngren.',
    'Falha ao baixar arquivos do Lonngren.',
    'Falha ao arquivar ou promover os arquivos da rodada.',
    'Falha ao relançar a extração completa.',
    'Extração completa interrompida. Retomada solicitada.',
    'Extrator ocupado com outra execução.',
]);

async function alertFailure(tx: Prisma.TransactionClient, tier: LegacySyncTier, error: string) {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(703919517)::text`;
    const context = { source: 'legacy-sync', tier, error };
    if (await tx.systemAlert.findFirst({
        where: { category: 'GENERIC', status: 'OPEN', context: { equals: context } }, select: { id: true },
    })) return;
    await tx.systemAlert.create({ data: {
        category: 'GENERIC', severity: 'WARNING', title: 'Falha na sincronização com o Lonngren',
        message: error, context,
    } });
}

async function main() {
    const [action, rawId, ...args] = process.argv.slice(2);
    const id = z.string().uuid().parse(rawId);
    if (action === 'start') {
        const tier = z.enum(['hourly', 'daily']).parse(args[0]) === 'hourly' ? 'HOURLY' : 'DAILY';
        const trigger = z.enum(['manual', 'schedule']).parse(args[1]);
        const legacySyncScheduled = args[2] === 'true';
        await prisma.$transaction([
            prisma.legacySyncRun.create({ data: { id, tier, trigger } }),
            prisma.operationSettings.upsert({
                where: { id: 'global' }, create: { legacySyncScheduled }, update: { legacySyncScheduled },
            }),
        ]);
        return;
    }
    if (action === 'recover') {
        await prisma.$transaction(async (tx) => {
            const error = 'Rodada interrompida antes de registrar o resultado.';
            const rows = await tx.legacySyncRun.updateManyAndReturn({
                where: { id: { not: id }, status: 'RUNNING', startedAt: { lt: new Date(Date.now() - 60 * 60_000) } },
                data: { status: 'FAILED', finishedAt: new Date(), error },
                select: { tier: true },
            });
            for (const tier of new Set(rows.map((row) => row.tier))) await alertFailure(tx, tier, error);
        });
        return;
    }
    if (action !== 'finish') throw new Error('Ação inválida.');
    const status = z.enum(['SUCCEEDED', 'FAILED', 'SKIPPED']).parse(args[0]);
    const requests = z.coerce.number().int().nonnegative().parse(args[1]);
    const filesChanged = z.coerce.number().int().nonnegative().parse(args[2]);
    const raw = await readFile(args[3], 'utf8').catch(() => null);
    const results = raw ? resultSchema.parse(JSON.parse(raw)) : { archive: {}, promotion: {} };
    const error = status === 'SUCCEEDED' ? null : (errors.has(args[4]) ? args[4] : 'Rodada interrompida.').slice(0, 240);
    await prisma.$transaction(async (tx) => {
        const row = await tx.legacySyncRun.update({ where: { id }, data: { status, requests, filesChanged, ...results, error, finishedAt: new Date() } });
        if (status === 'FAILED' && error) await alertFailure(tx, row.tier, error);
    });
}

main().catch(() => { console.error('Falha ao registrar a sincronização do legado.'); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
