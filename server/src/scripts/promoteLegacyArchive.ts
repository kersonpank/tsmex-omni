/**
 * Promove o arquivo do legado (LegacyRecord) para cadastros, pedidos, documentos de frete,
 * viagens e faturas do TSM.
 *
 *   node dist/scripts/promoteLegacyArchive.js [--dry-run] [--only clientes,tarifas] [--report arquivo.csv]
 *
 *   [--from 2023-01-01] [--hub-map GRU=SP-GRU,MIN=SP-GRU,...]
 * A promoção é idempotente. `--dry-run` produz o relatório completo sem gravar.
 * O CSV do relatório contém CPF/CNPJ (dado pessoal): mantenha fora do git.
 */
import { readFile, writeFile } from 'node:fs/promises';
import prisma from '../lib/prisma.js';
import { formatSummary, summarize, toCsv } from '../services/legacyImport/promotion/report.js';
import { promoteLegacyArchive } from '../services/legacyImport/promotion/run.js';
import { parseHubMap } from '../services/legacyImport/promotion/types.js';

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(name);
    if (i < 0) return undefined;
    const value = process.argv[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`Informe um valor para ${name}.`);
    return value;
}

async function main() {
    const dryRun = process.argv.includes('--dry-run');
    const only = arg('--only')?.split(',').map((s) => s.trim()).filter(Boolean);
    const report = arg('--report');
    const from = arg('--from');
    const refreshDays = arg('--trip-refresh-days');
    const hubMapArg = arg('--hub-map');
    const hubMap = hubMapArg ? parseHubMap(hubMapArg) : undefined;
    console.log(dryRun ? 'SIMULAÇÃO: nada será gravado.' : 'Promovendo o histórico do legado no TSM.');
    const scopeFile = arg('--incremental');
    const scope = scopeFile ? JSON.parse(await readFile(scopeFile, 'utf8')) as { changedSince: string; windows: Record<string, string> } : undefined;
    const incremental = scope ? { ...scope, changedSince: new Date(scope.changedSince) } : undefined;
    if (incremental && (!Number.isFinite(+incremental.changedSince) || Object.values(incremental.windows).some((day) => !/^\d{4}-\d{2}-01$/.test(day) || !Number.isFinite(+new Date(day))))) {
        throw new Error('Janela incremental inválida.');
    }
    const { outcomes, skipped } = await promoteLegacyArchive({
        dryRun, only, from, hubMap, incremental, tripRefreshDays: refreshDays === undefined ? undefined : Number(refreshDays), log: (m) => console.log(m),
    });
    console.log(`\n${dryRun ? 'Resultado da simulação' : 'Resultado'}:`);
    const summary = summarize(outcomes);
    console.log(formatSummary(summary));
    const summaryFile = arg('--counts-file');
    if (summaryFile) await writeFile(summaryFile, JSON.stringify(Object.fromEntries(summarize(outcomes.map((row) => ({ ...row, entity: row.group ?? row.entity }))).map(({ entity, counts }) => [entity, counts]))), 'utf8');
    for (const s of skipped) console.log(`${s.entity}: não promovido — ${s.reason}`);
    if (report) {
        await writeFile(report, toCsv(outcomes), 'utf8');
        console.log(`Relatório linha a linha: ${report} (contém CPF/CNPJ: não versionar)`);
    }
}

main()
    .catch((err) => {
        console.error(err instanceof Error ? err.message : err);
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
