import { legacyTripStatus, loadTripSources } from './tripSource.js';
import type { OrderStatus, Prisma } from '@prisma/client';
import prisma from '../../../lib/prisma.js';
import { resolveLegacyDocument } from './documents.js';
import { keyOf } from './registryAdapters.js';
import { orderOccurrences } from './registryCatalogs.js';
import { legacyDate, LEGACY_ORDER_PREFIX } from './historySource.js';
import { chunk, forEachLegacyBatch, loadLegacyRows, movementFrom, text } from './source.js';
import type { LegacySourceRow, PlannedAccountCompany, PromotionContext, PromotionOutcome } from './types.js';

export const ORDER_BATCH = 500;

const prefixes = {
    remetente: 'rem', destinatario: 'des', expedidor: 'exp', redespachante: 'red', consignatario: 'csg',
} as const;
export type PartyRole = keyof typeof prefixes;
export const partyRoles = Object.keys(prefixes) as PartyRole[];

type Data = LegacySourceRow['data'];
type Party = { name: string | null; document: string | null; data: Prisma.PersonCreateManyInput | null };
export type PayerAccount = { id: string; name: string; companies: Company[] };
export type Company = Omit<PlannedAccountCompany, 'accountName'> & { cnpj: string };

export interface LegacyOrderSeed {
    row: LegacySourceRow;
    data: Data;
    details: Data;
    code: string;
    createdAt: Date;
    status: OrderStatus;
    parties: Record<PartyRole, Party>;
    payerName: string | null;
    freightTerm: 'CIF' | 'FOB' | null;
    account: PayerAccount | null;
    warnings: string[];
    notes: LegacySourceRow[];
    evolution: Array<{ id: string; at: Date; status: OrderStatus | null; occurrenceTypeId: string | null; description: string }>;
    collection: LegacySourceRow[];
}

export function orderCode(value: unknown): string | null {
    const code = String(value ?? '').trim();
    return /^\d+$/.test(code) && Number(code) > 0 && Number(code) <= 2147483647 ? String(Number(code)) : null;
}

export function orderReference(code: string): string {
    return `${LEGACY_ORDER_PREFIX}${code}`;
}

const nameKey = (name: string) => name.trim().normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').toUpperCase();
const validState = (value: string) => /^[a-z]{2}$/i.test(value) ? value.toUpperCase() : null;
const validIbge = (value: string) => /^\d{7}$/.test(value) ? value : null;

interface Place { city: string | null; state: string | null; ibge: string | null }

function partyPlace(details: Data, data: Data, prefix: string): Place {
    return {
        city: text(details, `${prefix}cid`) || text(data, `${prefix}cid`) || null,
        state: validState(text(details, `${prefix}uf`) || text(data, `${prefix}uf`)),
        ibge: validIbge(text(details, `${prefix}ibge`) || text(data, `${prefix}ibge`)),
    };
}

export function orderPlaces({ data, details }: LegacyOrderSeed): { origin: Place; destination: Place } {
    const origin = partyPlace(details, data, 'rem');
    const destination = partyPlace(details, data, 'des');
    return {
        origin: {
            city: origin.city ?? (text(details, 'cid_coleta') || null),
            state: origin.state ?? validState(text(details, 'est_coleta')),
            ibge: origin.ibge ?? validIbge(text(details, 'ibge_coleta')),
        },
        destination: {
            city: destination.city ?? (text(details, 'cid_calculo') || null),
            state: destination.state ?? validState(text(details, 'est_calculo')),
            ibge: destination.ibge ?? validIbge(text(details, 'ibge_calculo')),
        },
    };
}

type PeopleById = Map<string, Data>;

function party(role: PartyRole, details: Data, data: Data, people: PeopleById): Party {
    const prefix = prefixes[role];
    const original = people.get(text(details, role));
    const name = text(details, `${prefix}nom`) || text(data, `${prefix}nom`) || text(original ?? {}, 'nome') || null;
    const input = details[`${prefix}edt`] || data[`${prefix}edt`];
    const type = text(details, `tpdoc${prefix}`) || text(details, `${prefix}tpdoc`);
    const doc = resolveLegacyDocument(input, /^cpf$/i.test(type) ? '2' : /^cnpj$/i.test(type) ? '1' : type)
        ?? resolveLegacyDocument(original?.documento, original?.tipodoc);
    const place = partyPlace(details, data, prefix);
    return {
        name,
        document: doc?.document ?? null,
        data: doc && name ? {
            document: doc.document,
            documentType: doc.kind,
            legalName: name,
            address: text(details, `${prefix}end`) || null,
            number: text(details, `${prefix}nro`) || null,
            complement: text(details, `${prefix}cpl`) || null,
            neighborhood: text(details, `${prefix}bai`) || null,
            cep: text(details, `${prefix}cep`).replace(/\D/g, '') || null,
            city: place.city,
            state: place.state,
            cityIbgeCode: place.ibge,
        } : null,
    };
}

async function groupedRows(entity: string, codes: Set<string>, keyContainsOrder = false): Promise<Map<string, LegacySourceRow[]>> {
    const result = new Map<string, LegacySourceRow[]>();
    await forEachLegacyBatch(entity, ORDER_BATCH, async (rows) => {
        for (const row of rows) {
            const key = orderCode(row.data.pedido) ?? (keyContainsOrder ? orderCode(row.legacyKey.split('|')[0]) : null);
            if (!key || !codes.has(key)) continue;
            const group = result.get(key);
            if (group) group.push(row);
            else result.set(key, [row]);
        }
    });
    return result;
}

async function indexAccounts(ctx: PromotionContext) {
    const accounts = await prisma.account.findMany({
        select: { id: true, name: true, companies: { select: { id: true, accountId: true, cnpj: true, legalName: true, tradeName: true, city: true, state: true, isPrimary: true } } },
    });
    const byId = new Map<string, PayerAccount>(accounts.map((account) => [account.id, account]));
    for (const [cnpj, { accountName, ...company }] of ctx.plannedAccountCompanies) {
        const account = byId.get(company.accountId);
        if (account) account.companies.push({ ...company, cnpj });
        else byId.set(company.accountId, { id: company.accountId, name: accountName, companies: [{ ...company, cnpj }] });
    }
    const byDoc = new Map<string, PayerAccount>();
    const byName = new Map<string, Set<PayerAccount>>();
    for (const account of byId.values()) {
        for (const company of account.companies) byDoc.set(company.cnpj, account);
        const names = [account.name, ...account.companies.flatMap((company) => [company.legalName, company.tradeName ?? ''])];
        for (const name of new Set(names.map(nameKey).filter(Boolean))) {
            const matches = byName.get(name);
            if (matches) matches.add(account);
            else byName.set(name, new Set([account]));
        }
    }
    return { byDoc, byName };
}

const populated = (raw: unknown) => !/^(|0|N|NAO|NÃO|FALSE|NULL|0000-00-00(?: 00:00:00)?|00\/00\/0000|-+)$/i.test(String(raw ?? '').trim());

export function orderEvolution(rows: LegacySourceRow[], occurrences: Awaited<ReturnType<typeof orderOccurrences>>, createdAt: Date) {
    const events = new Map<string, LegacyOrderSeed['evolution'][number]>();
    let unknown = false;
    for (const { data } of rows) {
        const items = Array.isArray(data.evolucao) ? data.evolucao as Data[] : [data];
        for (const event of items) {
            if (!event || typeof event !== 'object') continue;
            const id = text(event, 'evolucaoid');
            if (!id || populated(event.estorna_jus)) continue;
            const code = text(event, 'ocorrencia');
            const occurrence = occurrences.get(keyOf(code) ?? code);
            if (!occurrence) unknown = true;
            const description = text(event, 'descricao') || occurrence?.description || `Ocorrência do legado ${code}`.trim();
            const label = description.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
            const at = legacyDate(event.datahr) ?? legacyDate(event.data, event.hr_saida) ?? legacyDate(event.datafmt) ?? createdAt;
            let status: OrderStatus | null = null;
            if (/^(?:pedido\s+)?cancelad[oa]\b|^cancelamento (?:do|de) pedido\b/.test(label)) status = 'CANCELLED';
            else if (occurrence?.meansDelivered) status = 'DELIVERED';
            else if (occurrence?.appliesToDelivery && (/^(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(text(event, 'hr_saida')) || /\bsaiu para entrega\b|\bsaida para entrega\b/.test(label))) status = 'OUT_FOR_DELIVERY';
            else if (/\bdesembarque (?:realizado|confirmado)\b|\b(?:chegada|recebido) (?:no|em) (?:deposito|hub)\b/.test(label)) status = 'AT_HUB';
            else if (occurrence?.appliesToTransit) status = 'IN_TRANSIT';
            events.set(id, { id, at, status, occurrenceTypeId: occurrence?.id ?? null, description: [description, text(event, 'observacoes')].filter(Boolean).join(' · ') });
        }
    }
    return { events: [...events.values()].sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id, 'en', { numeric: true })), unknown };
}

const sources = new WeakMap<PromotionContext, Promise<{ orders: LegacyOrderSeed[]; outcomes: PromotionOutcome[] }>>();

export function loadOrderSeeds(ctx: PromotionContext) {
    const cached = sources.get(ctx);
    if (cached) return cached;
    const loading = readOrderSeeds(ctx);
    sources.set(ctx, loading);
    return loading;
}

async function readOrderSeeds(ctx: PromotionContext): Promise<{ orders: LegacyOrderSeed[]; outcomes: PromotionOutcome[] }> {
    const [rows, cancelledRows] = await Promise.all([loadLegacyRows('pedidos'), loadLegacyRows('pedidos_canceladas')]);
    const outcomes: PromotionOutcome[] = [];
    const base = new Map<string, { row: LegacySourceRow; data: Data; cancelled: boolean }>();
    const reject = (row: LegacySourceRow, key: string, detail: string) => outcomes.push({ entity: 'pedidos', legacyKey: row.legacyKey, key, result: 'rejected', detail });
    for (const [group, cancelled] of [[rows, false], [cancelledRows, true]] as const) {
        for (const row of group) {
            const code = orderCode(text(row.data, 'codigo') || row.legacyKey);
            if (!code) { reject(row, row.legacyKey, 'código do pedido inválido'); continue; }
            const previous = base.get(code);
            const populated = Object.fromEntries(Object.entries(row.data).filter(([, value]) => value != null && value !== ''));
            if (previous) outcomes.push({
                entity: 'pedidos', legacyKey: previous.row.legacyKey, key: code, result: 'unchanged',
                detail: cancelled ? 'linha consolidada com a listagem de pedidos cancelados' : 'linha consolidada pelo código do pedido',
            });
            base.set(code, { row, data: { ...previous?.data, ...populated }, cancelled: cancelled || previous?.cancelled === true });
        }
    }
    if (!base.size) return { orders: [], outcomes };

    const details = await groupedRows('pedido_pessoas', new Set(base.keys()), true);
    const dated = [...base.entries()].flatMap(([code, { row, data, cancelled }]) => {
        const detail = details.get(code)?.[0]?.data ?? {};
        const dateInput = legacyDate(data.dtsolic) ? data.dtsolic : detail.dtsolic;
        const timeInput = data.hrsolic || detail.hrsolic;
        const withTime = legacyDate(dateInput, timeInput);
        const createdAt = withTime ?? legacyDate(dateInput);
        if (!createdAt) { reject(row, code, 'data de solicitação inválida'); return []; }
        if (createdAt < movementFrom(ctx, 'pedidos') || createdAt >= ctx.until) { if (!ctx.incremental) reject(row, code, 'pedido fora do recorte'); return []; }
        return [{ code, row, data, detail, createdAt, cancelled, invalidTime: !withTime }];
    });
    if (!dated.length) return { orders: [], outcomes };

    const codes = new Set(dated.map(({ code }) => code));
    const peopleIds = new Set(dated.flatMap(({ detail }) => partyRoles.map((role) => text(detail, role))).filter(Boolean));
    const people = new Map<string, Data>();
    const [, accounts, notes, evolution, collection, ctes, occurrences, tripSources] = await Promise.all([
        peopleIds.size ? forEachLegacyBatch('pessoas', ORDER_BATCH, async (page) => {
            for (const row of page) {
                const id = text(row.data, 'pessoaid') || row.legacyKey;
                if (peopleIds.has(id)) people.set(id, row.data);
            }
        }) : 0,
        indexAccounts(ctx), groupedRows('notas', codes), groupedRows('pedido_evolucao', codes, true),
        groupedRows('pedido_coleta', codes, true), groupedRows('ctes', codes), orderOccurrences(ctx), loadTripSources(),
    ]);
    const openTrips = tripSources.trips.filter((trip) => legacyTripStatus(trip, ctx.now) === 'IN_PROGRESS');
    const local = openTrips.length ? await prisma.manifest.findMany({
        where: { legacyRef: { in: openTrips.map((trip) => `legado:viagem:${trip.number}`) }, status: { in: ['COMPLETED', 'CANCELLED'] },
            OR: [{ legacyProjectedStatus: 'IN_PROGRESS' }, { fiscalClosureTask: { isNot: null } }] },
        select: { legacyRef: true },
    }) : [];
    const localRefs = new Set(local.map((trip) => trip.legacyRef));
    const traveling = new Set(openTrips.filter((trip) => !localRefs.has(`legado:viagem:${trip.number}`))
        .flatMap((trip) => trip.orderCodes.map(orderCode)));
    const cteKeys = [...new Set([...ctes.values()].flat().filter(({ data }) =>
        text(data, 'empresa').toUpperCase() !== 'MIN' && !/^(C|S|1|SIM|CANCELAD[OA])$/i.test(text(data, 'statuscan')))
        .map((row) => `cte:${row.legacyKey}`))];
    const authorizedRefs = new Set<string | null>();
    for (const refs of chunk(cteKeys, ORDER_BATCH)) {
        const documents = await prisma.externalFiscalDocument.findMany({
            where: { model: 'CTE', status: 'AUTHORIZED', legacyRef: { in: refs }, protocol: { not: null }, authorizedAt: { not: null } },
            select: { legacyRef: true },
        });
        for (const document of documents) authorizedRefs.add(document.legacyRef);
    }
    const sixtyDaysAgo = ctx.now.getTime() - 60 * 24 * 60 * 60 * 1000;
    const orders: LegacyOrderSeed[] = dated.map(({ code, row, data, detail, createdAt, cancelled, invalidTime }) => {
        const parties = Object.fromEntries(partyRoles.map((role) => [role, party(role, detail, data, people)])) as LegacyOrderSeed['parties'];
        const payerName = text(data, 'tomador') || text(detail, 'cif_fob') || null;
        const term = payerName?.toUpperCase();
        const freightTerm = term === 'CIF' || term === 'FOB' ? term : null;
        const payer = freightTerm === 'CIF' ? parties.remetente : freightTerm === 'FOB' ? parties.destinatario : null;
        const name = payer?.name ?? (freightTerm ? null : payerName);
        const byDoc = payer?.document ? accounts.byDoc.get(payer.document) : null;
        const byName = name ? accounts.byName.get(nameKey(name)) : null;
        const account = byDoc ?? (byName?.size === 1 ? [...byName][0] : null);
        const warnings: string[] = [];
        if (!account) warnings.push((byName?.size ?? 0) > 1 ? 'nome do tomador com mais de uma conta' : 'tomador sem conta identificada');
        if (invalidTime) warnings.push('horário de solicitação inválido; usada a data');
        const { events, unknown } = orderEvolution(evolution.get(code) ?? [], occurrences, createdAt);
        if (unknown) warnings.push('ocorrência ausente do catálogo; aplicado o critério histórico de CT-e quando necessário');
        // Pedido com mais de 60 dias e documento de frete válido (CT-e autorizado ou minuta não cancelada) já foi entregue,
        // mesmo que o Lonngren não tenha a ocorrência de entrega: sem isso, milhares de pedidos antigos ficariam em aberto.
        const oldDocument = createdAt.getTime() < sixtyDaysAgo && (ctes.get(code) ?? []).some((row) => authorizedRefs.has(`cte:${row.legacyKey}`)
            || (text(row.data, 'empresa').toUpperCase() === 'MIN' && !/^(C|S|1|SIM|CANCELAD[OA])$/i.test(text(row.data, 'statuscan'))));
        const orderCancelled = cancelled || [data, detail].some((fields) => /^(C|CANCELAD[OA])$/i.test(text(fields, 'status')));
        const latest = [...events].reverse().find((event) => event.status)?.status;
        const status: OrderStatus = orderCancelled ? 'CANCELLED'
            : latest === 'DELIVERED' ? 'DELIVERED'
                : traveling.has(code) ? 'IN_TRANSIT'
                    : oldDocument ? 'DELIVERED'
                        : latest ?? 'PENDING';
        return {
            row, data, details: detail, code, createdAt, parties, payerName, freightTerm, status, account, warnings,
            notes: notes.get(code) ?? [], evolution: events, collection: collection.get(code) ?? [],
        };
    });
    return { orders, outcomes };
}
