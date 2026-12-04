import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@prisma/client';
import prisma from '../../../lib/prisma.js';
import { mdfeCargoAccessKeys } from '../../fiscal/external/parseFiscalXml.js';
import { normalizeCityName } from '../../selectedCity.js';
import { updateHistoryRows } from './bulkHistory.js';
import { HISTORY_BATCH_SIZE, legacyDate, legacyNumber, loadPromotedOrders } from './historySource.js';
import { orderCode } from './orderSource.js';
import { chunk, movementFrom, text } from './source.js';
import { legacyMdfeState, legacyTripStatus, legacyTripTypeReader, loadTripSources, type LegacyTrip, type LegacyTripType, type TripMdfe } from './tripSource.js';
import type { PromotionContext, PromotionHandler, PromotionOutcome } from './types.js';

const demandSelect = { origin: true, destination: true, sourceType: true, weight: true, volume: true, nfValue: true, createdAt: true } as const;
type Cargo = Prisma.DemandGetPayload<{ select: typeof demandSelect }>;
type Route = { origin: string; destination: string; label: string };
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
    const routeName = text(trip.data, 'rota') || text(trip.data, 'roteiro');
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
    protocol: true, authorizedAt: true, issuedAt: true, events: true, emitterCnpj: true,
} as const;
type ExternalMdfe = Prisma.ExternalFiscalDocumentGetPayload<{ select: typeof externalSelect }>;

function mdfeSourceState(source: TripMdfe, doc: ExternalMdfe | undefined) {
    if (doc?.status === 'CANCELLED') return 'C';
    if (doc?.status === 'CLOSED') return 'F';
    return legacyMdfeState(source.data);
}

function mdfeValues(manifestId: string, source: TripMdfe, doc: ExternalMdfe | undefined, tripDate: Date, emitterId: string | null) {
    const fiscalState = mdfeSourceState(source, doc);
    const events = Array.isArray(doc?.events) ? doc.events : [];
    const eventDate = (type: string) => {
        const event = events.find((value): value is Prisma.JsonObject => Boolean(value && typeof value === 'object' && !Array.isArray(value) && String(value.tpEvento) === type));
        return legacyDate(event?.at);
    };
    const series = legacyNumber(source.data.serie);
    const authorized = fiscalState === 'A' && doc?.protocol && doc.authorizedAt;
    const status = fiscalState === 'C' ? 'CANCELLED' : fiscalState === 'F' ? 'CLOSED' : authorized ? 'AUTHORIZED'
        : fiscalState === 'R' ? 'REJECTED' : fiscalState === 'E' || fiscalState === 'A' ? 'SENT' : 'DRAFT';
    const unloadUf = text(source.data, 'ufd').toUpperCase();
    return {
        manifestId, documentType: 'MDFE', fiscalEmitterId: emitterId, status,
        number: doc ? String(doc.number) : source.number,
        accessKey: doc?.accessKey ?? source.key,
        series: doc?.series ?? (series !== null && Number.isInteger(series) && series >= 0 && series <= 999 ? series : null),
        environment: doc?.environment ?? null,
        protocol: doc?.protocol ?? (text(source.data, 'protocolo') || null),
        authorizedAt: doc?.authorizedAt ?? null,
        closedAt: status === 'CLOSED' ? eventDate('110112') ?? legacyDate(source.data.dt_encerramento) : null,
        cancelledAt: status === 'CANCELLED' ? eventDate('110111') ?? legacyDate(source.data.dt_cancelamento) : null,
        createdAt: doc?.issuedAt ?? tripDate,
        unloadUf: /^[A-Z]{2}$/.test(unloadUf) ? unloadUf : null,
        statusReason: fiscalState === 'A' && !authorized ? 'Aguardando XML autorizado no arquivo fiscal do legado.' : null,
        rawResponse: {
            legacyRef: source.ref, status: text(source.data, 'status'), projectedStatus: status,
            externalAccessKey: doc?.accessKey ?? null, departureCity: text(source.data, 'cidade1'), unloadCity: text(source.data, 'cidade2'),
        },
    } satisfies Prisma.ManifestFiscalDocumentCreateManyInput;
}

const mdfeRef = (value: unknown) => value && typeof value === 'object' && 'legacyRef' in value && typeof value.legacyRef === 'string' ? value.legacyRef : null;

type TripItem = LegacyTrip & {
    orderIds: string[];
    missingOrders: number;
    tripType: LegacyTripType | undefined;
    hasOwnMdfe: boolean;
    coveringKeys: Map<string, string> | undefined;
};

type CoveringTrip = { startedAt: Date; documents: Array<{ accessKey: string; issuedAt: Date }> };

async function loadCoveringTrips(trips: LegacyTrip[], orderCodes: (trip: LegacyTrip) => string[], wantedOrders: Set<string>) {
    const candidates = trips.filter((trip) => !trip.cancelled && trip.startedAt && trip.mdfes.length &&
        orderCodes(trip).some((code) => wantedOrders.has(code)));
    const keys = [...new Set(candidates.flatMap((trip) => trip.mdfes.flatMap((doc) => doc.key ?? [])))];
    const refs = [...new Set(candidates.flatMap((trip) => trip.mdfes.flatMap((doc) => doc.externalRef ?? [])))];
    const byKey = new Map<string, CoveringTrip['documents'][number]>();
    const byRef = new Map<string, CoveringTrip['documents']>();
    for (const batch of chunk([...keys, ...refs], HISTORY_BATCH_SIZE)) {
        const docs = await prisma.externalFiscalDocument.findMany({
            where: {
                model: 'MDFE', status: { in: ['AUTHORIZED', 'CLOSED'] }, protocol: { not: null }, authorizedAt: { not: null },
                OR: [{ accessKey: { in: batch.filter((id) => !id.startsWith('mdfe:')) } }, { legacyRef: { in: batch.filter((id) => id.startsWith('mdfe:')) } }],
            },
            select: { accessKey: true, legacyRef: true, issuedAt: true },
        });
        for (const doc of docs) {
            if (byKey.has(doc.accessKey)) continue;
            byKey.set(doc.accessKey, doc);
            if (doc.legacyRef) {
                const matches = byRef.get(doc.legacyRef) ?? [];
                matches.push(doc);
                byRef.set(doc.legacyRef, matches);
            }
        }
    }
    const byOrder = new Map<string, CoveringTrip[]>();
    for (const trip of candidates) {
        const documents = trip.mdfes.flatMap((source) => {
            const state = legacyMdfeState(source.data);
            if (state === 'C' || state === 'R' || state === 'E') return [];
            if (source.key) return byKey.get(source.key) ?? [];
            return source.externalRef ? byRef.get(source.externalRef) ?? [] : [];
        });
        if (!documents.length) continue;
        for (const code of orderCodes(trip)) {
            if (!wantedOrders.has(code)) continue;
            const previous = byOrder.get(code) ?? [];
            previous.push({ startedAt: trip.startedAt!, documents });
            byOrder.set(code, previous);
        }
    }
    return byOrder;
}

function coveringMdfeCandidates(trips: CoveringTrip[] | undefined, departure: Date | null): string[] {
    if (!departure) return [];
    const keys = new Set<string>();
    let latest: Date | undefined;
    for (const trip of trips ?? []) {
        if (trip.startedAt >= departure) break;
        const documents = trip.documents.filter((doc) => doc.issuedAt <= departure);
        if (!documents.length) continue;
        if (latest && trip.startedAt > latest) keys.clear();
        latest = trip.startedAt;
        for (const doc of documents) keys.add(doc.accessKey);
    }
    return [...keys];
}

async function resolveCoverageByCargo(pending: Array<{ orderId: string; candidates: string[]; keys: Map<string, string> }>) {
    const fiscalKeys = new Map<string, Set<string>>();
    const cargoKeys = new Map<string, string[]>();
    for (const keys of chunk([...new Set(pending.flatMap(({ candidates }) => candidates))], HISTORY_BATCH_SIZE)) {
        const documents = await prisma.externalFiscalDocument.findMany({ where: { accessKey: { in: keys } }, select: { accessKey: true, xml: true } });
        for (const doc of documents) fiscalKeys.set(doc.accessKey, new Set(mdfeCargoAccessKeys(doc.xml)));
    }
    for (const ids of chunk([...new Set(pending.map(({ orderId }) => orderId))], HISTORY_BATCH_SIZE)) {
        const orders = await prisma.order.findMany({ where: { id: { in: ids } }, select: {
            id: true, invoicesRel: { select: { nfKey: true } },
            freightCalculations: { where: { documentType: 'CTE', status: 'CTE_AUTHORIZED' }, select: { cteAccessKey: true } },
        } });
        for (const order of orders) cargoKeys.set(order.id, [
            ...order.invoicesRel.flatMap(({ nfKey }) => nfKey || []),
            ...order.freightCalculations.flatMap(({ cteAccessKey }) => cteAccessKey || []),
        ]);
    }
    for (const entry of pending) {
        const matches = entry.candidates.filter((key) => cargoKeys.get(entry.orderId)?.some((cargo) => fiscalKeys.get(key)?.has(cargo)));
        if (matches.length === 1) entry.keys.set(entry.orderId, matches[0]);
    }
}
type References = {
    routes: Map<string, Route>;
    hubs: Map<string, TripHub>;
    drivers: Map<string, string>;
    vehicles: Map<string, { id: string; role: 'TRACTION' | 'TRAILER' }>;
    vehicleTypeId: string;
};

async function promoteTripBatch(db: Prisma.TransactionClient, ctx: PromotionContext, batch: TripItem[], refs: References): Promise<PromotionOutcome[]> {
    const outcomes: PromotionOutcome[] = [];
    const legacyRefs = batch.map((trip) => `legado:viagem:${trip.number}`);
    const orderIds = [...new Set(batch.flatMap((trip) => trip.orderIds))];
    const docRefs = batch.flatMap((trip) => trip.mdfes.flatMap((doc) => doc.externalRef ?? []));
    const docKeys = batch.flatMap((trip) => trip.mdfes.flatMap((doc) => doc.key ?? []));
    if (!ctx.dryRun) {
        await db.$queryRaw`SELECT id FROM "Manifest" WHERE "legacyRef" IN (${Prisma.join(legacyRefs)}) ORDER BY id FOR UPDATE`;
        await db.$queryRaw`SELECT d.id FROM "ManifestFiscalDocument" d JOIN "Manifest" m ON m.id = d."manifestId"
            WHERE m."legacyRef" IN (${Prisma.join(legacyRefs)}) ORDER BY d.id FOR UPDATE OF d`;
    }
    const [stored, related, sequences, external] = await Promise.all([
        db.manifest.findMany({ where: { legacyRef: { in: legacyRefs } }, include: {
            legs: { include: { order: { select: { demand: { select: demandSelect } } } } },
            driverAssignments: true, vehicleAssignments: true, fiscalClosureTask: { select: { id: true } }, fiscalDocuments: { where: { documentType: 'MDFE' } },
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
    const emitterRows = external.length ? await db.fiscalEmitter.findMany({
        where: { active: true, person: { document: { in: [...new Set(external.map((doc) => doc.emitterCnpj))] } } },
        select: { id: true, environment: true, person: { select: { document: true } } },
    }) : [];
    function emitterFor(document: ExternalMdfe | undefined) {
        if (!document) return null;
        const matches = emitterRows.filter((emitter) => emitter.environment === document.environment && emitter.person.document === document.emitterCnpj);
        return matches.length === 1 ? matches[0].id : null;
    }
    const manifests: Prisma.ManifestCreateManyInput[] = [];
    const changedManifests: Array<Prisma.ManifestCreateManyInput & { id: string }> = [];
    const legs: Prisma.OrderLegCreateManyInput[] = [];
    const changedLegs: Array<Prisma.OrderLegCreateManyInput & { id: string }> = [];
    const removedLegs: string[] = [];
    const travelingOrderIds = new Set<string>();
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
        const locallyClosed = existing && (existing.fiscalClosureTask ||
            (existing.legacyProjectedStatus && existing.status !== existing.legacyProjectedStatus && ['COMPLETED', 'CANCELLED'].includes(existing.status)) ||
            existing.fiscalDocuments.some((doc) => {
                if (doc.status !== 'CLOSED' && doc.status !== 'CANCELLED') return false;
                const raw = doc.rawResponse as { legacyRef?: string; status?: string; projectedStatus?: string } | null;
                if (!raw?.legacyRef) return true;
                return raw.projectedStatus ? raw.projectedStatus !== doc.status : raw.status === 'A' && doc.closedAt != null;
            }));
        if (locallyClosed) {
            outcomes.push({ entity: 'viagens', legacyKey: trip.rows[0].legacyKey, key, result: 'unchanged', detail: 'viagem ou MDF-e encerrado pelo TSM preservado' });
            continue;
        }
        const fiscalData = (source: TripMdfe) => (source.key ? externalByKey.get(source.key) : undefined) ?? externalByRef.get(source.externalRef);
        const status = legacyTripStatus(trip, ctx.now, trip.mdfes.map((source) => mdfeSourceState(source, fiscalData(source))), ctx.tripRefreshDays);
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
        const preservedLegs = existingLegs.filter((leg) => !wantedOrderIds.has(leg.orderId) &&
            (!trip.hasItemSnapshot || leg.order.demand.sourceType !== 'LEGACY'));
        const cargo = [...trip.orderIds.flatMap((id) => cargoByOrder.get(id) ?? []), ...preservedLegs.map((leg) => leg.order.demand)];
        const { origin, destination } = tripRoute(trip, cargo, refs.routes, refs.hubs, hubCode);
        const destinationHubs = destination.city && destination.state ? [...refs.hubs.values()].filter((hub) =>
            hub.state === destination.state && normalizeCityName(hub.city) === normalizeCityName(destination.city!)) : [];
        const destHub = refs.hubs.get(routeKey(destination.label)) ?? (destinationHubs.length === 1 ? destinationHubs[0] : undefined);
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
            legacyRef: key, vehicleTypeId: refs.vehicleTypeId, hubId, destHubId: destHub?.id ?? existing?.destHubId ?? null, driverId, notes, createdAt,
            status, legacyProjectedStatus: status,
            tripType: trip.tripType ?? 'TRANSFER', fiscalEmitterId: existing?.fiscalEmitterId ?? trip.mdfes.map((source) => emitterFor(fiscalData(source))).find(Boolean) ?? null,
            origin: origin.label || 'Origem não informada', originCity: origin.city, originState: origin.state, originCityIbgeCode: origin.ibge,
            destination: destination.label || 'Destino não informado', destinationCity: destination.city, destinationState: destination.state, destinationCityIbgeCode: destHub?.cityIbgeCode ?? destination.ibge,
            startedAt: trip.startedAt, arrivedAt: trip.arrivedAt, completedAt: status === 'COMPLETED' ? trip.arrivedAt : null,
            cancelledAt: status === 'CANCELLED' ? legacyDate(fields.dt_cancelamento) : null,
            kmSaida: legacyNumber(fields.km_saida), kmChegada: legacyNumber(fields.km_chegada),
            cargoInsuranceAverbacao: text(fields, 'nro_averbacao') || null,
            totalWeight: cargo.reduce((sum, order) => sum + order.weight, 0),
            totalVolume: cargo.reduce((sum, order) => sum + order.volume, 0),
            totalValue: cargo.reduce((sum, order) => sum + order.nfValue, 0),
        } satisfies Prisma.ManifestCreateManyInput;
        let changed = false;
        let missingXml = 0;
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
            if (!trip.hasItemSnapshot || leg.order.demand.sourceType !== 'LEGACY' || wantedOrderIds.has(leg.orderId)) continue;
            removedLegs.push(leg.id);
            changed = true;
        }
        for (const orderId of trip.orderIds) {
            if (status === 'IN_PROGRESS') travelingOrderIds.add(orderId);
            const storedLeg = existingLegByOrder.get(orderId);
            const sequence = storedLeg?.sequence ?? nextSequence.get(orderId) ?? 1;
            const leg = {
                manifestId, orderId, sequence, legType: trip.tripType === 'DELIVERY' ? 'ENTREGA' : 'TRANSFERENCIA', executedBy: 'LINK',
                originHubId: hubId, destHubId: values.destHubId, startedAt: trip.startedAt, completedAt: values.completedAt, createdAt,
                legacyCoveringMdfeKey: trip.coveringKeys?.get(orderId) ?? null,
            } satisfies Prisma.OrderLegCreateManyInput;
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
            const doc = fiscalData(source);
            const mapped = mdfeValues(manifestId, source, doc, createdAt, emitterFor(doc));
            if (mapped.status === 'SENT' && mapped.statusReason) missingXml++;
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
            missingXml ? `${missingXml} MDF-e aberto(s) sem XML autorizado` : '',
            !trip.startedAt ? 'saída não informada' : '',
            !trip.arrivedAt && status === 'COMPLETED' ? 'sem chegada registrada no Lonngren' : '',
            !trip.hasOwnMdfe && !trip.tripType ? 'tipo de viagem não identificado no Lonngren; importada como transferência' : '',
            trip.coveringKeys && trip.coveringKeys.size < trip.orderIds.length ? `${trip.orderIds.length - trip.coveringKeys.size} pedido(s) sem MDF-e de cobertura confirmado` : '',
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
    if (travelingOrderIds.size) await db.order.updateMany({
        where: { id: { in: [...travelingOrderIds] }, intakeMode: 'LEGADO', status: 'PENDING' },
        data: { status: 'IN_TRANSIT' },
    });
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
    const { trips, invalid, changedTrips, routes } = await loadTripSources(ctx.incremental?.changedSince);
    const from = movementFrom(ctx, 'viagens');
    const openOutsideWindow = ctx.incremental ? await prisma.manifest.findMany({
        where: { legacyRef: { startsWith: 'legado:viagem:' }, legacyProjectedStatus: 'IN_PROGRESS', startedAt: { lt: from } },
        select: { legacyRef: true },
    }) : [];
    const previouslyOpen = new Set(openOutsideWindow.map(({ legacyRef }) => legacyRef?.slice('legado:viagem:'.length)));
    const scopedTrips = ctx.incremental ? trips.filter((trip) => {
        const date = trip.startedAt ?? trip.arrivedAt;
        return changedTrips.has(trip.number) || previouslyOpen.has(trip.number) || Boolean(date && date >= from && date < ctx.until);
    }) : trips;
    const outcomes: PromotionOutcome[] = invalid.map(({ legacyKey }) => ({ entity: 'viagens', legacyKey, key: '', result: 'rejected', detail: 'viagem sem número' }));
    if (!scopedTrips.length) return outcomes;

    const routesByKey = new Map<string, Route>();
    for (const row of routes) {
        const route = { origin: text(row, 'origemx') || text(row, 'origem'), destination: text(row, 'destinox') || text(row, 'destino'), label: text(row, 'rota') };
        for (const key of [text(row, 'codigo'), route.label].filter(Boolean)) routesByKey.set(routeKey(key), route);
    }
    const readTripType = legacyTripTypeReader();
    const scoped = scopedTrips.map((trip) => ({ ...trip,
        tripType: readTripType(trip.data, routesByKey.get(routeKey(text(trip.data, 'rota') || text(trip.data, 'roteiro')))?.label),
        hasOwnMdfe: trip.mdfes.length > 0 || Boolean(legacyMdfeState({ status: trip.data.mdfesit })),
    }));
    const needsCoverage = scoped.filter((trip) => !trip.cancelled && trip.tripType && trip.tripType !== 'TRANSFER' && !trip.hasOwnMdfe);
    const sourcesForCteLookup = needsCoverage.length ? [...scoped, ...trips.filter((trip) => trip.mdfes.length)] : scoped;
    const missingCtes = [...new Set(sourcesForCteLookup.flatMap((trip) => trip.missingCteOrders))];
    const orderByCte = new Map<string, string>();
    for (const keys of chunk(missingCtes, HISTORY_BATCH_SIZE)) {
        const records = await prisma.legacyRecord.findMany({ where: { entity: 'ctes', legacyKey: { in: keys } }, select: { legacyKey: true, data: true } });
        for (const row of records) orderByCte.set(row.legacyKey, text((row.data ?? {}) as Record<string, unknown>, 'pedido'));
    }
    const documents = [...new Set(scopedTrips.map((trip) => trip.driverDocument).filter(Boolean))];
    const plates = [...new Set(scopedTrips.flatMap((trip) => [trip.tractionPlate, trip.trailerPlate]).filter(Boolean))];
    const [vehicleTypes, drivers, vehicles, hubs] = await Promise.all([
        prisma.vehicleType.findMany({ orderBy: [{ active: 'desc' }, { code: 'asc' }], select: { id: true, code: true } }),
        prisma.driver.findMany({ where: { document: { in: documents } }, select: { id: true, document: true } }),
        prisma.vehicleUnit.findMany({ where: { plate: { in: plates } }, select: { id: true, plate: true, role: true } }),
        prisma.hub.findMany({ select: { id: true, code: true, city: true, state: true, cityIbgeCode: true } }),
    ]);
    const typeByCode = new Map(vehicleTypes.map((type) => [type.code, type.id]));
    // Tipo de carga genérico do catálogo, ou Truck do seed quando não há categoria genérica.
    const vehicleTypeId = ['GENERICO', 'GENERIC', 'OUTROS', 'OUTRO', 'TRUCK'].map((code) => typeByCode.get(code)).find(Boolean) ?? vehicleTypes[0]?.id;
    const codesFor = (trip: LegacyTrip) => [...new Set([...trip.orderCodes, ...trip.missingCteOrders.flatMap((id) => orderByCte.get(id) || [])]
        .map((code) => orderCode(code) ?? code))];
    const orders = await loadPromotedOrders(ctx, [...new Set(scoped.flatMap(codesFor))]);
    const coverageTrips = new Set(needsCoverage.map((trip) => trip.number));
    const wantedOrders = new Set(needsCoverage.flatMap(codesFor).filter((code) => orders.has(code)));
    const covering = wantedOrders.size ? await loadCoveringTrips(trips, codesFor, wantedOrders) : new Map<string, CoveringTrip[]>();
    const eligible: TripItem[] = [];
    const ambiguousCoverage: Parameters<typeof resolveCoverageByCargo>[0] = [];
    for (const trip of scoped) {
        const codes = codesFor(trip);
        const orderIds = codes.flatMap((code) => orders.get(code)?.orderId ?? []);
        if (vehicleTypeId && (orderIds.length || ctx.incremental || !trip.hasOwnMdfe || legacyTripStatus(trip, ctx.now) === 'IN_PROGRESS')) {
            const coveringKeys = coverageTrips.has(trip.number) ? new Map<string, string>() : undefined;
            if (coveringKeys) for (const code of codes) {
                const orderId = orders.get(code)?.orderId;
                if (!orderId) continue;
                const candidates = coveringMdfeCandidates(covering.get(code), trip.startedAt);
                if (candidates.length === 1) coveringKeys.set(orderId, candidates[0]);
                else if (candidates.length > 1) ambiguousCoverage.push({ orderId, candidates, keys: coveringKeys });
            }
            eligible.push({ ...trip, orderIds, missingOrders: codes.length - orderIds.length, coveringKeys });
            continue;
        }
        const detail = vehicleTypeId ? 'viagem sem pedido promovido no recorte' : 'nenhum tipo de veículo cadastrado';
        for (const row of trip.rows) outcomes.push({ entity: 'viagens', legacyKey: row.legacyKey, key: `legado:viagem:${trip.number}`, result: 'rejected', detail });
    }
    if (!vehicleTypeId) return outcomes;
    if (ambiguousCoverage.length) await resolveCoverageByCargo(ambiguousCoverage);
    const refs: References = {
        routes: routesByKey, vehicleTypeId,
        hubs: new Map(hubs.map((hub) => [routeKey(hub.code), hub])),
        drivers: new Map(drivers.map((driver) => [driver.document, driver.id])),
        vehicles: new Map(vehicles.map((vehicle) => [vehicle.plate, vehicle])),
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
