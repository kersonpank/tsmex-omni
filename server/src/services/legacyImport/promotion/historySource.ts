import prisma from '../../../lib/prisma.js';
import { chunk } from './source.js';
import type { PromotedOrder, PromotionContext } from './types.js';

/** Horários sem fuso são os horários locais da operação do Lonngren (UTC−3 no período). */
export function legacyDate(value: unknown, time?: unknown): Date | null {
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
    if (typeof value !== 'string') return null;
    const raw = value.trim();
    const br = /^(\d{1,2})([/-])(\d{1,2})\2(\d{4})(?:\s+(.+))?$/.exec(raw);
    const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](.+))?$/.exec(raw);
    if (!br && !iso) return null;
    const [year, month, day, embedded] = br ? [br[4], br[3], br[1], br[5]] : iso!.slice(1);
    const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    const calendarDate = new Date(`${date}T00:00:00Z`);
    if (!Number.isFinite(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== date) return null;

    const clockText = embedded || (typeof time === 'string' ? time.trim() : '') || '00:00';
    const clock = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(clockText);
    if (!clock || Number(clock[1]) > 23 || Number(clock[2]) > 59 || Number(clock[3] ?? 0) > 59) return null;
    const [, hours, minutes, seconds = '00', fraction = '0', zone = '-03:00'] = clock;
    const parsed = new Date(`${date}T${hours.padStart(2, '0')}:${minutes}:${seconds}.${fraction.slice(0, 3).padEnd(3, '0')}${zone}`);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
}

export function legacyNumber(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string') return null;
    let normalized = value.trim().replace(/^R\$\s*/i, '');
    if (/^[+-]?(?:\d{1,3}(?:\.\d{3})+|\d+),\d+$/.test(normalized)) {
        normalized = normalized.replaceAll('.', '').replace(',', '.');
    }
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(normalized)) return null;
    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : null;
}

export const LEGACY_ORDER_PREFIX = 'legado:pedido:';
export const HISTORY_BATCH_SIZE = 500;

/** Dependências persistidas (inclusive quando a etapa roda sozinha) e previstas nesta simulação. */
export async function loadPromotedOrders(ctx: PromotionContext, codes?: string[]): Promise<Map<string, PromotedOrder>> {
    const orders = new Map<string, PromotedOrder>();
    const wanted = codes ? new Set(codes) : null;
    const groups = codes ? chunk([...new Set(codes)], HISTORY_BATCH_SIZE) : [undefined];
    for (const group of groups) {
        const rows = await prisma.demand.findMany({
            where: {
                sourceType: 'LEGACY',
                externalReference: group ? { in: group.map((code) => `${LEGACY_ORDER_PREFIX}${code}`) } : { startsWith: LEGACY_ORDER_PREFIX },
                ...(ctx.incremental ? {} : { createdAt: { gte: ctx.from, lt: ctx.until } }),
                order: { isNot: null },
            },
            select: { id: true, externalReference: true, order: { select: { id: true } }, client: { select: { accountId: true } } },
        });
        for (const row of rows) {
            if (!row.order || !row.externalReference) continue;
            orders.set(row.externalReference.slice(LEGACY_ORDER_PREFIX.length), { orderId: row.order.id, demandId: row.id, accountId: row.client?.accountId ?? null });
        }
    }
    for (const [code, order] of ctx.plannedOrders) {
        if (!wanted || wanted.has(code)) orders.set(code, order);
    }
    return orders;
}
