import { normalizePlate } from '../../vehicleUnitRules.js';
import { paddedDocumentDigits } from './documents.js';
import { legacyDate } from './historySource.js';
import { loadLegacyRows, text } from './source.js';
import type { ManifestStatus, ManifestTripType } from '@prisma/client';
import type { LegacySourceRow } from './types.js';

type Data = Record<string, unknown>;

function records(value: unknown): Data[] {
    return Array.isArray(value) ? value.filter((item): item is Data => Boolean(item && typeof item === 'object' && !Array.isArray(item))) : [];
}

export interface TripMdfe {
    ref: string;
    externalRef: string | null;
    number: string | null;
    key: string | null;
    data: Data;
}

const mdfeNumber = (data: Data) => text(data, 'manifesto') || text(data, 'numero');
const mdfeKey = (data: Data) => /^\d{44}$/.test(text(data, 'chave')) ? text(data, 'chave') : null;

function tripMdfes(baseRows: LegacySourceRow[], details: Data[]): TripMdfe[] {
    const results: TripMdfe[] = [];
    const baseDocs = baseRows.map((row) => ({
        manifesto: row.data.manifesto ?? (legacyMdfeState({ status: row.data.mdfesit }) ? row.legacyKey.split('|')[1] : undefined),
        status: row.data.mdfesit, chave: row.data.chave,
    }));
    for (const data of [...details, ...baseDocs]) {
        const id = text(data, 'manifid');
        const number = mdfeNumber(data);
        const key = mdfeKey(data);
        const externalRef = id && id !== '0' ? `mdfe:${id}` : null;
        const ref = externalRef ?? (key ? `chave:${key}` : number && number !== '0' ? `manifesto:${number}` : null);
        if (!ref) continue;
        const duplicate = results.find((doc) => doc.ref === ref || Boolean(key && key === doc.key) ||
            Boolean(!externalRef && number && (number === doc.number || `mdfe:${number}` === doc.externalRef)));
        if (duplicate) {
            duplicate.key ??= key;
            for (const [field, value] of Object.entries(data)) if (!text(duplicate.data, field) && value != null) duplicate.data[field] = value;
        } else {
            results.push({ ref, externalRef, number: number && number !== '0' ? number : null, key, data: { ...data } });
        }
    }
    return results;
}

export interface LegacyTrip {
    number: string;
    rows: LegacySourceRow[];
    data: Data;
    cancelled: boolean;
    startedAt: Date | null;
    arrivedAt: Date | null;
    tractionPlate: string;
    trailerPlate: string;
    driverDocument: string;
    hasItemSnapshot: boolean;
    orderCodes: string[];
    missingCteOrders: string[];
    mdfes: TripMdfe[];
}

function tripPartKey(row: LegacySourceRow): string {
    return text(row.data, 'viagem_numero') || text(row.data, 'viagem') || row.legacyKey.split('|')[0];
}

function groupDetails(rows: LegacySourceRow[]): Map<string, Data[]> {
    const groups = new Map<string, Data[]>();
    for (const row of rows) {
        const key = tripPartKey(row);
        const group = groups.get(key) ?? [];
        group.push(row.data);
        groups.set(key, group);
    }
    return groups;
}

export async function loadTripSources(changedSince?: Date) {
    const [travel, cancelledTravel, capas, items, mdfes, routes] = await Promise.all([
        loadLegacyRows('viagens'), loadLegacyRows('viagens_canceladas'), loadLegacyRows('viagem_capa'),
        loadLegacyRows('viagem_itens'), loadLegacyRows('viagem_mdfes'), loadLegacyRows('rotas'),
    ]);
    const invalid: LegacySourceRow[] = [];
    const groups = new Map<string, { rows: LegacySourceRow[]; cancelled: boolean }>();
    for (const [rows, cancelled] of [[cancelledTravel, true], [travel, false]] as const) {
        for (const row of rows) {
            const number = text(row.data, 'numero') || row.legacyKey.split('|')[0];
            if (!number || number === '0') { invalid.push(row); continue; }
            const group = groups.get(number) ?? { rows: [], cancelled };
            group.rows.push(row);
            groups.set(number, group);
        }
    }

    const byCapa = groupDetails(capas);
    const byItems = groupDetails(items);
    const byMdfe = groupDetails(mdfes);
    const changedTrips = new Set<string>();
    if (changedSince) {
        for (const row of [...travel, ...cancelledTravel]) {
            if (row.updatedAt && row.updatedAt >= changedSince) changedTrips.add(text(row.data, 'numero') || row.legacyKey.split('|')[0]);
        }
        for (const row of [...capas, ...items, ...mdfes]) {
            if (row.updatedAt && row.updatedAt >= changedSince) changedTrips.add(tripPartKey(row));
        }
    }
    const trips: LegacyTrip[] = [];
    for (const [number, { rows, cancelled }] of groups) {
        const data: Data = {};
        for (const part of [...(byCapa.get(number) ?? []), ...rows.map((row) => row.data)]) {
            for (const [key, value] of Object.entries(part)) {
                if (data[key] == null && value != null && value !== '') data[key] = value;
            }
        }
        const details = byItems.get(number) ?? [];
        const itemDetails = details.filter((item) => Array.isArray(item.ctes) || Array.isArray(item.notas));
        const capaItems = data.itens && typeof data.itens === 'object' && !Array.isArray(data.itens) ? data.itens as Data : {};
        const snapshot = itemDetails.length ? itemDetails : [capaItems];
        const ctes = snapshot.flatMap((item) => records(item.ctes));
        const notes = snapshot.flatMap((item) => records(item.notas));
        const flatItems = itemDetails.length ? [] : records(data.itens);
        trips.push({
            number, rows, data, cancelled: cancelled || /^C(?:ANCELAD[OA])?$/i.test(text(data, 'status')),
            startedAt: legacyDate(data.dt_saida, data.hr_saida) ?? legacyDate(data.dtsaida, data.hrsaida),
            arrivedAt: legacyDate(data.dt_chegada, data.hr_chegada) ?? legacyDate(data.dt_chegada) ??
                legacyDate(data.dtchegada, data.hrchegada) ?? legacyDate(data.dtchegada),
            tractionPlate: normalizePlate(text(data, 'veiculo')),
            trailerPlate: normalizePlate(text(data, 'carreta')),
            driverDocument: paddedDocumentDigits(data.mt_documento, '2'),
            hasItemSnapshot: itemDetails.length > 0 || Array.isArray(capaItems.ctes) || Array.isArray(capaItems.notas) ||
                flatItems.some((item) => text(item, 'pedido') || text(item, 'sequencial')),
            orderCodes: [...new Set([...notes, ...ctes, ...flatItems].map((item) => text(item, 'pedido')).filter(Boolean))],
            missingCteOrders: [...ctes, ...flatItems].filter((item) => !text(item, 'pedido')).map((item) => text(item, 'sequencial')).filter(Boolean),
            mdfes: tripMdfes(rows, [...(byMdfe.get(number) ?? []), ...details].flatMap((item) => Array.isArray(item.manifestos) ? records(item.manifestos) : [item].filter((row) => text(row, 'manifid') || mdfeKey(row)))),
        });
    }
    trips.sort((a, b) => (a.startedAt?.getTime() ?? 0) - (b.startedAt?.getTime() ?? 0) || a.number.localeCompare(b.number, 'en', { numeric: true }));
    return { trips, invalid, changedTrips, routes: routes.map((row) => row.data) };
}

export type LegacyTripType = Exclude<ManifestTripType, 'REGIONAL_DISTRIBUTION'>;
type TripTypeMap = Map<string, LegacyTripType>;
const typeKey = (value: string) => value.normalize('NFD').replace(/\p{Diacritic}/gu, '').trim().toUpperCase();

export function legacyTripTypeReader(raw = process.env.LEGADO_TRIP_TYPE_MAP) {
    const configured = JSON.parse(raw || '{}') as Record<string, Record<string, LegacyTripType>>;
    const read = (field: string): TripTypeMap => new Map(Object.entries(configured[field] ?? {}).map(([key, value]) => {
        if (!['TRANSFER', 'DELIVERY', 'TRANSFER_DELIVERY'].includes(value)) throw new Error(`Tipo de viagem inválido em LEGADO_TRIP_TYPE_MAP (${field}).`);
        return [typeKey(key), value];
    }));
    const fields = read('coleta_entrega');
    const routes = read('rota');
    return (data: Data, routeLabel = ''): LegacyTripType | undefined => {
        const mode = typeKey(text(data, 'coleta_entrega'));
        const route = typeKey(text(data, 'rota') || text(data, 'roteiro'));
        const routeName = typeKey(routeLabel);
        const explicit: Record<string, LegacyTripType> = {
            ENTREGA: 'DELIVERY', DELIVERY: 'DELIVERY', TRANSFERENCIA: 'TRANSFER', TRANSFER: 'TRANSFER',
            'TRANSFERENCIA E ENTREGA': 'TRANSFER_DELIVERY', TRANSFER_DELIVERY: 'TRANSFER_DELIVERY',
        };
        const deliveryRoute = [route, routeName].some((name) => /\bENTREGAS?\b/.test(name)) ? 'DELIVERY' : undefined;
        return fields.get(mode) ?? (Object.hasOwn(explicit, mode) ? explicit[mode] : undefined) ?? routes.get(route) ?? routes.get(routeName) ?? deliveryRoute;
    };
}

export function legacyMdfeState(data: Data): 'A' | 'F' | 'C' | 'R' | 'E' | '' {
    const status = text(data, 'status').toUpperCase();
    if (/^A(?:UTORIZAD[OA])?$/.test(status)) return 'A';
    if (/^F(?:INALIZAD[OA])?$|^ENCERRAD[OA]$/.test(status)) return 'F';
    if (/^C(?:ANCELAD[OA])?$/.test(status)) return 'C';
    if (status === 'R' || status === 'E') return status;
    return '';
}

export function legacyTripStatus(trip: LegacyTrip, now: Date, fiscalStates = trip.mdfes.map(({ data }) => legacyMdfeState(data)), refreshDays = 30): ManifestStatus {
    if (trip.cancelled) return 'CANCELLED';
    if (!fiscalStates.some(Boolean)) fiscalStates = [legacyMdfeState({ status: trip.data.mdfesit })];
    if (fiscalStates.includes('A')) return 'IN_PROGRESS';
    if (fiscalStates.includes('F')) return 'COMPLETED';
    if (fiscalStates.includes('C')) return 'CANCELLED';
    const localDay = (date: Date) => Math.floor((+date - 3 * 3_600_000) / 86_400_000);
    if (!trip.arrivedAt && trip.startedAt && trip.startedAt <= now && localDay(now) - localDay(trip.startedAt) <= refreshDays) return 'IN_PROGRESS';
    return 'COMPLETED';
}
