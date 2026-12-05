import prisma from '../../../lib/prisma.js';
import { field, keyOf, objects, emailOf, yesNo } from './registryAdapters.js';
import { promoteRegistryRow, RegistryRejection } from './registryWrite.js';
import { loadLegacyRows } from './source.js';
import type { PromotionContext, PromotionHandler, PromotionOutcome } from './types.js';

export const CATALOG_ENTITIES = ['cat_situacoes', 'cat_pagamentos', 'cat_atividades', 'cat_ocorrencias', 'cat_relacoes', 'cat_tipos_veiculo'] as const;
type CatalogEntity = typeof CATALOG_ENTITIES[number];

const cached = new WeakMap<PromotionContext, ReturnType<typeof readCatalogs>>();
type Occurrence = { id: string; description: string; appliesToDelivery: boolean; appliesToTransit: boolean; meansDelivered: boolean };
const plannedOccurrences = new WeakMap<PromotionContext, Map<string, Occurrence>>();

async function readCatalogs() {
    const entries = await Promise.all(CATALOG_ENTITIES.map(async (entity) => {
        const rows = await loadLegacyRows(entity);
        return [entity, rows.flatMap(({ data }) => {
            if (entity === 'cat_relacoes') return objects(data.autores);
            if (Array.isArray(data.items)) return objects(data.items);
            // Algumas listagens vêm em um objeto com uma coleção em vez de array na raiz.
            const collections = Object.values(data).filter(Array.isArray).map(objects);
            return collections.length === 1 ? collections[0] : [data];
        })] as const;
    }));
    const catalogs = new Map(entries);
    const labels = (entity: CatalogEntity, codeKeys: string[], descriptionKeys: string[]) => {
        const result = new Map<string, string>();
        for (const row of catalogs.get(entity) ?? []) {
            const raw = codeKeys.map((key) => row[key]).find((item) => item != null && String(item).trim() !== '');
            const code = raw === '0' || raw === 0 ? '0' : keyOf(raw);
            const label = field(row, ...descriptionKeys);
            if (code && label) result.set(code, label);
        }
        return result;
    };
    return {
        catalogs,
        payment: labels('cat_pagamentos', ['codpag'], ['pagamento']),
        activity: labels('cat_atividades', ['codigo', 'codati', 'atividadeid', 'id'], ['descricao', 'atividade', 'nome']),
        status: labels('cat_situacoes', ['codigo'], ['descricao', 'descricao2']),
        vehicleTypes: new Map((catalogs.get('cat_tipos_veiculo') ?? []).map((row) => [keyOf(row.codigo), row])),
    };
}

export function registryCatalogs(ctx: PromotionContext) {
    let catalog = cached.get(ctx);
    if (!catalog) {
        catalog = readCatalogs();
        cached.set(ctx, catalog);
    }
    return catalog;
}

const senderKinds = { COB: 'COBRANCA', COT: 'COTACAO', CTE: 'DOCUMENTO_FISCAL' } as const;

export const promoteRegistryCatalogs: PromotionHandler = async (ctx) => {
    const { catalogs } = await registryCatalogs(ctx);
    const outcomes: PromotionOutcome[] = [];
    const planned = new Map<string, Occurrence>();
    if (ctx.dryRun) plannedOccurrences.set(ctx, planned);
    const changed = ctx.incremental ? await prisma.legacyRecord.findMany({
        where: { entity: { in: [...CATALOG_ENTITIES] }, updatedAt: { gte: ctx.incremental.changedSince } }, select: { entity: true },
    }) : null;
    const changedEntities = changed && new Set(changed.map((row) => row.entity));
    for (const entity of CATALOG_ENTITIES) {
        if (changedEntities && !changedEntities.has(entity)) continue;
        const rows = catalogs.get(entity) ?? [];
        for (const [index, row] of rows.entries()) {
            if ('totregs' in row) continue;
            const key = field(row, 'codigo', 'codpag', 'codati', 'tipo', 'id') ?? (row.codigo === '0' ? '0' : String(index + 1));
            outcomes.push(await promoteRegistryRow(ctx, 'catalogos', `${entity}:${key}`, key, async (write) => {
                if (entity === 'cat_ocorrencias') {
                    const code = field(row, 'codigo');
                    const description = field(row, 'descricao');
                    if (!code || !description) throw new RegistryRejection('ocorrência sem código ou descrição');
                    const current = await write.tx.occurrenceType.findUnique({ where: { code } });
                    const data = {
                        description,
                        exemptsDelay: yesNo(row.isenta_atraso) ?? false,
                        requiresJustification: yesNo(row.justifica) ?? false,
                        appliesToPickup: yesNo(row.coleta) ?? false,
                        appliesToTransit: yesNo(row.transito) ?? false,
                        appliesToDelivery: yesNo(row.entrega) ?? false,
                        meansDelivered: yesNo(row.entregue) ?? false,
                        active: yesNo(row.ativo) ?? true,
                    };
                    const id = await write.save(current, data, (data) => write.tx.occurrenceType.create({ data: { code, ...data } }),
                        (id, data) => write.tx.occurrenceType.update({ where: { id }, data }), Object.keys(data) as Array<keyof typeof data>);
                    if (ctx.dryRun) planned.set(keyOf(code) ?? code, { id, ...data });
                    return { key: code, exists: !!current };
                }
                if (entity === 'cat_relacoes') {
                    const type = field(row, 'tipo', 'codigo', 'id')?.toUpperCase() ?? '';
                    const kind = Object.hasOwn(senderKinds, type) ? senderKinds[type as keyof typeof senderKinds] : undefined;
                    const name = field(row, 'nome', 'autor', 'name');
                    const email = emailOf(row.email ?? row.mail ?? row.endereco);
                    if (!kind || !name || !email) throw new RegistryRejection('remetente sem tipo, nome ou e-mail válido');
                    const current = await write.tx.notificationSender.findUnique({ where: { kind } });
                    await write.save(current, { name, email }, (data) => write.tx.notificationSender.create({ data: { kind, ...data } }),
                        (id, data) => write.tx.notificationSender.update({ where: { id }, data }), ['name', 'email']);
                    return { key: kind, exists: !!current };
                }
                return { key, exists: true };
            }));
        }
    }
    return outcomes;
};

export async function orderOccurrences(ctx: PromotionContext) {
    const current = await prisma.occurrenceType.findMany({
        select: { code: true, id: true, description: true, appliesToDelivery: true, appliesToTransit: true, meansDelivered: true },
    });
    return new Map([...current.map(({ code, ...occurrence }) => [keyOf(code) ?? code, occurrence] as const), ...(plannedOccurrences.get(ctx) ?? [])]);
}
