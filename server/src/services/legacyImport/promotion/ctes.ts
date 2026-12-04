import { isDeepStrictEqual } from 'node:util';
import type { Prisma } from '@prisma/client';
import prisma from '../../../lib/prisma.js';
import { updateHistoryRows } from './bulkHistory.js';
import { HISTORY_BATCH_SIZE, legacyDate, legacyNumber, loadPromotedOrders } from './historySource.js';
import { orderCode } from './orderSource.js';
import { forEachLegacyBatch, movementFrom, text } from './source.js';
import type { PromotionHandler, PromotionOutcome } from './types.js';

const externalSelect = {
    legacyRef: true, number: true, series: true, accessKey: true, protocol: true, issuedAt: true,
    authorizedAt: true, environment: true, status: true, xmlSha256: true, events: true, totalValue: true,
} as const;
type ExternalCte = Prisma.ExternalFiscalDocumentGetPayload<{ select: typeof externalSelect }>;

function cancellationEvent(events: unknown): { at?: unknown; protocol?: unknown } | undefined {
    if (!Array.isArray(events)) return undefined;
    return events.find((event) => String(event?.tpEvento) === '110111');
}

function cteValues(data: Record<string, unknown>, orderId: string, emissorId: string, minuta: boolean, doc: ExternalCte | undefined, createdAt: Date) {
    const cancelled = !minuta && (doc?.status === 'CANCELLED' || /^(C|S|SIM|Y|YES|1|TRUE|CANCELAD[OA])$/i.test(text(data, 'statuscan')));
    const authorized = doc?.status === 'AUTHORIZED' && Boolean(doc.xmlSha256 && /^\d{44}$/.test(doc.accessKey) && doc.protocol && doc.authorizedAt);
    const cancellation = cancellationEvent(doc?.events);
    const breakdown = {
        freightBase: legacyNumber(data.frete_valor) ?? 0,
        adValorem: legacyNumber(data.advalorem) ?? 0,
        gris: legacyNumber(data.gris) ?? 0,
        toll: legacyNumber(data.pedagio) ?? 0,
        dispatch: legacyNumber(data.despacho) ?? 0,
        others: legacyNumber(data.outros) ?? 0,
        icms: legacyNumber(data.icms) ?? 0,
    };
    return {
        orderId, emissorId, fiscalEmitterId: null, createdAt,
        documentType: minuta ? 'MINUTA' : 'CTE',
        calculationMethod: 'INFORMADO',
        status: minuta ? 'MINUTA_EMITTED' : cancelled ? 'CTE_CANCELLED' : authorized ? 'CTE_AUTHORIZED' : 'CALCULATED',
        cfop: text(data, 'cfop') || null,
        tipoFrete: text(data, 'tipo_frete') || null,
        volumes: legacyNumber(data.volumes) ?? 0,
        weight: legacyNumber(data.peso_faturado) ?? 0,
        effectiveWeight: legacyNumber(data.peso_faturado),
        nfValue: legacyNumber(data.valor_nfs) ?? 0,
        freightTotal: legacyNumber(data.total) ?? doc?.totalValue?.toNumber() ?? 0,
        breakdown,
        icmsValue: legacyNumber(data.icms),
        minutaNumber: minuta ? text(data, 'numero') || null : null,
        cteNumber: minuta ? null : doc ? String(doc.number) : text(data, 'numero') || null,
        cteSeries: doc?.series ?? null,
        cteAccessKey: doc?.accessKey ?? null,
        cteProtocol: doc?.protocol ?? null,
        cteEnvironment: doc?.environment ?? null,
        cteAuthorizedAt: doc?.authorizedAt ?? null,
        cteCancelledAt: cancelled ? legacyDate(cancellation?.at) : null,
        cteCancelProtocol: cancelled && cancellation?.protocol != null ? String(cancellation.protocol) : null,
        cteStatusReason: !minuta && !cancelled && !authorized ? 'CT-e do legado sem XML de autorização completo.' : null,
    } satisfies Omit<Prisma.OrderFreightCalculationCreateManyInput, 'id' | 'legacyRef'>;
}

export const promoteCtes: PromotionHandler = async (ctx) => {
    const outcomes: PromotionOutcome[] = [];
    const hubCodes = [...new Set(Object.values(ctx.hubMap))];
    const [orders, hubs] = await Promise.all([
        loadPromotedOrders(ctx),
        prisma.hub.findMany({ where: { code: { in: hubCodes } }, select: { id: true, code: true } }),
    ]);
    const hubIds = new Map(hubs.map((hub) => [hub.code, hub.id]));

    await forEachLegacyBatch('ctes', HISTORY_BATCH_SIZE, async (rows) => {
        const keys = rows.map(({ legacyKey }) => legacyKey);
        const [stored, documents] = await Promise.all([
            prisma.orderFreightCalculation.findMany({ where: { legacyRef: { in: keys.map((key) => `legado:cte:${key}`) } } }),
            prisma.externalFiscalDocument.findMany({
                where: { model: 'CTE', legacyRef: { in: keys.map((key) => `cte:${key}`) } },
                select: externalSelect,
                orderBy: [{ issuedAt: 'desc' }, { accessKey: 'asc' }],
                distinct: ['legacyRef'],
            }),
        ]);
        const storedByRef = new Map(stored.map((calc) => [calc.legacyRef, calc]));
        const docByRef = new Map(documents.map((doc) => [doc.legacyRef, doc]));
        const inserts: Prisma.OrderFreightCalculationCreateManyInput[] = [];
        const updates: Array<ReturnType<typeof cteValues> & { id: string }> = [];

        for (const { legacyKey, data } of rows) {
            const key = `legado:cte:${legacyKey}`;
            const report = (result: PromotionOutcome['result'], detail?: string) => outcomes.push({ entity: 'ctes', group: text(data, 'empresa').toUpperCase() === 'MIN' ? 'minutas' : 'ctes', legacyKey, key, result, detail });
            const company = text(data, 'empresa').toUpperCase();
            const minuta = company === 'MIN';
            const doc = minuta ? undefined : docByRef.get(`cte:${legacyKey}`);
            const existing = storedByRef.get(key);
            const date = doc?.issuedAt ?? legacyDate(data.dt_emissao) ?? existing?.createdAt;
            if (ctx.incremental && (!date || date < movementFrom(ctx, 'ctes') || date >= ctx.until)) continue;
            const code = text(data, 'pedido');
            const order = orders.get(orderCode(code) ?? '');
            if (!order) { report('rejected', `pedido ausente ou fora do recorte | ${code}`); continue; }

            const hubCode = Object.hasOwn(ctx.hubMap, company) ? ctx.hubMap[company] : undefined;
            const hubId = hubCode ? hubIds.get(hubCode) : undefined;
            if (!hubId) {
                report('rejected', hubCode ? `Hub do mapa não cadastrado | ${company}=${hubCode}` : `empresa sem Hub no mapa | ${company}`);
                continue;
            }

            const values = cteValues(data, order.orderId, hubId, minuta, doc, date ?? ctx.now);
            const detail = values.cteStatusReason ?? undefined;
            if (!existing) {
                inserts.push({ ...values, legacyRef: key });
                report('created', detail);
            } else if (Object.entries(values).some(([column, value]) => !isDeepStrictEqual(existing[column as keyof typeof existing], value))) {
                updates.push({ id: existing.id, ...values });
                report('updated', detail);
            } else {
                report('unchanged', detail);
            }
        }

        if (!ctx.dryRun && (inserts.length || updates.length)) {
            await prisma.$transaction(async (tx) => {
                if (inserts.length) await tx.orderFreightCalculation.createMany({ data: inserts, skipDuplicates: true });
                if (updates.length) await updateHistoryRows(tx, 'OrderFreightCalculation', Object.keys(updates[0]).filter((column) => column !== 'id'), updates);
            });
        }
        ctx.log(`ctes: ${outcomes.length}`);
    });
    return outcomes;
};
