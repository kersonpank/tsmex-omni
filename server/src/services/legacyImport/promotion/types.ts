/**
 * Tipos da promoção do arquivo do legado (LegacyRecord) para entidades reais do TSM.
 * Os cadastros preenchem lacunas pela chave natural. O histórico tem identidade própria e acompanha
 * as revisões do arquivo do legado.
 */
export type PromotionResult = 'created' | 'updated' | 'unchanged' | 'rejected';

/** Um item promovido (ou recusado) — uma linha do relatório. */
export interface PromotionOutcome {
    /** Nome da etapa (pessoas, clientes, tarifas…). */
    entity: string;
    group?: 'ctes' | 'minutas';
    /** Chave da linha no arquivo do legado (LegacyRecord.legacyKey). */
    legacyKey: string;
    /** Chave natural no TSM (CNPJ/CPF, placa, código da tabela…). */
    key: string;
    result: PromotionResult;
    detail?: string;
    /** Indicador da origem para o relatório, inclusive quando a linha é recusada. */
    ediConfigured?: boolean;
}

/** Linha do arquivo do legado, como a promoção a lê. */
export interface LegacySourceRow {
    id: string;
    legacyKey: string;
    data: Record<string, unknown>;
    updatedAt?: Date;
}

export interface PromotedOrder {
    orderId: string;
    demandId: string;
    accountId: string | null;
}

export interface PlannedAccountCompany {
    id: string;
    accountId: string;
    accountName: string;
    legalName: string;
    tradeName: string | null;
    city: string | null;
    state: string | null;
    isPrimary: boolean;
}

export interface PromotionOptions {
    dryRun: boolean;
    from?: string;
    hubMap?: Readonly<Record<string, string>>;
    log?: (message: string) => void;
    now?: Date;
    tripRefreshDays?: number;
    incremental?: { changedSince: Date; windows: Record<string, string> };
}

/**
 * Contexto compartilhado entre as etapas. No dry-run nada é gravado; os conjuntos `planned*` guardam
 * o que as etapas anteriores CRIARIAM, para a etapa seguinte não recusar a linha por dependência.
 */
export interface PromotionContext {
    dryRun: boolean;
    from: Date;
    until: Date;
    now: Date;
    tripRefreshDays: number;
    incremental?: PromotionOptions['incremental'];
    hubMap: Readonly<Record<string, string>>;
    plannedPersons: Set<string>;
    plannedAccounts: Set<string>;
    plannedDrivers: Set<string>;
    plannedVehicles: Set<string>;
    plannedAccountCompanies: Map<string, PlannedAccountCompany>;
    plannedClients: Map<string, string>;
    plannedOrders: Map<string, PromotedOrder>;
    maxLegacyOrderNumber: number;
    log: (message: string) => void;
}

export type PromotionHandler = (ctx: PromotionContext) => Promise<PromotionOutcome[]>;

export const DEFAULT_HUB_MAP: Readonly<Record<string, string>> = {
    GRU: 'SP-GRU', SP: 'SP-GRU', SP1: 'SP-GRU', MIN: 'SP-GRU',
    SMA: 'SM-MA', SM: 'SM-MA', SM1: 'SM-MA', SL: 'SLZ-MA', IZ: 'IMP-MA',
};

export function parseHubMap(value: string): Record<string, string> {
    const result: Record<string, string> = {};
    for (const pair of value.split(',')) {
        const match = /^([A-Z0-9-]+)\s*=\s*([A-Z0-9-]+)$/i.exec(pair.trim());
        if (!match) throw new Error('Mapa de hubs inválido. Use --hub-map EMPRESA=CODIGO-HUB,EMPRESA2=CODIGO-HUB.');
        const [, company, hub] = match.map((part) => part.toUpperCase());
        if (Object.hasOwn(result, company)) throw new Error(`Empresa ${company} repetida no mapa de hubs.`);
        result[company] = hub;
    }
    return result;
}

export function newContext(options: PromotionOptions): PromotionContext {
    const fromText = options.from ?? '2023-01-01';
    const from = new Date(`${fromText}T00:00:00-03:00`);
    const now = options.now ?? new Date();
    const tripRefreshDays = options.tripRefreshDays ?? Number(process.env.LEGADO_TRIP_OPEN_DAYS || 30);
    if (!Number.isInteger(tripRefreshDays) || tripRefreshDays < 0) throw new Error('A janela de viagens abertas deve ser um inteiro não negativo.');
    const until = options.incremental ? new Date(Math.max(+now + 86_400_000, +new Date('2027-01-01T00:00:00-03:00'))) : new Date('2027-01-01T00:00:00-03:00');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromText) || !Number.isFinite(from.getTime()) || from.toISOString().slice(0, 10) !== fromText || from >= until) {
        throw new Error('Data inicial inválida. Use --from AAAA-MM-DD anterior a 2027-01-01.');
    }
    return {
        dryRun: options.dryRun,
        from,
        until,
        now,
        tripRefreshDays,
        incremental: options.incremental,
        hubMap: options.hubMap ?? DEFAULT_HUB_MAP,
        plannedPersons: new Set(),
        plannedAccounts: new Set(),
        plannedDrivers: new Set(),
        plannedVehicles: new Set(),
        plannedAccountCompanies: new Map(),
        plannedClients: new Map(),
        plannedOrders: new Map(),
        maxLegacyOrderNumber: 0,
        log: options.log ?? (() => undefined),
    };
}
