import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Prisma } from '@prisma/client';
import prisma from '../../../lib/prisma.js';
import { updateHistoryRows } from './bulkHistory.js';
import { HISTORY_BATCH_SIZE, legacyDate, legacyNumber, loadPromotedOrders } from './historySource.js';
import { orderCode } from './orderSource.js';
import { chunk, text } from './source.js';
import { loadTripSources, type LegacyTrip, type TripMdfe } from './tripSource.js';
import type { PromotionContext, PromotionHandler, PromotionOutcome } from './types.js';

const demandSelect = { origin: true, destination: true, weight: true, volume: true, nfValue: true, createdAt: true } as const;
type Cargo = Prisma.DemandGetPayload<{ select: typeof demandSelect }>;
type Route = { origin: string; destination: string };
type Place = { label: string; city: string | null; state: string | null; ibge: string | null };
type TripHub = { id: string; code: string; city: string; state: string; cityIbgeCode: string | null };

function differs<T extends object>(stored: T, values: object): boolean {
    return Object.entries(values).some(([column, value]) => !isDeepStrictEqual(stored[column as keyof T], value));
}

const routeKey = (value: string) => value.trim().toUpperCase();
function place(value: string, hubs: Map<string, TripHub>): Place {
    const hub = hubs.get(routeKey(value));
    if (hub) return { label: `${hub.city}/${hub.state}`, city: hub.city, state: hub.state, ibge: hub.cityIbgeCode };
    const match = /^(.+?)\s*(?:\/|-|,)\s*([A-Z]{2})$/i.exec(value);
    return { label: value, city: match?.[1] ?? (value || null), state: match?.[2].toUpperCase() ?? null, ibge: null };
}

function oneLocation(values: string[]): string {
    const distinct = new Set(values.filter((value) => value && !/n[aã]o informad[oa]/i.test(value)));
    return distinct.size === 1 ? [...distinct][0] : '';
}

function tripRoute(trip: LegacyTrip, cargo: Cargo[], routes: Map<string, Route>, hubs: Map<string, TripHub>, hubCode: string | undefined) {
    const routeName = text(trip.data, 'rota');
    const route = routes.get(routeKey(routeName));
    const [left, right] = routeName.split(/\s*(?:->|>|→)\s*/);
    const mdfePlace = (cityField: string, stateField: string) => oneLocation(trip.mdfes.map(({ data }) => {
        const city = text(data, cityField);
        const state = text(data, stateField);
        return city && state ? `${city}/${state}` : city;
    }));
    const origin = text(trip.data, 'origem') || route?.origin || (right ? left : '') || mdfePlace('cidade1', 'ufo') ||
        (hubCode && hubs.has(hubCode) ? hubCode : '') || oneLocation(cargo.map((order) => order.origin));
    const destination = text(trip.data, 'destino') || route?.destination || right || mdfePlace('cidade2', 'ufd') || oneLocation(cargo.map((order) => order.destination));
    return { origin: place(origin, hubs), destination: place(destination, hubs) };
}

const externalSelect = {
    legacyRef: true, accessKey: true, number: true, series: true, environment: true, status: true,
    protocol: true, authorizedAt: true, issuedAt: true, events: true,
} as const;
type ExternalMdfe = Prisma.ExternalFiscalDocumentGetPayload<{ select: typeof externalSelect }>;

function mdfeValues(manifestId: string, source: TripMdfe, doc: ExternalMdfe | undefined, tripDate: Date) {
    const legacyStatus = text(source.data, 'status');
    const cancelled = doc?.status === 'CANCELLED' || /^C(?:ANCELAD[OA])?$/i.test(legacyStatus);
    const events = Array.isArray(doc?.events) ? doc.events : [];
    const eventDate = (type: string) => {
        const event = events.find((value): value is Prisma.JsonObject => Boolean(value && typeof value === 'object' && !Array.isArray(value) && String(value.tpEvento) === type));
        return legacyDate(event?.at);
    };
    const series = legacyNumber(source.data.serie);
    return {
        manifestId, documentType: 'MDFE', fiscalEmitterId: null,
        // Estado da projeção histórica. O XML e o estado recebido da origem ficam no arquivo fiscal.
        status: cancelled ? 'CANCELLED' : 'CLOSED',
        number: doc ? String(doc.number) : source.number,
        accessKey: doc?.accessKey ?? source.key,
        series: doc?.series ?? (series !== null && Number.isInteger(series) && series >= 0 && series <= 999 ? series : null),
        environment: doc?.environment ?? null,
        protocol: doc?.protocol ?? (text(source.data, 'protocolo') || null),
        authorizedAt: doc?.authorizedAt ?? null,
        closedAt: cancelled ? null : eventDate('110112') ?? legacyDate(source.data.dt_encerramento),
        cancelledAt: cancelled ? eventDate('110111') ?? legacyDate(source.data.dt_cancelamento) : null,
        createdAt: doc?.issuedAt ?? tripDate,
        rawResponse: { legacyRef: source.ref, status: legacyStatus },
    } satisfies Prisma.ManifestFiscalDocumentCreateManyInput;
}

const mdfeRef = (value: unknown) => value && typeof value === 'object' && 'legacyRef' in value && typeof value.legacyRef === 'string' ? value.legacyRef : null;

type TripItem = LegacyTrip & { orderIds: string[]; missingOrders: number };
type References = {
    routes: Map<string, Route>;
    hubs: Map<string, TripHub>;
    drivers: Map<string, string>;
    vehicles: Map<string, { id: string; role: 'TRACTION' | 'TRAILER' }>;
    vehicleTypeId: string;
    inScopeOrderIds: Set<string>;
};

async function promoteTripBatch(db: Prisma.TransactionClient, ctx: PromotionContext, batch: TripItem[], refs: References): Promise<PromotionOutcome[]> {
    const outcomes: PromotionOutcome[] = [];
    const legacyRefs = batch.map((trip) => `legado:viagem:${trip.number}`);
    const orderIds = [...new Set(batch.flatMap((trip) => trip.orderIds))];
    const docRefs = batch.flatMap((trip) => trip.mdfes.flatMap((doc) => doc.externalRef ?? []));
    const docKeys = batch.flatMap((trip) => trip.mdfes.flatMap((doc) => doc.key ?? []));
    const [stored, related, sequences, external] = await Promise.all([
        db.manifest.findMany({ where: { legacyRef: { in: legacyRefs } }, include: {
            legs: { include: { order: { select: { demand: { select: demandSelect } } } } },
            driverAssignments: true, vehicleAssignments: true, fiscalDocuments: { where: { documentType: 'MDFE' } },
        } }),
        db.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, demand: { select: demandSelect } } }),
        db.orderLeg.groupBy({ by: ['orderId'], where: { orderId: { in: orderIds } }, _max: { sequence: true } }),
        db.externalFiscalDocument.findMany({ where: { model: 'MDFE', OR: [{ legacyRef: { in: docRefs } }, { accessKey: { in: docKeys } }] },
            select: externalSelect, orderBy: [{ issuedAt: 'asc' }, { accessKey: 'desc' }],
        }),
    ]);
    const storedByRef = new Map(stored.map((manifest) => [manifest.legacyRef, manifest]));
    const cargoByOrder = new Map(related.map((order) => [order.id, order.demand]));
    const nextSequence = new Map(sequences.map((row) => [row.orderId, (row._max.sequence ?? 0) + 1]));
    const externalByRef = new Map(external.map((doc) => [doc.legacyRef, doc]));
    const externalByKey = new Map(external.map((doc) => [doc.accessKey, doc]));
    const manifests: Prisma.ManifestCreateManyInput[] = [];
    const changedManifests: Array<Prisma.ManifestCreateManyInput & { id: string }> = [];
    const legs: Prisma.OrderLegCreateManyInput[] = [];
    const changedLegs: Array<Prisma.OrderLegCreateManyInput & { id: string }> = [];
    const removedLegs: string[] = [];
    const documents: Prisma.ManifestFiscalDocumentCreateManyInput[] = [];
    const changedDocuments: Array<Prisma.ManifestFiscalDocumentCreateManyInput & { id: string }> = [];
    const removedDocuments: string[] = [];
    const drivers: Prisma.ManifestDriverAssignmentCreateManyInput[] = [];
    const replacedDrivers: string[] = [];
    const vehicles: Prisma.ManifestVehicleAssignmentCreateManyInput[] = [];
    const removedVehicles: string[] = [];

    for (const trip of batch) {
        const key = `legado:viagem:${trip.number}`;
        const existing = storedByRef.get(key);
        const manifestId = existing?.id ?? randomUUID();
        const fields = trip.data;
        const company = text(fields, 'empresa').toUpperCase();
        const hubCode = Object.hasOwn(ctx.hubMap, company) ? ctx.hubMap[company] : undefined;
        const hubId = hubCode ? refs.hubs.get(hubCode)?.id ?? null : null;
        const driverId = refs.drivers.get(trip.driverDocument) ?? (ctx.dryRun && ctx.plannedDrivers.has(trip.driverDocument) ? `dry:${trip.driverDocument}` : null);
        const wantedVehicles = [trip.tractionPlate, trip.trailerPlate].flatMap((plate, slot) => {
            const vehicle = refs.vehicles.get(plate);
            const role = slot === 0 ? 'TRACTION' : 'TRAILER';
            const vehicleUnitId = vehicle?.role === role ? vehicle.id : ctx.dryRun && ctx.plannedVehicles.has(plate) ? `dry:${plate}` : null;
            return vehicleUnitId ? [{ manifestId, vehicleUnitId, slot }] : [];
        });
        const existingLegs = existing?.legs ?? [];
        const existingLegByOrder = new Map(existingLegs.map((leg) => [leg.orderId, leg]));
        const wantedOrderIds = new Set(trip.orderIds);
        const preservedLegs = existingLegs.filter((leg) => !refs.inScopeOrderIds.has(leg.orderId));
        const cargo = [...trip.orderIds.flatMap((id) => cargoByOrder.get(id) ?? []), ...preservedLegs.map((leg) => leg.order.demand)];
        const { origin, destination } = tripRoute(trip, cargo, refs.routes, refs.hubs, hubCode);
        const createdAt = trip.startedAt ?? trip.arrivedAt ?? existing?.createdAt ?? cargo[0]?.createdAt ?? ctx.now;
        const notes = [
            `Viagem ${trip.number} do Lonngren`,
            text(fields, 'rota') ? `Rota ${text(fields, 'rota')}` : '',
            text(fields, 'ciot') && text(fields, 'ciot') !== '0' ? `CIOT ${text(fields, 'ciot')}` : '',
            trip.tractionPlate ? `Placa ${trip.tractionPlate}` : '',
            text(fields, 'motorista') || text(fields, 'mt_nome') ? `Motorista ${text(fields, 'motorista') || text(fields, 'mt_nome')}` : '',
            text(fields, 'observacoes'),
        ].filter(Boolean).join('\n');

        const values = {
            legacyRef: key, vehicleTypeId: refs.vehicleTypeId, hubId, driverId, notes, createdAt,
            status: trip.cancelled ? 'CANCELLED' : 'COMPLETED',
            tripType: 'TRANSFER', fiscalEmitterId: null,
            origin: origin.label || 'Origem não informada', originCity: origin.city, originState: origin.state, originCityIbgeCode: origin.ibge,
            destination: destination.label || 'Destino não informado', destinationCity: destination.city, destinationState: destination.state, destinationCityIbgeCode: destination.ibge,
            startedAt: trip.startedAt, arrivedAt: trip.arrivedAt, completedAt: trip.cancelled ? null : trip.arrivedAt,
            cancelledAt: trip.cancelled ? legacyDate(fields.dt_cancelamento) : null,
            kmSaida: legacyNumber(fields.km_saida), kmChegada: legacyNumber(fields.km_chegada),
            cargoInsuranceAverbacao: text(fields, 'nro_averbacao') || null,
            totalWeight: cargo.reduce((sum, order) => sum + order.weight, 0),
            totalVolume: cargo.reduce((sum, order) => sum + order.volume, 0),
            totalValue: cargo.reduce((sum, order) => sum + order.nfValue, 0),
        } satisfies Prisma.ManifestCreateManyInput;
        let changed = false;
        if (!existing) manifests.push({ id: manifestId, ...values });
        else if (differs(existing, values)) { changedManifests.push({ id: manifestId, ...values }); changed = true; }

        const driverAssignments = existing?.driverAssignments ?? [];
        if (driverAssignments.length !== (driverId ? 1 : 0) || (driverId && driverAssignments[0]?.driverId !== driverId)) {
            if (driverAssignments.length) replacedDrivers.push(manifestId);
            if (driverId) drivers.push({ manifestId, driverId, sequence: 1, isPrimary: true });
            changed = true;
        }
        for (const assignment of existing?.vehicleAssignments ?? []) {
            if (wantedVehicles.some((want) => want.slot === assignment.slot && want.vehicleUnitId === assignment.vehicleUnitId)) continue;
            removedVehicles.push(assignment.id);
            changed = true;
        }
        for (const assignment of wantedVehicles) {
            if (existing?.vehicleAssignments.some((stored) => stored.slot === assignment.slot && stored.vehicleUnitId === assignment.vehicleUnitId)) continue;
            vehicles.push(assignment);
            changed = true;
        }
        for (const leg of existingLegs) {
            if (!refs.inScopeOrderIds.has(leg.orderId) || wantedOrderIds.has(leg.orderId)) continue;
            removedLegs.push(leg.id);
            changed = true;
        }
        for (const orderId of trip.orderIds) {
            const storedLeg = existingLegByOrder.get(orderId);
            const sequence = storedLeg?.sequence ?? nextSequence.get(orderId) ?? 1;
            const leg = { manifestId, orderId, sequence, legType: 'TRANSFERENCIA', executedBy: 'LINK', originHubId: hubId, startedAt: trip.startedAt, completedAt: values.completedAt, createdAt } satisfies Prisma.OrderLegCreateManyInput;
            if (!storedLeg) { legs.push(leg); nextSequence.set(orderId, sequence + 1); changed = true; }
            else if (differs(storedLeg, leg)) { changedLegs.push({ id: storedLeg.id, ...leg }); changed = true; }
        }

        const existingDocs = existing?.fiscalDocuments ?? [];
        const matchedDocs = new Set<string>();
        const detailedNumbers = new Set(trip.mdfes.flatMap((source) => {
            const doc = externalByRef.get(source.externalRef);
            return doc ? [String(doc.number)] : [];
        }));
        for (const source of trip.mdfes) {
            if (!source.externalRef && !source.key && source.number && detailedNumbers.has(source.number)) continue;
            const doc = (source.key ? externalByKey.get(source.key) : undefined) ?? externalByRef.get(source.externalRef);
            const mapped = mdfeValues(manifestId, source, doc, createdAt);
            const prior = existingDocs.find((item) => !matchedDocs.has(item.id) && mdfeRef(item.rawResponse) === source.ref)
                ?? existingDocs.find((item) => !matchedDocs.has(item.id) && mdfeRef(item.rawResponse) && (
                    (mapped.accessKey && item.accessKey === mapped.accessKey) || (mapped.number && item.number === mapped.number)
                ));
            if (!prior) { documents.push(mapped); changed = true; continue; }
            matchedDocs.add(prior.id);
            if (differs(prior, mapped)) { changedDocuments.push({ id: prior.id, ...mapped }); changed = true; }
        }
        for (const doc of existingDocs) {
            if (matchedDocs.has(doc.id) || !mdfeRef(doc.rawResponse)) continue;
            removedDocuments.push(doc.id);
            changed = true;
        }

        const detail = [
            !trip.startedAt ? 'saída não informada' : '',
            !trip.arrivedAt && !trip.cancelled ? 'chegada não informada' : '',
            !driverId && trip.driverDocument ? 'motorista não encontrado' : '',
            trip.tractionPlate && !wantedVehicles.some((vehicle) => vehicle.slot === 0) ? 'veículo de tração não encontrado' : '',
            trip.trailerPlate && !wantedVehicles.some((vehicle) => vehicle.slot === 1) ? 'carreta não encontrada' : '',
            trip.missingOrders ? `${trip.missingOrders} pedido(s) fora do recorte ou sem promoção` : '',
        ].filter(Boolean).join(', ') || undefined;
        outcomes.push({ entity: 'viagens', legacyKey: trip.rows[0].legacyKey, key, result: !existing ? 'created' : changed ? 'updated' : 'unchanged', detail });
        for (const row of trip.rows.slice(1)) outcomes.push({ entity: 'viagens', legacyKey: row.legacyKey, key, result: 'unchanged', detail: 'linha agrupada na mesma viagem' });
    }

    if (ctx.dryRun) return outcomes;
    if (manifests.length) await db.manifest.createMany({ data: manifests });
    if (changedManifests.length) await updateHistoryRows(db, 'Manifest', Object.keys(changedManifests[0]).filter((column) => column !== 'id'), changedManifests);
    if (removedLegs.length) await db.orderLeg.deleteMany({ where: { id: { in: removedLegs } } });
    if (legs.length) await db.orderLeg.createMany({ data: legs });
    if (changedLegs.length) await updateHistoryRows(db, 'OrderLeg', Object.keys(changedLegs[0]).filter((column) => column !== 'id'), changedLegs);
    if (removedDocuments.length) await db.manifestFiscalDocument.deleteMany({ where: { id: { in: removedDocuments } } });
    if (documents.length) await db.manifestFiscalDocument.createMany({ data: documents });
    if (changedDocuments.length) await updateHistoryRows(db, 'ManifestFiscalDocument', Object.keys(changedDocuments[0]).filter((column) => column !== 'id'), changedDocuments);
    if (replacedDrivers.length) await db.manifestDriverAssignment.deleteMany({ where: { manifestId: { in: replacedDrivers } } });
    if (drivers.length) await db.manifestDriverAssignment.createMany({ data: drivers });
    if (removedVehicles.length) await db.manifestVehicleAssignment.deleteMany({ where: { id: { in: removedVehicles } } });
    if (vehicles.length) await db.manifestVehicleAssignment.createMany({ data: vehicles });
    return outcomes;
}

export const promoteTrips: PromotionHandler = async (ctx) => {
    const [{ trips, invalid, routes }, orders] = await Promise.all([loadTripSources(), loadPromotedOrders(ctx)]);
    const outcomes: PromotionOutcome[] = invalid.map(({ legacyKey }) => ({ entity: 'viagens', legacyKey, key: '', result: 'rejected', detail: 'viagem sem número' }));
    if (!trips.length) return outcomes;

    const missingCtes = [...new Set(trips.flatMap((trip) => trip.missingCteOrders))];
    const orderByCte = new Map<string, string>();
    for (const keys of chunk(missingCtes, HISTORY_BATCH_SIZE)) {
        const records = await prisma.legacyRecord.findMany({ where: { entity: 'ctes', legacyKey: { in: keys } }, select: { legacyKey: true, data: true } });
        for (const row of records) orderByCte.set(row.legacyKey, text((row.data ?? {}) as Record<string, unknown>, 'pedido'));
    }
    const documents = [...new Set(trips.map((trip) => trip.driverDocument).filter(Boolean))];
    const plates = [...new Set(trips.flatMap((trip) => [trip.tractionPlate, trip.trailerPlate]).filter(Boolean))];
    const [vehicleTypes, drivers, vehicles, hubs] = await Promise.all([
        prisma.vehicleType.findMany({ orderBy: [{ active: 'desc' }, { code: 'asc' }], select: { id: true, code: true } }),
        prisma.driver.findMany({ where: { document: { in: documents } }, select: { id: true, document: true } }),
        prisma.vehicleUnit.findMany({ where: { plate: { in: plates } }, select: { id: true, plate: true, role: true } }),
        prisma.hub.findMany({ select: { id: true, code: true, city: true, state: true, cityIbgeCode: true } }),
    ]);
    const typeByCode = new Map(vehicleTypes.map((type) => [type.code, type.id]));
    // Tipo de carga genérico do catálogo, ou Truck do seed quando não há categoria genérica.
    const vehicleTypeId = ['GENERICO', 'GENERIC', 'OUTROS', 'OUTRO', 'TRUCK'].map((code) => typeByCode.get(code)).find(Boolean) ?? vehicleTypes[0]?.id;
    const eligible: TripItem[] = [];
    for (const trip of trips) {
        const codes = new Set([...trip.orderCodes, ...trip.missingCteOrders.flatMap((id) => orderByCte.get(id) || [])].map((code) => orderCode(code) ?? code));
        const orderIds = [...codes].flatMap((code) => orders.get(code)?.orderId ?? []);
        if (orderIds.length && vehicleTypeId) { eligible.push({ ...trip, orderIds, missingOrders: codes.size - orderIds.length }); continue; }
        const detail = orderIds.length ? 'nenhum tipo de veículo cadastrado' : 'viagem sem pedido promovido no recorte';
        for (const row of trip.rows) outcomes.push({ entity: 'viagens', legacyKey: row.legacyKey, key: `legado:viagem:${trip.number}`, result: 'rejected', detail });
    }
    if (!vehicleTypeId) return outcomes;
    const routesByKey = new Map<string, Route>();
    for (const row of routes) {
        const route = { origin: text(row, 'origemx') || text(row, 'origem'), destination: text(row, 'destinox') || text(row, 'destino') };
        for (const key of [text(row, 'codigo'), text(row, 'rota')].filter(Boolean)) routesByKey.set(routeKey(key), route);
    }
    const refs: References = {
        routes: routesByKey, vehicleTypeId,
        hubs: new Map(hubs.map((hub) => [routeKey(hub.code), hub])),
        drivers: new Map(drivers.map((driver) => [driver.document, driver.id])),
        vehicles: new Map(vehicles.map((vehicle) => [vehicle.plate, vehicle])),
        inScopeOrderIds: new Set([...orders.values()].map((order) => order.orderId)),
    };
    for (const batch of chunk(eligible, HISTORY_BATCH_SIZE)) {
        const results = ctx.dryRun ? await promoteTripBatch(prisma, ctx, batch, refs) : await prisma.$transaction(async (tx) => {
            // Serializa a atribuição das sequências das pernas entre importações simultâneas.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(703919516)`;
            return promoteTripBatch(tx, ctx, batch, refs);
        }, { timeout: 60_000 });
        outcomes.push(...results);
        ctx.log(`viagens: ${outcomes.length}`);
    }
    return outcomes;
};
