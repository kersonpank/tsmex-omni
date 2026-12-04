import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Prisma } from '@prisma/client';
import prisma from '../../../lib/prisma.js';
import { provisionExistingAccountClients, unusablePasswordHash } from '../../billing/ensureBillingAccountForPayer.js';
import { updateHistoryRows } from './bulkHistory.js';
import { resolveLegacyDocument } from './documents.js';
import { legacyDate, legacyNumber } from './historySource.js';
import { evolutionData, loadOrderSeeds, ORDER_BATCH, orderPlaces, orderReference, partyRoles, type LegacyOrderSeed, type PayerAccount } from './orderSource.js';
import { keyOf } from './registryAdapters.js';
import { occurrenceIds } from './registryCatalogs.js';
import { chunk, text } from './source.js';
import type { PromotedOrder, PromotionContext, PromotionHandler, PromotionOutcome } from './types.js';

type Db = Prisma.TransactionClient;

async function clientsByAccount(tx: Db, accountIds: string[]) {
    const clients = await tx.client.findMany({
        where: { accountId: { in: accountIds } },
        orderBy: [{ accountCompany: { isPrimary: 'desc' } }, { id: 'asc' }],
        select: { accountId: true, id: true },
    });
    const byAccount = new Map<string, string>();
    for (const client of clients) {
        if (client.accountId && !byAccount.has(client.accountId)) byAccount.set(client.accountId, client.id);
    }
    return byAccount;
}

async function personsByDocument(tx: Db, documents: string[]) {
    const persons = await tx.person.findMany({
        where: { document: { in: documents } },
        select: { id: true, document: true, legalName: true, tradeName: true },
    });
    return new Map(persons.map((person) => [person.document, person]));
}

async function ensurePersons(tx: Db, ctx: PromotionContext, documents: string[], seeds: Map<string, Prisma.PersonCreateManyInput>) {
    const known = await personsByDocument(tx, documents);
    const missing = [...seeds.values()].filter((person) => !known.has(person.document));
    if (ctx.dryRun) {
        for (const document of documents) {
            const seed = seeds.get(document);
            if (known.has(document) || (!seed && !ctx.plannedPersons.has(document))) continue;
            known.set(document, { id: `planned:person:${document}`, document, legalName: seed?.legalName ?? '', tradeName: seed?.tradeName ?? null });
        }
    } else if (missing.length) {
        await tx.person.createMany({ data: missing, skipDuplicates: true });
        for (const [document, person] of await personsByDocument(tx, missing.map((seed) => seed.document))) known.set(document, person);
    }
    return known;
}

function representativeCompany(account: PayerAccount) {
    return [...account.companies].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.cnpj.localeCompare(b.cnpj))[0];
}

export const promoteTsmClients: PromotionHandler = async (ctx) => {
    const { orders } = await loadOrderSeeds(ctx);
    const targets = new Map<string, { account: PayerAccount; code: string }>();
    for (const batch of chunk(orders, ORDER_BATCH)) {
        const existing = demandIndexes(await currentDemands(prisma, batch));
        for (const order of batch) {
            if (order.account && !targets.has(order.account.id) && !isCollision(existing, order)) targets.set(order.account.id, { account: order.account, code: order.code });
        }
    }

    const outcomes: PromotionOutcome[] = [];
    let passwordHash: string | undefined;
    for (const batch of chunk([...targets.values()], ORDER_BATCH)) {
        const run = async (tx: Db) => {
            const known = await clientsByAccount(tx, batch.map(({ account }) => account.id));
            const missing = batch.filter(({ account }) => !known.has(account.id));
            const companies = new Map(missing.flatMap(({ account }) => {
                const company = representativeCompany(account);
                return company ? [[account.id, company]] : [];
            }));
            const seeds = new Map<string, Prisma.PersonCreateManyInput>();
            for (const company of companies.values()) {
                const doc = resolveLegacyDocument(company.cnpj);
                if (doc) seeds.set(company.cnpj, {
                    document: company.cnpj, documentType: doc.kind, legalName: company.legalName,
                    tradeName: company.tradeName, city: company.city, state: company.state,
                });
            }
            const documents = [...companies.values()].map(({ cnpj }) => cnpj);
            const people = await ensurePersons(tx, ctx, documents, seeds);
            const existingByDocument = new Map((await tx.client.findMany({
                where: { document: { in: documents } },
                select: { document: true, accountId: true, id: true },
            })).map((client) => [client.document, client]));
            const provision = missing.flatMap(({ account }) => {
                const company = companies.get(account.id);
                const person = company ? people.get(company.cnpj) : undefined;
                const existing = company ? existingByDocument.get(company.cnpj) : undefined;
                return company && person && (!existing?.accountId || existing.accountId === account.id)
                    ? [{ person, accountId: account.id, companyId: company.id }]
                    : [];
            });
            if (!ctx.dryRun && provision.length) passwordHash ??= await unusablePasswordHash();
            const provisioned = ctx.dryRun
                ? new Map(provision.map(({ accountId, person }) => [accountId, { id: existingByDocument.get(person.document)?.id ?? `planned:client:${accountId}` }]))
                : await provisionExistingAccountClients(tx, provision, passwordHash ?? '');
            return batch.map(({ account, code }): PromotionOutcome => {
                const existing = known.get(account.id);
                const clientId = existing ?? provisioned.get(account.id)?.id;
                const company = companies.get(account.id);
                if (clientId) ctx.plannedClients.set(account.id, clientId);
                const result = existing ? 'unchanged' : !clientId ? 'rejected' : company && existingByDocument.has(company.cnpj) ? 'updated' : 'created';
                return {
                    entity: 'clientes_tsm', legacyKey: code, key: company?.cnpj ?? representativeCompany(account)?.cnpj ?? account.id, result,
                    detail: result === 'rejected' ? 'conta sem unidade/pessoa válida ou documento vinculado a outro cliente' : undefined,
                };
            });
        };
        outcomes.push(...(ctx.dryRun ? await run(prisma) : await prisma.$transaction(run, { timeout: 60_000 })));
    }
    ctx.log(`clientes_tsm: ${outcomes.length} contas de tomadores`);
    return outcomes;
};

function currentDemands(tx: Db, orders: LegacyOrderSeed[]) {
    return tx.demand.findMany({
        where: { OR: [
            { orderNumber: { in: orders.map(({ code }) => Number(code)) } },
            { sourceType: 'LEGACY', externalReference: { in: orders.map(({ code }) => orderReference(code)) } },
        ] },
        include: { order: true },
    });
}

type CurrentDemand = Awaited<ReturnType<typeof currentDemands>>[number];

function demandIndexes(demands: CurrentDemand[]) {
    return {
        byNumber: new Map(demands.map((demand) => [demand.orderNumber, demand])),
        byRef: new Map(demands.filter((demand) => demand.sourceType === 'LEGACY').map((demand) => [demand.externalReference, demand])),
    };
}

function isCollision({ byNumber }: ReturnType<typeof demandIndexes>, { code }: LegacyOrderSeed): boolean {
    const owner = byNumber.get(Number(code));
    return !!owner && (owner.sourceType !== 'LEGACY' || owner.externalReference !== orderReference(code));
}

// Os IDs das notas e eventos importados são estáveis por pedido e linha de origem.
// O prefixo delimita o que a promoção pode revisar sem tocar nos registros feitos no TSM.
const IMPORTED_CHILD_PREFIX = 'legado:';
const placeName = (place: ReturnType<typeof orderPlaces>['origin']) => [place.city, place.state].filter(Boolean).join('/');

function noteRows({ notes, createdAt }: LegacyOrderSeed, orderId: string) {
    return [...notes].sort((a, b) => a.legacyKey.localeCompare(b.legacyKey)).map(({ id, legacyKey, data }) => {
        const digits = text(data, 'chave_nfe').replace(/\D/g, '');
        const nfKey = digits.length === 44 ? digits : null;
        return {
            id: `${IMPORTED_CHILD_PREFIX}nota:${orderId}:${id}`,
            orderId,
            type: nfKey ? 'NFE' : 'OUTRAS',
            nfNumber: text(data, 'numero') || legacyKey,
            nfKey,
            emissionDate: legacyDate(data.dtemissao),
            nature: text(data, 'natureza') || null,
            volumes: legacyNumber(data.volume) ?? 0,
            weight: legacyNumber(data.peso) ?? 0,
            cubedVolume: legacyNumber(data.m3),
            value: legacyNumber(data.valor) ?? 0,
            createdAt,
        } satisfies Prisma.OrderInvoiceCreateManyInput;
    });
}

function eventDate(data: Record<string, unknown>): Date | null {
    for (const key of ['entregue', 'entrega', 'transito', 'coleta', 'dtocorrencia', 'dtevento', 'dtcoleta', 'data', 'datahora', 'dtevolucao']) {
        const at = legacyDate(data[key], data.hora);
        if (at) return at;
    }
    return null;
}

function stableJson(value: Record<string, unknown>): string {
    return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
}

function historyRows({ evolution, collection, createdAt }: LegacyOrderSeed, orderId: string, occurrences: ReadonlyMap<string, string>) {
    const items: Array<Prisma.OrderHistoryCreateManyInput & { id: string }> = evolution.flatMap(({ id, data }) => evolutionData(data).map((event, index) => ({
        id: `${IMPORTED_CHILD_PREFIX}evolucao:${orderId}:${id}:${index}`,
        orderId,
        eventType: 'NOTE',
        occurrenceTypeId: occurrences.get(keyOf(event.ocorrencia_edi ?? event.ocorrencia ?? event.codigo) ?? '') ?? null,
        description: [text(event, 'descricao'), text(event, 'ocorrencia_edi'), text(event, 'ocorrencia_nfs'), text(event, 'justifica')].filter(Boolean).join(' · ')
            || `Evolução do legado${text(event, 'codigo') ? ` ${text(event, 'codigo')}` : ''}`,
        createdAt: eventDate(event) ?? createdAt,
    })));
    items.push(...collection.map(({ id, data }) => ({
        id: `${IMPORTED_CHILD_PREFIX}coleta:${orderId}:${id}`,
        orderId,
        eventType: 'NOTE' as const,
        occurrenceTypeId: null,
        description: `Coleta do legado: ${stableJson(data)}`,
        createdAt: eventDate(data) ?? createdAt,
    })));
    return items;
}

function makeRows(seed: LegacyOrderSeed, ids: { demandId: string; orderId: string }, clientId: string | null, people: Awaited<ReturnType<typeof personsByDocument>>, occurrences: ReadonlyMap<string, string>) {
    const { demandId, orderId } = ids;
    const notes = noteRows(seed, orderId);
    const history = historyRows(seed, orderId, occurrences);
    const { origin, destination } = orderPlaces(seed);
    const originName = placeName(origin);
    const destinationName = placeName(destination);
    const nfNumber = notes[0]?.nfNumber ?? text(seed.data, 'nfnumero');
    const nfKey = notes.find((note) => note.nfKey)?.nfKey ?? null;
    const hasNoteValues = seed.notes.some(({ data }) => legacyNumber(data.valor) !== null);
    const demand = {
        id: demandId,
        orderNumber: Number(seed.code),
        clientId,
        nfNumber,
        nfValue: hasNoteValues ? notes.reduce((sum, note) => sum + note.value, 0) : legacyNumber(seed.data.valoredt) ?? 0,
        origin: originName || 'Não informada',
        destination: destinationName || 'Não informado',
        // Valores neutros para o histórico sem classificação de carga ou intenção na origem.
        commodity: 'Não informada',
        riskClass: 'C',
        intentType: 'DROP_AT_HUB',
        weight: legacyNumber(seed.data.peso_real) ?? 0,
        volume: legacyNumber(seed.data.metro3) ?? 0,
        cubedWeight: legacyNumber(seed.data.peso_cub),
        status: seed.status === 'CANCELLED' ? 'CANCELLED' : 'CONVERTED',
        sourceType: 'LEGACY',
        externalReference: orderReference(seed.code),
        documentType: nfKey ? 'NFE' : nfNumber ? 'MANUAL_REFERENCE' : 'NO_DOCUMENT_YET',
        documentKey: nfKey,
        rawInputData: {
            legacyParties: Object.fromEntries(partyRoles.map((role) => [role, seed.parties[role].name])),
            legacyPayer: seed.payerName,
            legacyCollectionForm: text(seed.details, 'coleta_form') || text(seed.data, 'coleta_form') || null,
        },
        createdAt: seed.createdAt,
    } satisfies Prisma.DemandCreateManyInput;
    const partyId = (role: keyof LegacyOrderSeed['parties']) => people.get(seed.parties[role].document ?? '')?.id ?? null;
    const order = {
        id: orderId,
        demandId,
        intakeMode: 'LEGADO',
        status: seed.status,
        nfNumber: nfNumber || null,
        freightTerm: seed.freightTerm,
        remetentePersonId: partyId('remetente'),
        destinatarioPersonId: partyId('destinatario'),
        consignatarioPersonId: partyId('consignatario'),
        expedidorPersonId: partyId('expedidor'),
        redespachantePersonId: partyId('redespachante'),
        origemPrestacao: originName || null,
        origemIbgeCode: origin.ibge,
        fimPrestacao: destinationName || null,
        fimIbgeCode: destination.ibge,
        createdAt: seed.createdAt,
    } satisfies Prisma.OrderCreateManyInput;
    const warnings = [...seed.warnings];
    if (seed.status === 'PENDING') warnings.unshift('pedido mantido PENDING');
    if (seed.account && !clientId) warnings.push('conta do tomador sem Client');
    const missing = partyRoles.filter((role) => !partyId(role) && (seed.parties[role].name || seed.parties[role].document || role === 'remetente' || role === 'destinatario'));
    if (missing.length) warnings.push(`partes sem Person: ${missing.join(', ')}`);
    return { demand, order, notes, history, warnings };
}

function columns(data: object) {
    return Object.keys(data).filter((key) => key !== 'id');
}

function differs(existing: object, desired: object): boolean {
    return Object.entries(desired).some(([key, value]) => !isDeepStrictEqual((existing as Record<string, unknown>)[key], value));
}

function syncChildren<T extends { id: string; orderId: string }>(wanted: T[], previous: Array<{ id: string; orderId: string }>) {
    const byId = new Map(previous.map((row) => [row.id, row]));
    const wantedIds = new Set(wanted.map(({ id }) => id));
    const created: T[] = [];
    const updated: T[] = [];
    const deleted = previous.filter(({ id }) => !wantedIds.has(id));
    for (const row of wanted) {
        const existing = byId.get(row.id);
        if (!existing) created.push(row);
        else if (differs(existing, row)) updated.push(row);
    }
    return { created, updated, deleted };
}

async function promoteBatch(tx: Db, ctx: PromotionContext, batch: LegacyOrderSeed[], occurrences: ReadonlyMap<string, string>) {
    const outcomes: PromotionOutcome[] = [];
    const promoted = new Map<string, PromotedOrder>();
    const reject = ({ row, code }: LegacyOrderSeed, detail: string) => outcomes.push({ entity: 'pedidos', legacyKey: row.legacyKey, key: code, result: 'rejected', detail });
    const current = demandIndexes(await currentDemands(tx, batch));
    const candidates = batch.filter((seed) => {
        if (!isCollision(current, seed)) return true;
        reject(seed, 'número de pedido já usado por outro registro do TSM');
        return false;
    });
    if (!candidates.length) return { outcomes, promoted };

    const peopleSeeds = new Map<string, Prisma.PersonCreateManyInput>();
    const documents = new Set<string>();
    for (const { parties } of candidates) {
        for (const { document, data } of Object.values(parties)) {
            if (document) documents.add(document);
            if (data && !peopleSeeds.has(data.document)) peopleSeeds.set(data.document, data);
        }
    }
    const people = await ensurePersons(tx, ctx, [...documents], peopleSeeds);
    const clients = await clientsByAccount(tx, [...new Set(candidates.flatMap(({ account }) => account ? [account.id] : []))]);
    const plans = candidates.map((seed) => {
        const previous = current.byRef.get(orderReference(seed.code));
        const clientId = seed.account ? ctx.plannedClients.get(seed.account.id) ?? clients.get(seed.account.id) ?? null : null;
        const ids = { demandId: previous?.id ?? randomUUID(), orderId: previous?.order?.id ?? randomUUID() };
        return { seed, previous, clientId, ...makeRows(seed, ids, clientId, people, occurrences) };
    });

    const newDemands = plans.filter(({ previous }) => !previous).map(({ demand }) => demand);
    let accepted = plans;
    if (!ctx.dryRun && newDemands.length) {
        const inserted = await tx.demand.createManyAndReturn({ data: newDemands, skipDuplicates: true, select: { id: true } });
        const ids = new Set(inserted.map(({ id }) => id));
        accepted = plans.filter((plan) => {
            if (plan.previous || ids.has(plan.demand.id)) return true;
            reject(plan.seed, 'número de pedido reservado por uma gravação concorrente; execute a promoção novamente');
            return false;
        });
    }
    const orderIds = accepted.map(({ order }) => order.id);
    const [oldNotes, oldHistory] = await Promise.all([
        tx.orderInvoice.findMany({ where: { orderId: { in: orderIds }, id: { startsWith: IMPORTED_CHILD_PREFIX } } }),
        tx.orderHistory.findMany({ where: { orderId: { in: orderIds }, id: { startsWith: IMPORTED_CHILD_PREFIX } } }),
    ]);
    const notes = syncChildren(accepted.flatMap((plan) => plan.notes), oldNotes);
    const knownOccurrences = new Map(oldHistory.map(({ id, occurrenceTypeId }) => [id, occurrenceTypeId]));
    const wantedHistory = accepted.flatMap((plan) => plan.history).map((row) => ({
        ...row, occurrenceTypeId: knownOccurrences.get(row.id) ?? row.occurrenceTypeId,
    }));
    const history = syncChildren(wantedHistory, oldHistory);
    const changedChildren = new Set([...notes.created, ...notes.updated, ...notes.deleted, ...history.created, ...history.updated, ...history.deleted].map(({ orderId }) => orderId));
    const changedDemands = accepted.filter(({ demand, previous }) => previous && differs(previous, demand));
    const changedOrders = accepted.filter(({ order, previous }) => previous?.order && differs(previous.order, order));
    const changed = new Set([...changedDemands, ...changedOrders].map(({ order }) => order.id));
    if (!ctx.dryRun && accepted.length) {
        const newOrders = accepted.filter(({ previous }) => !previous?.order).map(({ order }) => order);
        if (newOrders.length) await tx.order.createMany({ data: newOrders });
        await updateHistoryRows(tx, 'Demand', columns(accepted[0].demand), changedDemands.map(({ demand }) => demand));
        await updateHistoryRows(tx, 'Order', columns(accepted[0].order), changedOrders.map(({ order }) => order));
        if (notes.deleted.length) await tx.orderInvoice.deleteMany({ where: { id: { in: notes.deleted.map(({ id }) => id) } } });
        if (history.deleted.length) await tx.orderHistory.deleteMany({ where: { id: { in: history.deleted.map(({ id }) => id) } } });
        if (notes.created.length) await tx.orderInvoice.createMany({ data: notes.created });
        if (history.created.length) await tx.orderHistory.createMany({ data: history.created });
        if (notes.updated.length) await updateHistoryRows(tx, 'OrderInvoice', columns(notes.updated[0]), notes.updated);
        if (history.updated.length) await updateHistoryRows(tx, 'OrderHistory', columns(history.updated[0]), history.updated);
    }
    for (const { seed, previous, order, demand, clientId, warnings } of accepted) {
        const code = seed.code;
        promoted.set(code, { orderId: order.id, demandId: demand.id, accountId: clientId ? seed.account?.id ?? null : null });
        outcomes.push({
            entity: 'pedidos', legacyKey: seed.row.legacyKey, key: code,
            result: !previous?.order ? 'created' : changed.has(order.id) || changedChildren.has(order.id) ? 'updated' : 'unchanged',
            detail: warnings.join(' | ') || undefined,
        });
    }
    return { outcomes, promoted };
}

export const promoteOrders: PromotionHandler = async (ctx) => {
    const source = await loadOrderSeeds(ctx);
    const outcomes = [...source.outcomes];
    const occurrences = source.orders.length ? await occurrenceIds(ctx) : new Map<string, string>();
    for (const batch of chunk(source.orders, ORDER_BATCH)) {
        const result = ctx.dryRun ? await promoteBatch(prisma, ctx, batch, occurrences) : await prisma.$transaction((tx) => promoteBatch(tx, ctx, batch, occurrences), { timeout: 60_000 });
        outcomes.push(...result.outcomes);
        for (const [code, order] of result.promoted) {
            ctx.plannedOrders.set(code, order);
            ctx.maxLegacyOrderNumber = Math.max(ctx.maxLegacyOrderNumber, Number(code));
        }
    }
    const pending = source.orders.filter((order) => order.status === 'PENDING' && ctx.plannedOrders.has(order.code)).length;
    ctx.log(`pedidos: ${outcomes.length} linhas, ${pending} em PENDING`);
    return outcomes;
};

export async function raiseLegacyOrderSequence(ctx: PromotionContext): Promise<void> {
    if (ctx.dryRun || !ctx.maxLegacyOrderNumber) return;
    await prisma.$executeRaw`
        INSERT INTO "OrderSequenceConfig" (id, "lastNumber", "updatedAt")
        VALUES ('global', ${ctx.maxLegacyOrderNumber}, CURRENT_TIMESTAMP)
        ON CONFLICT (id) DO UPDATE
        SET "lastNumber" = EXCLUDED."lastNumber", "updatedAt" = CURRENT_TIMESTAMP
        WHERE "OrderSequenceConfig"."lastNumber" < EXCLUDED."lastNumber"
    `;
}
