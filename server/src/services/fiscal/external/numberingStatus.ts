import type { Prisma } from '@prisma/client';
import { AppError } from '../../../middleware/errorHandler.js';

export interface EmitterNumbering {
    id: string;
    displayName: string | null;
    environment: 'PRODUCAO' | 'HOMOLOGACAO';
    cteSeries: number;
    lastCteNumber: number;
    mdfeSeries: number;
    lastMdfeNumber: number;
    person: { document: string; legalName: string | null };
}

export interface ExternalSeriesSummary {
    emitterCnpj: string;
    model: 'CTE' | 'MDFE';
    series: number;
    environment: 'PRODUCAO' | 'HOMOLOGACAO';
    lastNumber: number;
    lastIssuedAt: Date | null;
    count: number;
}

export type NumberingWarning =
    | 'LEGACY_AHEAD'
    | 'OTHER_SERIES_THAN_LEGACY'
    | 'LEGACY_ACTIVE_RECENTLY';

export interface NumberingRow {
    model: 'CTE' | 'MDFE';
    series: number;
    tsmLastNumber: number;
    legacyLastNumber: number | null;
    legacyLastIssuedAt: Date | null;
    legacyCount: number;
    /** Último número a gravar no TSM para seguir a sequência sem colidir: o maior entre TSM e legado. */
    continueFrom: number;
    warnings: NumberingWarning[];
}

const RECENT_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Para cada emitente ativo, compara a série/número que o TSM vai usar com o que o legado já usou no
 * mesmo CNPJ e ambiente. A regra do corte é: o TSM CONTINUA a série do legado (mesma série, próximo
 * número); o legado só volta a emitir em contingência, a partir do último número do TSM.
 * - LEGACY_AHEAD: o legado está à frente do TSM nessa série — grave o último número antes de emitir.
 * - OTHER_SERIES_THAN_LEGACY: o TSM está numa série que o legado nunca usou, mas o legado usou outra
 *   para o mesmo modelo (o combinado é continuar a série dele).
 * - LEGACY_ACTIVE_RECENTLY: o legado emitiu nessa série nos últimos 30 dias (antes do corte é normal;
 *   depois dele, é contingência — importe os XMLs).
 */
export function buildNumberingStatus(emitters: EmitterNumbering[], external: ExternalSeriesSummary[], now = new Date()) {
    return emitters.map((e) => {
        const cnpj = e.person.document.replace(/\D/g, '');
        const mine = external.filter((x) => x.emitterCnpj === cnpj && x.environment === e.environment);
        const row = (model: 'CTE' | 'MDFE', series: number, tsmLast: number): NumberingRow => {
            const legacy = mine.find((x) => x.model === model && x.series === series) ?? null;
            const warnings: NumberingWarning[] = [];
            if (!legacy && mine.some((x) => x.model === model)) warnings.push('OTHER_SERIES_THAN_LEGACY');
            if (legacy) {
                if (legacy.lastNumber > tsmLast) warnings.push('LEGACY_AHEAD');
                if (legacy.lastIssuedAt && now.getTime() - new Date(legacy.lastIssuedAt).getTime() < RECENT_MS) warnings.push('LEGACY_ACTIVE_RECENTLY');
            }
            return {
                model,
                series,
                tsmLastNumber: tsmLast,
                legacyLastNumber: legacy?.lastNumber ?? null,
                legacyLastIssuedAt: legacy?.lastIssuedAt ?? null,
                legacyCount: legacy?.count ?? 0,
                continueFrom: Math.max(tsmLast, legacy?.lastNumber ?? 0),
                warnings,
            };
        };
        return {
            emitterId: e.id,
            name: e.displayName ?? e.person.legalName ?? cnpj,
            cnpj,
            environment: e.environment,
            cte: row('CTE', e.cteSeries, e.lastCteNumber),
            mdfe: row('MDFE', e.mdfeSeries, e.lastMdfeNumber),
            /** Todas as séries que o legado usou neste CNPJ/ambiente, para conferir a virada. */
            legacySeries: mine.map((x) => ({ model: x.model, series: x.series, lastNumber: x.lastNumber, lastIssuedAt: x.lastIssuedAt, count: x.count })),
        };
    });
}

export interface LegacySeriesScope {
    cnpj: string;
    model: 'CTE' | 'MDFE' | 'DCE';
    series: number;
    environment: 'PRODUCAO' | 'HOMOLOGACAO';
}

export async function assertSeriesFreeFromLegacy(db: Prisma.TransactionClient, scope: LegacySeriesScope, nextNumber: number, now = new Date()) {
    const emitterCnpj = scope.cnpj.replace(/\D/g, '');
    const cutover = scope.model === 'DCE' ? await hasLegacyCutover(db, now) : await assertCteMdfeCutover(db, emitterCnpj, now);
    if (!cutover && scope.model !== 'DCE') return;
    const legacy = await db.externalFiscalDocument.findFirst({
        where: { emitterCnpj, model: scope.model, series: scope.series, environment: scope.environment },
        orderBy: { number: 'desc' },
        select: { number: true },
    });
    if (!legacy) return;
    const label = { CTE: 'CT-e', MDFE: 'MDF-e', DCE: 'DC-e' }[scope.model];
    if (!cutover) {
        throw new AppError(`O Lonngren ainda emite ${label} na série ${scope.series} deste CNPJ. Até a virada, use outra série no emitente (Cadastro → Emitentes).`, 422);
    }
    if (legacy.number >= nextNumber) {
        throw new AppError(`O Lonngren está à frente na série ${scope.series} de ${label}: grave o último número (${legacy.number}) antes de emitir.`, 422);
    }
}

export async function hasLegacyCutover(db: Prisma.TransactionClient, now = new Date()) {
    const settings = await db.operationSettings.findUnique({ where: { id: 'global' }, select: { legacyCutoverAt: true } });
    return !!settings?.legacyCutoverAt && settings.legacyCutoverAt <= now;
}

/**
 * Minuta não é fiscal, mas na coexistência o Lonngren continua numerando as minutas do mesmo CNPJ: até a virada, o TSM
 * não emite minuta para CNPJ que já tem documento do Lonngren no arquivo fiscal. Hubs com CNPJ próprio seguem emitindo.
 */
export async function assertMinutaCutover(db: Prisma.TransactionClient, cnpj: string | null | undefined, now = new Date()) {
    if (await hasLegacyCutover(db, now)) return;
    const digits = String(cnpj ?? '').replace(/\D/g, '');
    if (!digits) return;
    const external = await db.externalFiscalDocument.findFirst({ where: { emitterCnpj: digits }, select: { id: true } });
    if (external) {
        throw new AppError('Até a virada do Lonngren, as minutas deste CNPJ são emitidas só no Lonngren. Registre a virada em Sistema → Legado.', 422);
    }
}

export async function assertCteMdfeCutover(db: Prisma.TransactionClient, cnpj: string | null | undefined, now = new Date()) {
    const cutover = await hasLegacyCutover(db, now);
    const digits = String(cnpj ?? '').replace(/\D/g, '');
    if (!cutover && digits) {
        const external = await db.externalFiscalDocument.findFirst({ where: { emitterCnpj: digits }, select: { id: true } });
        if (external) {
            throw new AppError('Até a virada do Lonngren, CT-e/MDF-e deste CNPJ são emitidos só no Lonngren. Registre a virada em Sistema → Legado.', 422);
        }
    }
    return cutover;
}
