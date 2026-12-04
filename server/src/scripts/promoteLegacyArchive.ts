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
import { writeFile } from 'node:fs/promises';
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
    const hubMapArg = arg('--hub-map');
    const hubMap = hubMapArg ? parseHubMap(hubMapArg) : undefined;
    console.log(dryRun ? 'SIMULAÇÃO: nada será gravado.' : 'Promovendo o histórico do legado no TSM.');
    const { outcomes, skipped } = await promoteLegacyArchive({ dryRun, only, from, hubMap, log: (m) => console.log(m) });
    console.log(`\n${dryRun ? 'Resultado da simulação' : 'Resultado'}:`);
    console.log(formatSummary(summarize(outcomes)));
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
