import axios from 'axios';
import type {
    AnttFloor,
    NfSpecies,
    VehicleUnit,
    Demand,
    CreateDemandRequest,
    CreateIntakeDemandRequest,
    CreateIntakeFromNfeKeyRequest,
    CreateCollectionRequestPayload,
    CollectionRequest,
    ConfirmIntakeArrivalRequest,
    ResolveIntakeByNfeKeyResult,
    ResolveIntakeClientResult,
    QuoteDemandRequest,
    UpdateStatusRequest,
    Manifest,
    ManifestStop,
    ManifestFreightAgreement,
    TripPriceEstimate,
    ManifestReadiness,
    TripCompositionDefaults,
    TripCompositionSuggestion,
    DeliveryProgress,
    ArrivalMarkInput,
    ArrivalSummary,
    CreateManifestRequest,
    Hub,
    Link,
    Driver,
    CiotEmissionJob,
    CiotTipoViagemSuggestion,
    EmitCiotRequest,
    VehicleType,
    Client,
    Person,
    PersonContact,
    CreatePersonRequest,
    UpdatePersonRequest,
    PricingTable,
    PricingRoute,
    PricingCalculateRequest,
    PricingCalculateResponse,
    OrderFreightCalculation,
    CteAverbacao,
    OrderPackage,
    CtePreflightResult,
    FiscalAcbrDiagnostics,
    FiscalEmitter,
    FiscalEmitterReadiness,
    OrderSequenceConfig,
    OperationSettings,
    ApiResponse,
    PaginatedResponse,
    OperationsSummaryData,
    VisualBranding,
    BrandingForDocuments,
    OrderListItem,
    OrderAggregateSummary,
    OrderResolveResponse,
    HubCargoBucket,
    HubCargoCapabilities,
    HubCargoItem,
    HubCargoResolution,
    HubCargoSummary,
    HubExceptionList,
    ConsolidationQueueGroup,
    HubCoverageEntry,
    CoverageFeeUnit,
    FreightSuggestion,
    CteCancelEligibility,
    CteCancelResult,
    FreightQueueItem,
    FreightBreakdownValues,
    FreightDocType,
    CustomerCreditStatus,
    CustomerTerms,
} from '../types/index';

// URL relativa: em dev o Vite faz proxy de `/api` → backend (vite.config); em produção o nginx repassa `/api`.
const API_URL = '/api';

/** Evita JSON.parse em corpo HTML (ex.: 502 do nginx) que dispara "Unexpected token '<'". */
function parseApiResponseBody(data: unknown): unknown {
    if (data == null) return data;
    if (typeof data !== 'string') return data;
    const t = data.trim();
    if (!t) return {};
    if (t.startsWith('<')) {
        return {
            error: 'O servidor retornou HTML em vez de JSON (possível falha de proxy ou manutenção).',
        };
    }
    try {
        return JSON.parse(t) as unknown;
    } catch {
        return { error: 'Resposta do servidor não pôde ser interpretada como JSON.' };
    }
}

export const api = axios.create({
    baseURL: API_URL,
    headers: {
        'Content-Type': 'application/json',
    },
    timeout: 30000, // 30 segundos de timeout
    transformResponse: [parseApiResponseBody],
});

/** Mensagem legível para UI: distingue falha de rede/CORS de erro HTTP com corpo JSON. */
export function formatApiError(error: unknown): string {
    if (axios.isAxiosError(error)) {
        if (error.code === 'ECONNABORTED') {
            return 'Tempo esgotado ao contatar a API. Verifique se o servidor está respondendo.';
        }
        if (!error.response) {
            return 'Não foi possível contatar a API (rede, CORS ou servidor parado). Em desenvolvimento: suba o backend (ex. porta 3002), use o front pelo Vite (porta 3000) e confira CORS_ORIGIN no servidor.';
        }
        const data = error.response.data as { error?: string; message?: string } | undefined;
        if (data && typeof data === 'object') {
            if (typeof data.error === 'string') return data.error;
            if (typeof data.message === 'string') return data.message;
        }
        return error.message || 'Erro na requisição';
    }
    if (error instanceof Error) return error.message;
    return String(error);
}

// Interceptor para log de erros (inclui corpo da resposta para diagnóstico)
api.interceptors.response.use(
    (response) => response,
    (error) => {
        const apiError = error.response?.data?.error ?? error.response?.data?.message;
        console.error('[API Error]', {
            url: error.config?.url,
            method: error.config?.method,
            status: error.response?.status,
            message: error.message,
            apiError,
            responseData: error.response?.data,
            baseURL: API_URL,
        });
        return Promise.reject(error);
    }
);

// Request interceptor to add token
api.interceptors.request.use((config) => {
    const token = localStorage.getItem('token');
    if (token) {
        config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
});

// Response interceptor to handle errors
api.interceptors.response.use(
    (response) => response,
    (error) => {
        if (error.response?.status === 401) {
            localStorage.removeItem('token');
            localStorage.removeItem('user');
            window.location.href = '/#/login';
        }
        return Promise.reject(error);
    }
);

// ========== BRANDING / IDENTIDADE VISUAL ==========

export const brandingApi = {
    get: async () => {
        const response = await api.get<ApiResponse<VisualBranding>>('/settings/branding');
        return response.data;
    },
    patch: async (data: Partial<VisualBranding>) => {
        const response = await api.patch<ApiResponse<VisualBranding>>('/settings/branding', data);
        return response.data;
    },
};

// ========== FISCAL EMITTERS ==========

export const fiscalEmittersApi = {
    list: async (params?: { hubId?: string }) => {
        const response = await api.get<ApiResponse<FiscalEmitter[]>>('/fiscal-emitters', { params });
        return response.data;
    },

    getById: async (id: string) => {
        const response = await api.get<ApiResponse<FiscalEmitter>>(`/fiscal-emitters/${id}`);
        return response.data;
    },

    create: async (data: Partial<FiscalEmitter> & { personId: string }) => {
        const response = await api.post<ApiResponse<FiscalEmitter>>('/fiscal-emitters', data);
        return response.data;
    },

    update: async (id: string, data: Partial<FiscalEmitter>) => {
        const response = await api.patch<ApiResponse<FiscalEmitter>>(`/fiscal-emitters/${id}`, data);
        return response.data;
    },

    uploadCertificate: async (id: string, data: {
        file: string;
        filename: string;
        mimeType?: string;
        password: string;
        expiresAt?: string | null;
    }) => {
        const response = await api.post<ApiResponse<FiscalEmitter>>(`/fiscal-emitters/${id}/certificate`, data);
        return response.data;
    },

    certificateDownloadLink: async (id: string) => {
        const response = await api.get<ApiResponse<{ downloadUrl: string; filename: string; expiresInSeconds: number }>>(
            `/fiscal-emitters/${id}/certificate-download`,
        );
        return response.data;
    },

    readiness: async (id: string) => {
        const response = await api.get<ApiResponse<FiscalEmitterReadiness>>(`/fiscal-emitters/${id}/readiness`);
        return response.data;
    },

    acbrDiagnostics: async () => {
        const response = await api.get<ApiResponse<FiscalAcbrDiagnostics>>('/fiscal-emitters/acbr-diagnostics');
        return response.data;
    },

    efreteStatus: async (environment?: 'homologacao' | 'producao') => {
        const response = await api.get<ApiResponse<{ configured: boolean; environment: 'homologacao' | 'producao'; integratorCnpjMasked: string | null; integratorPersonReady: boolean }>>(
            '/fiscal-emitters/efrete-status',
            { params: environment ? { environment } : undefined },
        );
        return response.data;
    },
};

// ========== NUMERAÇÃO DE PEDIDOS ==========

export const orderSequenceApi = {
    get: async () => {
        const response = await api.get<ApiResponse<OrderSequenceConfig>>('/settings/order-sequence');
        return response.data;
    },
    update: async (lastNumber: number) => {
        const response = await api.patch<ApiResponse<OrderSequenceConfig>>('/settings/order-sequence', { lastNumber });
        return response.data;
    },
};

// ========== CONFIGURAÇÕES DA OPERAÇÃO ==========

export const operationSettingsApi = {
    get: async () => {
        const response = await api.get<ApiResponse<OperationSettings>>('/settings/operation');
        return response.data;
    },
    update: async (manualOrderStatusRoles: OperationSettings['manualOrderStatusRoles']) => {
        const response = await api.patch<ApiResponse<OperationSettings>>('/settings/operation', { manualOrderStatusRoles });
        return response.data;
    },
};

/** Distribuição DF-e (ACBr) — uso administrativo / torre. */
export const fiscalDistribuicaoApi = {
    /** Espelha o schema Zod de `server/src/routes/fiscalDistribuicao.ts` (`solicitarSchema`). */
    solicitar: async (body: {
        cpf_cnpj: string;
        ambiente: 'homologacao' | 'producao';
        tipo_consulta: 'dist-nsu' | 'cons-nsu' | 'cons-chave';
        cons_chave?: string;
        dist_nsu?: number;
        cons_nsu?: number;
    }) => {
        const response = await api.post<ApiResponse<{ ultimo_nsu?: number }>>('/fiscal/distribuicao-nfe/solicitar', body);
        return response.data;
    },
    documentos: async (params?: { cpfCnpj?: string; ambiente?: string; limit?: number }) => {
        const response = await api.get<ApiResponse<unknown[]>>('/fiscal/distribuicao-nfe/documentos', { params });
        return response.data;
    },
    /** Força uma varredura agora (fora do agendamento 2x/dia) — enfileira, não é síncrono. */
    syncNow: async (fiscalEmitterId: string) => {
        const response = await api.post<ApiResponse<{ jobId: string }>>(
            `/fiscal/distribuicao-nfe/emitters/${fiscalEmitterId}/sync-now`,
        );
        return response.data;
    },
    /** Seed manual do NSU inicial — só usar quando o valor vier de outra fonte confiável (ex.: painel ACBr/SEFAZ). */
    bootstrapNsu: async (fiscalEmitterId: string, nsu: string) => {
        const response = await api.post<ApiResponse<{ fiscalEmitterId: string; cpfCnpj: string; ambiente: string; ultimoNsu: string }>>(
            `/fiscal/distribuicao-nfe/emitters/${fiscalEmitterId}/bootstrap-nsu`,
            { nsu },
        );
        return response.data;
    },
};

// ========== DASHBOARD API ==========

export const dashboardApi = {
    getOperationsSummary: async () => {
        const response = await api.get<ApiResponse<OperationsSummaryData>>('/dashboard/operations-summary');
        return response.data;
    },
    /** Frete emitido (CT-e/DC-e/minuta) ainda sem fatura: contagem, valor e dias do mais antigo. */
    getUnbilledFreight: async () => {
        const response = await api.get<ApiResponse<UnbilledFreightSummary>>('/dashboard/unbilled-freight');
        return response.data;
    },
};

export interface UnbilledFreightSummary {
    count: number;
    totalAmount: number;
    oldestAt: string | null;
    oldestDays: number;
}

// ========== DEMANDS API ==========

export const demandsApi = {
    list: async (params?: {
        status?: string;
        clientId?: string;
        destination?: string;
        intentType?: 'QUOTE_ONLY' | 'COLLECT' | 'DROP_AT_HUB';
        limit?: number;
        offset?: number;
    }) => {
        const response = await api.get<PaginatedResponse<Demand>>('/demands', { params });
        return response.data;
    },

    getById: async (id: string) => {
        const response = await api.get<ApiResponse<Demand>>(`/demands/${id}`);
        return response.data;
    },

    getPending: async (destination?: string) => {
        const response = await api.get<ApiResponse<Demand[]>>('/demands/pending', {
            params: destination ? { destination } : undefined,
        });
        return response.data;
    },

    create: async (data: CreateDemandRequest) => {
        const response = await api.post<ApiResponse<Demand>>('/demands', data);
        return response.data;
    },

    createBatch: async (demands: CreateDemandRequest[], clientId?: string) => {
        const response = await api.post<ApiResponse<Demand[]>>('/demands/batch', {
            demands,
            clientId,
        });
        return response.data;
    },

    quote: async (id: string, data: QuoteDemandRequest) => {
        const response = await api.patch<ApiResponse<Demand>>(`/demands/${id}/quote`, data);
        return response.data;
    },

    updateStatus: async (id: string, data: UpdateStatusRequest) => {
        const response = await api.patch<ApiResponse<Demand>>(`/demands/${id}/status`, data);
        return response.data;
    },

    getEvents: async (id: string) => {
        const response = await api.get<ApiResponse<Demand['events']>>(`/demands/${id}/events`);
        return response.data;
    },
};

// ========== INTAKE DEMANDS API (PR002) ==========

export const intakeDemandsApi = {
    list: async (params?: {
        status?: string;
        expectedHubId?: string;
        q?: string;
        onlyUnassignedHub?: boolean;
        limit?: number;
        offset?: number;
    }) => {
        const response = await api.get<PaginatedResponse<Demand>>('/intake/demands', { params });
        return response.data;
    },

    getById: async (id: string) => {
        const response = await api.get<ApiResponse<Demand>>(`/intake/demands/${id}`);
        return response.data;
    },

    getLocalNfeData: async (id: string) => {
        const response = await api.get<ApiResponse<{
            status: 'available' | 'pending' | 'invalid';
            needsCollection?: boolean;
            source?: 'demand' | 'distribution_storage';
            cargo?: Record<string, unknown>;
            reason?: string;
            /** Remetente/destinatário já normalizados (cidade por IBGE) pelo backend. */
            parties?: { remetente: Person | null; destinatario: Person | null };
            /** De onde vieram as partes: XML da NF-e, ou (sem XML) o CNPJ emitente da chave pelo cadastro público. */
            partiesSource?: 'nfe_xml' | 'public_cnpj';
        }>>(`/intake/demands/${id}/nfe-data`);
        return response.data;
    },

    /** Fallback do balcão: anexa o XML da NF-e; devolve o mesmo payload de `getLocalNfeData`. */
    attachNfeXml: async (id: string, xml: string) => {
        const response = await api.post<Awaited<ReturnType<typeof intakeDemandsApi.getLocalNfeData>>>(`/intake/demands/${id}/nfe-xml`, { xml });
        return response.data;
    },

    create: async (data: CreateIntakeDemandRequest) => {
        const response = await api.post<ApiResponse<Demand>>('/intake/demands', data);
        return response.data;
    },

    createFromNfeKey: async (data: CreateIntakeFromNfeKeyRequest) => {
        const response = await api.post<ApiResponse<Demand>>('/intake/demands/from-nfe-key', data);
        return response.data;
    },

    requestCollection: async (data: CreateCollectionRequestPayload) => {
        const response = await api.post<ApiResponse<Demand> & { attached: number; created: number; message?: string }>('/intake/demands/collection-request', data);
        return response.data;
    },

    /** Anexa a coleta a uma NF que já aguarda chegada (nunca duplica a entrada). */
    attachCollection: async (id: string, data: CreateCollectionRequestPayload) => {
        const response = await api.post<ApiResponse<Demand>>('/intake/demands/' + id + '/collection-request', data);
        return response.data;
    },

    cancelCollection: async (id: string, reason: string) => {
        const response = await api.post<ApiResponse<Demand>>('/intake/demands/' + id + '/cancel-collection', { reason });
        return response.data;
    },

    getLastCollectionAddresses: async (senderPersonId: string) => {
        const response = await api.get<ApiResponse<CollectionRequest['address'][]>>('/intake/demands/last-collection-addresses', {
            params: { senderPersonId },
        });
        return response.data;
    },

    lookupNfeCargo: async (chave: string) => {
        const response = await api.post<ApiResponse<{
            found: boolean;
            cargo?: {
                goodsDescription?: string;
                units?: number;
                weightKg?: number;
                nfValue?: number;
            };
            parties?: {
                remetente: Person | null;
                destinatario: Person | null;
            };
        }>>('/intake/demands/lookup-nfe-cargo', { chave });
        return response.data;
    },

    lookupByNfeKey: async (chave: string) => {
        const response = await api.post<ApiResponse<{ matches: Demand[] }>>('/intake/demands/lookup-by-key', {
            chave,
        });
        return response.data;
    },

    resolveByNfeKey: async (chave: string) => {
        const response = await api.post<ApiResponse<ResolveIntakeByNfeKeyResult>>(
            '/intake/demands/resolve-by-key',
            { chave },
        );
        return response.data;
    },

    resolveClientByDocument: async (document: string) => {
        const response = await api.post<ApiResponse<ResolveIntakeClientResult>>(
            '/intake/demands/resolve-client-by-document',
            { document },
        );
        return response.data;
    },

    confirmArrival: async (id: string, body: ConfirmIntakeArrivalRequest) => {
        const response = await api.post<ApiResponse<{ demand: Demand; order: unknown }>>(
            `/intake/demands/${id}/confirm-arrival`,
            body,
        );
        return response.data;
    },
};

// ========== NF-E DISTRIBUIÇÃO (varredura automática de NSU) — TRIAGEM API ==========

export interface NfeDistribuicaoTriagemCargoData {
    emitente: { cnpj: string; razaoSocial: string; municipio?: string; uf?: string; ie?: string };
    destinatario: { cnpj: string; razaoSocial: string; ie?: string };
    /** Ausente quando o XML não declara transportador (frete próprio/sem transportador formal). */
    transportador?: { cnpj: string; razaoSocial: string; ie?: string };
    produtos: Array<{ descricao: string; ncm: string; quantidade: number; valorUnitario: number; valorTotal: number }>;
    pesoBruto?: number;
    pesoLiquido?: number;
    quantidadeVolumes?: number;
    valorTotalNota: number;
}

export interface NfeDistribuicaoTriagemDocumento {
    id: string;
    accessKey: string;
    cnpjEmitente: string;
    tipo: string;
    status: string;
    resumoRaw: Record<string, unknown>;
    createdAt: string;
    /** Só presente quando o XML completo já foi baixado (`tipo: 'NFE_PROC'`) — `null`/ausente cai no placeholder de sempre. */
    cargoData?: NfeDistribuicaoTriagemCargoData | null;
}

export const nfeDistribuicaoTriagemApi = {
    list: async (params?: { hubId?: string }) => {
        const response = await api.get<ApiResponse<NfeDistribuicaoTriagemDocumento[]>>(
            '/fiscal/distribuicao-nfe/triagem',
            { params },
        );
        return response.data;
    },

    converter: async (id: string, clientId?: string) => {
        const response = await api.post<ApiResponse<{ demand: Demand }>>(
            `/fiscal/distribuicao-nfe/triagem/${id}/converter`,
            clientId ? { clientId } : {},
        );
        return response.data;
    },

    descartar: async (id: string) => {
        const response = await api.post<ApiResponse<null>>(`/fiscal/distribuicao-nfe/triagem/${id}/descartar`);
        return response.data;
    },
};

/** Visão ADMIN do pipeline inteiro (todos os status) — não confundir com a triagem acima. */
export interface NfeDistribuicaoMonitorDocumento {
    id: string;
    accessKey: string;
    cnpjEmitente: string;
    tipo: string;
    status: string;
    lastError?: string | null;
    convertedDemand?: { id: string; status: string; orderNumber?: number; order?: { id: string } | null } | null;
    discardedAt?: string | null;
    fiscalEmitter: { displayName: string | null; hub: { code: string; name: string } | null };
    createdAt: string;
}

/** Detalhe de um documento (`GET /monitor/:id/detalhe`) — inclui `cargoData`, ausente na listagem. */
export interface NfeDistribuicaoMonitorDetalhe extends NfeDistribuicaoMonitorDocumento {
    cargoData?: NfeDistribuicaoTriagemCargoData | null;
}

export const nfeDistribuicaoMonitorApi = {
    list: async (params?: { status?: string; fiscalEmitterId?: string; cnpjEmitente?: string }) => {
        const response = await api.get<ApiResponse<{ documentos: NfeDistribuicaoMonitorDocumento[]; counts: Record<string, number> }>>(
            '/fiscal/distribuicao-nfe/monitor',
            { params },
        );
        return response.data;
    },

    detail: async (id: string) => {
        const response = await api.get<ApiResponse<NfeDistribuicaoMonitorDetalhe>>(
            `/fiscal/distribuicao-nfe/monitor/${id}/detalhe`,
        );
        return response.data;
    },
};

/**
 * NFs/Declarações adicionadas manualmente a um pedido (OrderInvoice) — estágio diferente do
 * NfeDistribuicaoMonitorDocumento acima (não tem FK entre os dois modelos): aqui a carga já é
 * um Pedido confirmado, não um radar aguardando triagem. Usado só pra unificar a visão na tela
 * de menu "NF-e" (coluna Origem), sem misturar as ações de cada um.
 */
export interface OrderInvoiceWithOrder {
    id: string;
    type: 'NFE' | 'OUTRAS';
    nfNumber: string;
    nfKey: string | null;
    emissionDate: string | null;
    weight: number;
    volumes: number;
    cubedVolume: number | null;
    value: number;
    createdAt: string;
    order: {
        id: string;
        status: string;
        currentHub: { id: string; name: string; code: string } | null;
        demand: { client: { companyName: string } };
    };
}

export const nfeManualInvoicesApi = {
    list: async (params?: { q?: string }) => {
        const response = await api.get<ApiResponse<{ invoices: OrderInvoiceWithOrder[] }>>(
            '/fiscal/distribuicao-nfe/manual-invoices',
            { params },
        );
        return response.data;
    },
};

// ========== MANIFESTS API ==========

/**
 * O servidor espera a SEFAZ por até ~90 s (envio + consultas) antes de responder "pendente — não reemita".
 * Com o timeout padrão de 30 s o operador via "tempo esgotado" e nunca essa resposta.
 */
const MDFE_EMIT_TIMEOUT_MS = 150_000;

export interface MdfeUfEmitRow { uf: string; status: 'AUTHORIZED' | 'PENDING' | 'REJECTED'; number: string | null; message: string | null; docId: string | null }
export interface MdfeOpenItem { source: 'TSM' | 'FISCAL_EXTERNO' | 'HISTORICO_LEGADO'; plate: string; accessKey: string | null; number: string | null; reference: string; authorizedAt: string | null }
export interface MdfeOpenCheck { plate: string | null; open: MdfeOpenItem[]; blockedByTsm: boolean; needsExternalConfirmation: boolean }

export const manifestsApi = {
    list: async (params?: { status?: string; linkId?: string; includeArchived?: boolean }) => {
        const response = await api.get<PaginatedResponse<Manifest>>('/manifests', { params });
        return response.data;
    },

    getById: async (id: string) => {
        const response = await api.get<ApiResponse<Manifest>>(`/manifests/${id}`);
        return response.data;
    },

    create: async (data: CreateManifestRequest) => {
        const response = await api.post<ApiResponse<Manifest>>('/manifests', data);
        return response.data;
    },

    updateSetup: async (id: string, data: Partial<CreateManifestRequest> & { hubId?: string | null; destHubId?: string | null }) => {
        const response = await api.patch<ApiResponse<Manifest>>(`/manifests/${id}/setup`, data);
        return response.data;
    },

    setVehicles: async (id: string, data: { traction: VehicleUnitInput; trailers: VehicleUnitInput[] }) => {
        const response = await api.put<ApiResponse<Manifest['vehicleAssignments']>>(`/manifests/${id}/vehicles`, data);
        return response.data;
    },

    addDemand: async (manifestId: string, target: { orderId?: string; demandId?: string; stopId?: string }) => {
        const response = await api.post<ApiResponse<Manifest>>(`/manifests/${manifestId}/demands`, target);
        return response.data;
    },

    removeDemand: async (manifestId: string, demandId: string) => {
        const response = await api.delete<ApiResponse<{ message: string }>>(`/manifests/${manifestId}/demands/${demandId}`);
        return response.data;
    },

    createStop: async (manifestId: string, data: { destHubId?: string; destinationLabel?: string; destCity?: string; destState?: string; destCityIbgeCode?: string; purpose?: string; plannedArrivalAt?: string }) => {
        const response = await api.post<ApiResponse<ManifestStop>>(`/manifests/${manifestId}/stops`, data);
        return response.data;
    },

    updateStop: async (manifestId: string, stopId: string, data: { destHubId?: string | null; destinationLabel?: string | null; destCity?: string | null; destState?: string | null; destCityIbgeCode?: string | null; purpose?: string; plannedArrivalAt?: string | null }) => {
        const response = await api.patch<ApiResponse<ManifestStop>>(`/manifests/${manifestId}/stops/${stopId}`, data);
        return response.data;
    },

    deleteStop: async (manifestId: string, stopId: string) => {
        const response = await api.delete<ApiResponse<{ message: string }>>(`/manifests/${manifestId}/stops/${stopId}`);
        return response.data;
    },

    reorderStops: async (manifestId: string, stopIds: string[]) => {
        const response = await api.patch<ApiResponse<{ message: string }>>(`/manifests/${manifestId}/stops/reorder/all`, { stopIds });
        return response.data;
    },

    completeStop: async (manifestId: string, stopId: string, data?: { arrivals?: ArrivalMarkInput[] }) => {
        const response = await api.patch<ApiResponse<{ allStopsCompleted: boolean; arrivals?: ArrivalSummary | null }>>(`/manifests/${manifestId}/stops/${stopId}/complete`, data ?? {});
        return response.data;
    },
    /** Etapa 1 do recebimento: "a carreta chegou" (viagem inteira ou parada). Idempotente. */
    arrive: async (manifestId: string, stopId?: string | null) => {
        const response = await api.patch<ApiResponse<{ arrivedAt: string; alreadyArrived: boolean; ordersNotified: number; hubName: string; stopId: string | null }>>(
            stopId ? `/manifests/${manifestId}/stops/${stopId}/arrive` : `/manifests/${manifestId}/arrive`,
        );
        return response.data;
    },
    deliveryProgress: async (manifestId: string) => {
        const response = await api.get<ApiResponse<DeliveryProgress[]>>(`/manifests/${manifestId}/delivery-progress`);
        return response.data;
    },
    recordDeliveryAttempt: async (manifestId: string, data: {
        orderId: string;
        result: 'DELIVERED' | 'PARTIAL' | 'FAILED';
        deliveredQuantity?: number;
        receiverName?: string;
        evidenceStorageKey?: string;
        exceptionReason?: string;
        nextAction?: 'REATTEMPT' | 'RETURN_TO_HUB' | 'TRANSFER';
        idempotencyKey: string;
    }) => {
        const response = await api.post<ApiResponse<unknown>>(`/manifests/${manifestId}/delivery-attempts`, data);
        return response.data;
    },

    assignLink: async (id: string, linkId: string) => {
        const response = await api.patch<ApiResponse<Manifest>>(`/manifests/${id}/assign`, { linkId });
        return response.data;
    },

    setResponsible: async (id: string, linkId: string | null, driverId?: string | null) => {
        const response = await api.patch<ApiResponse<Manifest> & { defaultsApplied?: TripCompositionDefaults | null }>(`/manifests/${id}/assignment`, { linkId, driverId });
        return response.data;
    },

    compositionSuggestion: async (id: string) => {
        const response = await api.get<ApiResponse<TripCompositionSuggestion | null>>(`/manifests/${id}/composition-suggestion`);
        return response.data;
    },

    readiness: async (id: string) => {
        const response = await api.get<ApiResponse<ManifestReadiness>>(`/manifests/${id}/readiness`);
        return response.data;
    },

    offer: async (id: string) => {
        const response = await api.post<ApiResponse<Manifest>>(`/manifests/${id}/offer`, {});
        return response.data;
    },

    withdrawOffer: async (id: string) => {
        const response = await api.post<ApiResponse<Manifest>>(`/manifests/${id}/withdraw-offer`, {});
        return response.data;
    },

    reopen: async (id: string, reason: string) => {
        const response = await api.post<ApiResponse<Manifest>>(`/manifests/${id}/reopen`, { reason });
        return response.data;
    },

    cancel: async (id: string, reason: string) => {
        const response = await api.post<ApiResponse<Manifest>>(`/manifests/${id}/cancel`, { reason });
        return response.data;
    },

    deleteEmpty: async (id: string) => {
        const response = await api.delete<ApiResponse<unknown>>(`/manifests/${id}`);
        return response.data;
    },

    requestCorrection: async (id: string, data: { reason: string; kind: 'ROUTE' | 'STOP' | 'VEHICLE' | 'DRIVER'; after: Record<string, string | number | boolean | null> }) => {
        const response = await api.post<ApiResponse<unknown>>(`/manifests/${id}/corrections`, data);
        return response.data;
    },

    resolveCorrection: async (id: string, correctionId: string, data: { outcome: 'APPLIED' | 'REJECTED' | 'SUCCESSOR'; note: string }) => {
        const response = await api.post<ApiResponse<{ successorManifestId?: string | null }> & { message?: string }>(`/manifests/${id}/corrections/${correctionId}/resolve`, data);
        return response.data;
    },

    accept: async (id: string) => {
        const response = await api.patch<ApiResponse<Manifest>>(`/manifests/${id}/accept`);
        return response.data;
    },

    reject: async (id: string, reason: string) => {
        const response = await api.patch<ApiResponse<Manifest>>(`/manifests/${id}/reject`, { reason });
        return response.data;
    },

    start: async (id: string, data?: { kmSaida?: number }) => {
        const response = await api.patch<ApiResponse<Manifest>>(`/manifests/${id}/start`, data ?? {});
        return response.data;
    },

    complete: async (id: string, data?: { kmChegada?: number; arrivals?: ArrivalMarkInput[] }) => {
        const response = await api.patch<ApiResponse<{ arrivals?: ArrivalSummary | null; allStopsCompleted?: boolean }>>(`/manifests/${id}/complete`, data ?? {});
        return response.data;
    },

    updateCapa: async (id: string, data: { fiscalEmitterId?: string; plannedDepartureAt?: string; plannedArrivalAt?: string; notes?: string; seloLacre?: string; liberacao?: string; cargoInsuranceAverbacao?: string }) => {
        const response = await api.patch<ApiResponse<Manifest>>(`/manifests/${id}/capa`, data);
        return response.data;
    },

    getTripPriceEstimate: async (id: string) => {
        const response = await api.get<ApiResponse<TripPriceEstimate>>(`/manifests/${id}/trip-price-estimate`);
        return response.data;
    },

    getFreightAgreement: async (id: string) => {
        const response = await api.get<ApiResponse<ManifestFreightAgreement | null>>(`/manifests/${id}/freight-agreement`);
        return response.data;
    },

    upsertFreightAgreement: async (id: string, data: { freteBruto: number; adiantamento?: number; pedagio?: number; irrf?: number; inss?: number; issqn?: number; sestSenat?: number; outrosDescontos?: number; outrosDescontosDescricao?: string }) => {
        const response = await api.put<ApiResponse<ManifestFreightAgreement>>(`/manifests/${id}/freight-agreement`, data);
        return response.data;
    },

    /** `confirmarMdfeLegadoEncerrado`: o operador confirma que o MDF-e aberto que o legado emitiu para a placa já foi encerrado. */
    emitMdfe: async (id: string, options: { confirmarMdfeLegadoEncerrado?: boolean } = {}) => {
        const response = await api.post<ApiResponse<unknown> & { pending?: boolean; message?: string; mdfes?: MdfeUfEmitRow[] }>(`/manifests/${id}/emit-mdfe`, options, { timeout: MDFE_EMIT_TIMEOUT_MS });
        return response.data;
    },

    /** Placa de tração com MDF-e aberto em outra viagem do TSM ou no legado. */
    mdfeOpenCheck: async (id: string) => {
        const response = await api.get<ApiResponse<MdfeOpenCheck>>(`/manifests/${id}/mdfe-open-check`);
        return response.data;
    },

    /** Cancela o MDF-e na SEFAZ (até 24 h da autorização); `reemitir` emite de novo com os CT-e atuais. */
    cancelMdfe: async (id: string, documentId: string, body: { justificativa: string; reemitir?: boolean }) => {
        const response = await api.post<ApiResponse<unknown> & { pending?: boolean; message?: string; mdfes?: MdfeUfEmitRow[] }>(`/manifests/${id}/fiscal-documents/${documentId}/cancel-mdfe`, body, { timeout: MDFE_EMIT_TIMEOUT_MS });
        return response.data;
    },

    /** Evento de inclusão de condutor no MDF-e autorizado. */
    includeMdfeDriver: async (id: string, documentId: string, driverId: string) => {
        const response = await api.post<ApiResponse<unknown> & { pending?: boolean; message?: string }>(`/manifests/${id}/fiscal-documents/${documentId}/include-driver`, { driverId });
        return response.data;
    },

    /** Repete o encerramento de CIOT/MDF-e de uma viagem concluída (202 = reenfileirado). */
    retryFiscalClosure: async (id: string) => {
        const response = await api.post<{ success: boolean; message?: string }>(`/manifests/${id}/fiscal-closure/retry`, {});
        return response.data;
    },

    setDriver: async (id: string, driverId: string) => {
        const response = await api.patch<ApiResponse<Manifest>>(`/manifests/${id}/driver`, { driverId });
        return response.data;
    },

    setDrivers: async (id: string, driverIds: string[]) => {
        const response = await api.put<ApiResponse<Manifest>>(`/manifests/${id}/drivers`, { driverIds });
        return response.data;
    },

    ciotSuggestion: async (id: string) => {
        const response = await api.get<ApiResponse<CiotTipoViagemSuggestion>>(`/manifests/${id}/ciot-suggestion`);
        return response.data;
    },

    anttFloor: async (id: string, params?: { tipoCarga?: number; distanceKm?: number; altoDesempenho?: boolean }) => {
        const response = await api.get<ApiResponse<AnttFloor>>(`/manifests/${id}/antt-floor`, { params });
        return response.data;
    },

    ciotStatus: async (id: string) => {
        const response = await api.get<ApiResponse<CiotEmissionJob | null>>(`/manifests/${id}/ciot-status`);
        return response.data;
    },

    emitCiot: async (id: string, data: EmitCiotRequest) => {
        const response = await api.post<ApiResponse<CiotEmissionJob>>(`/manifests/${id}/emit-ciot`, data);
        return response.data;
    },

    dispenseCiot: async (id: string, motivo: 'FROTA_PROPRIA_CARGA_PROPRIA' | 'OUTRO_VALIDADO_TORRE', observacao?: string) => {
        const response = await api.post<ApiResponse<Manifest> & { warning?: string }>(`/manifests/${id}/ciot-dispensa`, { motivo, observacao });
        return response.data;
    },

    undoCiotDispensa: async (id: string) => {
        const response = await api.post<ApiResponse<Manifest>>(`/manifests/${id}/ciot-dispensa/desfazer`, {});
        return response.data;
    },

    fiscalDocumentPdf: async (id: string, documentId: string) => {
        const response = await api.get<{ downloadUrl: string; expiresInSeconds: number }>(`/manifests/${id}/fiscal-documents/${documentId}/pdf`);
        return response.data;
    },

    cancelCiotTrip: async (id: string, justificativa: string) => {
        const response = await api.post<ApiResponse<{ mdfeRequiresManualCancellation: { id: string; accessKey: string | null } | null }>>(`/manifests/${id}/cancel-ciot-trip`, { justificativa });
        return response.data;
    },
};

// ========== HUBS API ==========

export const hubsApi = {
    list: async () => {
        const response = await api.get<ApiResponse<Hub[]>>('/hubs');
        return response.data;
    },

    getById: async (id: string) => {
        const response = await api.get<ApiResponse<Hub>>(`/hubs/${id}`);
        return response.data;
    },

    create: async (data: Partial<Hub>) => {
        const response = await api.post<ApiResponse<Hub>>('/hubs', data);
        return response.data;
    },

    update: async (id: string, data: Partial<Hub>) => {
        const response = await api.patch<ApiResponse<Hub>>(`/hubs/${id}`, data);
        return response.data;
    },

    entrada: async (data: {
        clientId: string;
        nfNumber: string;
        nfValue: number;
        origin: string;
        destination: string;
        commodity: string;
        weight: number;
        volume: number;
        units?: number;
        riskClass?: 'A' | 'B' | 'C';
    }) => {
        const response = await api.post<ApiResponse<any>>('/hubs/entrada', data);
        return response.data;
    },

    createInvite: async (hubId: string) => {
        const response = await api.post<ApiResponse<{ token: string; expiresInDays: number }>>(`/hubs/${hubId}/invites`);
        return response.data;
    },

    getCadastroInfo: async (hubId: string, inviteToken: string) => {
        const response = await api.get<ApiResponse<{ name: string; code: string }>>(`/hubs/${hubId}/cadastro-info`, { params: { token: inviteToken } });
        return response.data;
    },

    register: async (hubId: string, data: { document: string; legalName: string; email: string; password: string; inviteToken: string }) => {
        const response = await api.post<ApiResponse<{ id: string; email: string; hubId: string; message: string }>>(`/hubs/${hubId}/register`, data);
        return response.data;
    },

    addUser: async (
        hubId: string,
        data: {
            document: string;
            legalName: string;
            email: string;
            password: string;
            permissions?: string[];
        }
    ) => {
        const response = await api.post<ApiResponse<{ id: string; email: string; hubId: string; personId: string; permissions: string[] }>>(
            `/hubs/${hubId}/users`,
            data
        );
        return response.data;
    },
};

// ========== LINKS API ==========

export const linksApi = {
    list: async (params?: { approvalStatus?: string; status?: string }) => {
        const query = params
            ? {
                  ...params,
                  status: params.status ?? params.approvalStatus,
                  approvalStatus: params.approvalStatus ?? params.status,
              }
            : undefined;
        const response = await api.get<ApiResponse<Link[]>>('/links', { params: query });
        return response.data;
    },

    getById: async (id: string) => {
        const response = await api.get<ApiResponse<Link>>(`/links/${id}`);
        return response.data;
    },

    update: async (id: string, data: { name?: string; document?: string; phone?: string; vehiclePlate?: string; homeBase?: string }) => {
        const response = await api.patch<ApiResponse<Link>>(`/links/${id}`, data);
        return response.data;
    },

    getPending: async () => {
        const response = await api.get<ApiResponse<Link[]>>('/links/pending');
        return response.data;
    },

    approve: async (id: string, data?: { vehicleTypeId?: string }) => {
        const response = await api.patch<ApiResponse<Link>>(`/links/${id}/approve`, data || {});
        return response.data;
    },

    updateOnboarding: async (linkId: string, data: {
        documentsPersonal?: Record<string, unknown>;
        documentsCavalo?: Record<string, unknown>;
        documentsCarreta?: Record<string, unknown>;
        contactsPersonal?: Array<{ name: string; phone: string; relation?: string }>;
        contactsProfessional?: Array<{ name: string; phone: string; companyOrRole?: string }>;
        vehiclePhotos?: Array<{ url: string; label?: string }>;
        bankData?: Record<string, unknown>;
        hasTrailer?: boolean;
        complete?: boolean;
    }) => {
        const response = await api.put<ApiResponse<unknown>>(`/links/${linkId}/onboarding`, data);
        return response.data;
    },

    reject: async (id: string, reason: string) => {
        const response = await api.patch<ApiResponse<Link>>(`/links/${id}/reject`, { reason });
        return response.data;
    },

    updateFiscal: async (id: string, data: Partial<Pick<Link, 'vehicleTypeId' | 'vehiclePlate' | 'vehicleYear' | 'rntrc' | 'carrierType' | 'trailerPlate' | 'trailer2Plate' | 'trailer3Plate' | 'vehicleAxles' | 'vehicleOwnerDocument' | 'vehicleOwnerName' | 'vehicleChassi' | 'vehicleRenavam' | 'vehicleBodyType' | 'vehicleWheelType'>>) => {
        const response = await api.patch<ApiResponse<Link>>(`/links/${id}/fiscal`, data);
        return response.data;
    },

    /** Composição por unidades: cada placa vira/atualiza uma Unidade de Veículo reutilizável. */
    setComposition: async (id: string, data: { traction: VehicleUnitInput; trailers: VehicleUnitInput[] }) => {
        const response = await api.put<ApiResponse<Link>>(`/links/${id}/composition`, data);
        return response.data;
    },

    getDrivers: async (linkId: string) => {
        const response = await api.get<ApiResponse<Driver[]>>(`/links/${linkId}/drivers`);
        return response.data;
    },

    /** Ficha completa (transportador, placas, motoristas e o que falta para CIOT/MDF-e). */
    registry: async (linkId: string) => {
        const response = await api.get<ApiResponse<import('../components/os/lib/carrier').CarrierRegistry>>(`/links/${linkId}/registry`);
        return response.data;
    },

    searchDrivers: async (query = '') => {
        const response = await api.get<ApiResponse<Driver[]>>('/links/drivers/search', { params: { q: query } });
        return response.data;
    },

    getDriver: async (linkId: string, driverId: string) => {
        const response = await api.get<ApiResponse<Driver>>(`/links/${linkId}/drivers/${driverId}`);
        return response.data;
    },

    createDriver: async (linkId: string, data: {
        name: string;
        document: string;
        phone: string;
        birthDate?: string;
        cnhNumber?: string;
        cnhExpiry?: string;
        cnhRegistry?: string;
        cnhState?: string;
        cnhIssuedAt?: string;
        cnhFirstIssuedAt?: string;
        cnhCategory?: string;
        toxicologyExpiry?: string;
        blockedReason?: string | null;
        birthCity?: string;
        birthState?: string;
        identityNumber?: string;
        maritalStatus?: string;
        pis?: string;
        notes?: string;
        contacts?: Array<{ name: string; phone?: string; email?: string; relation?: string }>;
        paymentAccount?: { bankCode?: string; accountType?: string; agency?: string; account?: string; pixKey?: string; pixKeyType?: string; holderName?: string; holderDocument?: string };
        updatePersonAddress?: boolean;
        address?: {
            cep: string;
            address: string;
            number: string;
            complement?: string;
            neighborhood: string;
            city: string;
            state: string;
            cityIbgeCode?: string;
        };
    }) => {
        const response = await api.post<ApiResponse<Driver> & { personAlreadyExists?: boolean; notOverwritten?: string[] }>(`/links/${linkId}/drivers`, data);
        return response.data;
    },

    uploadDriverPhoto: async (linkId: string, driverId: string, data: { base64: string; fileName: string; mimeType: string }) => {
        const response = await api.post<ApiResponse<{ photoUrl: string }>>(`/links/${linkId}/drivers/${driverId}/photo`, data);
        return response.data;
    },

    associateDriver: async (linkId: string, driverId: string) => {
        const response = await api.post<ApiResponse<unknown>>(`/links/${linkId}/drivers/${driverId}/associate`, {});
        return response.data;
    },

    invite: async (linkId: string) => {
        const response = await api.post<ApiResponse<{ token: string; expiresInDays: number }>>(`/links/${linkId}/invite`, {});
        return response.data;
    },

    create: async (data: {
        document: string;
        name: string;
        phone: string;
        vehiclePlate?: string;
        vehicleTypeId?: string;
        homeBase?: string;
        carrierType?: 'ETC' | 'CTC' | 'FROTA';
    }) => {
        const response = await api.post<ApiResponse<Link>>('/links', data);
        return response.data;
    },

    updateOwnerPerson: async (id: string, data: {
        paymentAccount?: { bankCode?: string; accountType?: string; agency?: string; account?: string; pixKey?: string; pixKeyType?: string; holderName?: string; holderDocument?: string };
        legalName?: string;
        stateRegistration?: string;
        updatePersonAddress?: boolean;
        address?: {
            cep: string;
            address: string;
            number: string;
            complement?: string;
            neighborhood: string;
            city: string;
            state: string;
            cityIbgeCode?: string;
        };
    }) => {
        const response = await api.patch<ApiResponse<Link> & { personAlreadyExists?: boolean; notOverwritten?: string[] }>(`/links/${id}/owner-person`, data);
        return response.data;
    },

    updateDriver: async (linkId: string, driverId: string, data: Partial<{
        name: string;
        document: string;
        phone: string;
        birthDate: string;
        cnhNumber: string;
        cnhExpiry: string;
        cnhRegistry: string;
        cnhState: string;
        cnhIssuedAt: string;
        cnhFirstIssuedAt: string;
        cnhCategory: string;
        toxicologyExpiry: string;
        blockedReason: string | null;
        birthCity: string;
        birthState: string;
        identityNumber: string;
        maritalStatus: string;
        pis: string;
        notes: string;
        contacts: Array<{ name: string; phone?: string; email?: string; relation?: string }>;
        paymentAccount: { bankCode?: string; accountType?: string; agency?: string; account?: string; pixKey?: string; pixKeyType?: string; holderName?: string; holderDocument?: string };
        updatePersonAddress: boolean;
        address: {
            cep: string;
            address: string;
            number: string;
            complement?: string;
            neighborhood: string;
            city: string;
            state: string;
            cityIbgeCode?: string;
        };
    }>) => {
        const response = await api.patch<ApiResponse<Driver> & { personAlreadyExists?: boolean; notOverwritten?: string[] }>(`/links/${linkId}/drivers/${driverId}`, data);
        return response.data;
    },
};

// ========== VEHICLE UNITS API ==========

export type VehicleUnitInput = {
    plate: string;
    chassi?: string | null;
    renavam?: string | null;
    axles?: number | null;
    tareKg?: number | null;
    capacityKg?: number | null;
    capacityM3?: number | null;
    rntrc?: string | null;
    bodyType?: string | null;
    wheelType?: string | null;
    year?: number | null;
    ownerDocument?: string | null;
    ownerName?: string | null;
    rntrcHolderSameAsOwner?: boolean;
    rntrcHolderPersonId?: string | null;
    rntrcHolderDocument?: string | null;
    rntrcHolderName?: string | null;
    mdfeOwnerType?: '0' | '1' | '2' | null;
    licensedState?: string | null;
    ownerState?: string | null;
};

export const vehicleUnitsApi = {
    /** Busca por placa (parcial) antes de qualquer formulário de cadastro. */
    search: async (q: string, role?: VehicleUnit['role']) => {
        const response = await api.get<ApiResponse<VehicleUnit[]>>('/vehicle-units', { params: { q, role } });
        return response.data;
    },

    create: async (data: VehicleUnitInput & { role: VehicleUnit['role'] }) => {
        const response = await api.post<ApiResponse<VehicleUnit>>('/vehicle-units', data);
        return response.data;
    },

    update: async (id: string, data: Omit<VehicleUnitInput, 'plate'>) => {
        const response = await api.patch<ApiResponse<VehicleUnit>>(`/vehicle-units/${id}`, data);
        return response.data;
    },
};

// ========== VEHICLE TYPES API ==========

export const vehicleTypesApi = {
    list: async () => {
        const response = await api.get<ApiResponse<VehicleType[]>>('/vehicle-types');
        return response.data;
    },

    getById: async (id: string) => {
        const response = await api.get<ApiResponse<VehicleType>>(`/vehicle-types/${id}`);
        return response.data;
    },

    create: async (data: Partial<VehicleType>) => {
        const response = await api.post<ApiResponse<VehicleType>>('/vehicle-types', data);
        return response.data;
    },

    update: async (id: string, data: Partial<VehicleType>) => {
        const response = await api.patch<ApiResponse<VehicleType>>(`/vehicle-types/${id}`, data);
        return response.data;
    },

    delete: async (id: string) => {
        const response = await api.delete<ApiResponse<VehicleType>>(`/vehicle-types/${id}`);
        return response.data;
    },
};

// ========== NF SPECIES API ==========

export const nfSpeciesApi = {
    list: async (params?: { active?: boolean }) => {
        const response = await api.get<ApiResponse<NfSpecies[]>>('/nf-species', { params });
        return response.data;
    },

    create: async (data: { name: string; active?: boolean }) => {
        const response = await api.post<ApiResponse<NfSpecies>>('/nf-species', data);
        return response.data;
    },

    update: async (id: string, data: Partial<{ name: string; active: boolean }>) => {
        const response = await api.patch<ApiResponse<NfSpecies>>(`/nf-species/${id}`, data);
        return response.data;
    },

    delete: async (id: string) => {
        const response = await api.delete<ApiResponse<{ message: string }>>(`/nf-species/${id}`);
        return response.data;
    },
};

// ========== PERSONS API (Cadastro de Pessoas - Admin) ==========

export interface DocumentSuggestion {
    legalName: string;
    tradeName: string | null;
    stateRegistration: string | null;
    phone: string | null;
    cep: string | null;
    address: string | null;
    number: string | null;
    complement: string | null;
    neighborhood: string | null;
    city: string | null;
    state: string | null;
    cityIbgeCode: string | null;
}

export interface DocumentLookupResult {
    source: 'person' | 'sintegra' | 'receita' | 'none';
    person: Person | null;
    suggestion: DocumentSuggestion | null;
}

export const personsApi = {
    sync: async () => {
        const response = await api.post<ApiResponse<{ clientsLinked: number; linksLinked: number; message: string }>>('/persons/sync');
        return response.data;
    },

    search: async (q: string, documentType?: 'CPF' | 'CNPJ') => {
        if (!q || q.trim().length < 2) return { data: [] as Person[] };
        const response = await api.get<ApiResponse<Person[]>>('/persons/search', {
            params: { q: q.trim(), ...(documentType ? { documentType } : {}) },
        });
        return response.data;
    },

    /** Usa a pessoa como motorista (cria o papel a partir dela) e, com linkId, vincula ao transportador. */
    asDriver: async (personId: string, linkId?: string) => {
        const response = await api.post<ApiResponse<{ driver: Driver; created: boolean; missingForCiot: string[] }>>(
            `/persons/${personId}/as-driver`,
            linkId ? { linkId } : {},
        );
        return response.data;
    },

    list: async (params?: {
        documentType?: 'CPF' | 'CNPJ';
        document?: string;
        name?: string;
        hasClient?: boolean;
        hasLink?: boolean;
    }) => {
        const response = await api.get<ApiResponse<Person[]>>('/persons', { params });
        return response.data;
    },

    getById: async (id: string) => {
        const response = await api.get<ApiResponse<Person>>(`/persons/${id}`);
        return response.data;
    },

    create: async (data: CreatePersonRequest) => {
        const response = await api.post<ApiResponse<Person>>('/persons', data);
        return response.data;
    },

    /**
     * Consulta CPF/CNPJ antes de cadastrar: pessoa já existente, ou (CNPJ novo) dados do Sintegra/Receita
     * como sugestão. Não cria nada.
     */
    lookupDocument: async (document: string) => {
        const response = await api.get<ApiResponse<DocumentLookupResult>>(`/persons/lookup-document/${encodeURIComponent(document.replace(/\D/g, ''))}`);
        return response.data;
    },

    /** Pessoa pelo cadastro público do CNPJ (Receita): existente, ou criada com endereço e cidade IBGE. */
    fromPublicCnpj: async (cnpj: string) => {
        const response = await api.post<ApiResponse<Person>>('/persons/from-public-cnpj', { cnpj });
        return response.data;
    },

    update: async (id: string, data: UpdatePersonRequest) => {
        const response = await api.patch<ApiResponse<Person>>(`/persons/${id}`, data);
        return response.data;
    },

    addClient: async (personId: string, data: { email: string; password: string; contactName: string; phone: string }) => {
        const response = await api.post<ApiResponse<{ id: string; userId: string; companyName: string; document: string }>>(`/persons/${personId}/add-client`, data);
        return response.data;
    },

    addClientPending: async (personId: string) => {
        const response = await api.post<ApiResponse<{ clientId: string; opportunityId: string; companyName: string; document: string }>>(`/persons/${personId}/add-client-pending`);
        return response.data;
    },

    addLink: async (personId: string, data: { email: string; password: string; name: string; phone: string; vehicleTypeId: string; vehiclePlate: string; homeBase: string }) => {
        const response = await api.post<ApiResponse<{ id: string; userId: string; name: string; document: string }>>(`/persons/${personId}/add-link`, data);
        return response.data;
    },

    addHub: async (personId: string, data: { hubId: string; email: string; password: string; permissions?: string[] }) => {
        const response = await api.post<ApiResponse<{ id: string; email: string; hubId: string; personId: string }>>(`/persons/${personId}/add-hub`, data);
        return response.data;
    },

    getContacts: async (personId: string) => {
        const response = await api.get<ApiResponse<PersonContact[]>>(`/persons/${personId}/contacts`);
        return response.data;
    },

    createContact: async (personId: string, data: { name: string; phone?: string; email?: string; role?: string; relation?: string }) => {
        const response = await api.post<ApiResponse<PersonContact>>(`/persons/${personId}/contacts`, data);
        return response.data;
    },

    /** Situação de crédito do cliente: BLOQUEADO, DEVEDOR, INATIVO e RECUSADO travam CT-e/minuta/DC-e do tomador. */
    setCreditStatus: async (personId: string, data: { status: CustomerCreditStatus; reason?: string }) => {
        const response = await api.patch<ApiResponse<CustomerTerms>>(`/persons/${personId}/credit-status`, data);
        return response.data;
    },
};

// ========== USERS API (Admin) ==========

export const usersApi = {
    list: async (params?: { role?: string; hubId?: string }) => {
        const response = await api.get<ApiResponse<any[]>>('/users', { params });
        return response.data;
    },
    updatePermissions: async (userId: string, permissions: string[]) => {
        const response = await api.patch<ApiResponse<any>>(`/users/${userId}/permissions`, { permissions });
        return response.data;
    },
    /** ADMIN define senha provisória; todas as sessões do usuário caem. */
    resetPassword: async (userId: string, password: string) => {
        const response = await api.post<ApiResponse<void>>(`/users/${userId}/reset-password`, { password });
        return response.data;
    },
    /** ADMIN encerra todas as sessões do usuário (aparelho perdido, desligamento). */
    revokeSessions: async (userId: string) => {
        const response = await api.post<ApiResponse<void>>(`/users/${userId}/revoke-sessions`);
        return response.data;
    },
    /** ADMIN ativa/desativa o acesso (desativar também encerra as sessões). */
    setActive: async (userId: string, active: boolean) => {
        const response = await api.patch<ApiResponse<{ id: string; email: string; active: boolean }>>(`/users/${userId}/active`, { active });
        return response.data;
    },
};

// ========== ARQUIVO FISCAL EXTERNO (legado/contingência) e NUMERAÇÃO ==========

export type ExternalImportResult =
    | 'created' | 'duplicate' | 'own-document' | 'event-applied' | 'event-duplicate' | 'event-orphan' | 'rejected';

export interface ExternalFiscalDocumentRow {
    id: string;
    model: 'CTE' | 'MDFE';
    accessKey: string;
    emitterCnpj: string;
    series: number;
    number: number;
    issuedAt: string;
    environment: 'PRODUCAO' | 'HOMOLOGACAO';
    status: 'AUTHORIZED' | 'CANCELLED' | 'CLOSED';
    protocol: string | null;
    totalValue: string | null;
    takerDocument: string | null;
    sourceSystem: string;
    legacyRef: string | null;
    hasPdf: boolean;
}

export interface LegacyFileDownload {
    downloadUrl: string;
    expiresInSeconds: number;
}

export interface NumberingSeriesRow {
    model: 'CTE' | 'MDFE';
    series: number;
    tsmLastNumber: number;
    legacyLastNumber: number | null;
    legacyLastIssuedAt: string | null;
    legacyCount: number;
    /** Maior número já usado entre TSM e legado nesta série: o TSM continua do seguinte. */
    continueFrom: number;
    warnings: Array<'LEGACY_AHEAD' | 'OTHER_SERIES_THAN_LEGACY' | 'LEGACY_ACTIVE_RECENTLY'>;
}

export interface EmitterNumberingStatus {
    emitterId: string;
    name: string;
    cnpj: string;
    environment: 'PRODUCAO' | 'HOMOLOGACAO';
    cte: NumberingSeriesRow;
    mdfe: NumberingSeriesRow;
    legacySeries: Array<{ model: 'CTE' | 'MDFE'; series: number; lastNumber: number; lastIssuedAt: string | null; count: number }>;
}

export const externalFiscalApi = {
    importXml: async (files: Array<{ name: string; xml: string }>, sourceNote?: string) => {
        const response = await api.post<ApiResponse<{ counts: Partial<Record<ExternalImportResult, number>>; results: Array<{ result: ExternalImportResult; name?: string; accessKey?: string; reason?: string }> }>>(
            '/fiscal/external-documents/import',
            { files, ...(sourceNote ? { sourceNote } : {}) },
        );
        return response.data;
    },
    list: async (params: { q?: string; model?: 'CTE' | 'MDFE'; emitterCnpj?: string; legacyRef?: string; from?: string; to?: string; page?: number; pageSize?: number }) => {
        const response = await api.get<ApiResponse<ExternalFiscalDocumentRow[]> & { total: number; page: number; pageSize: number }>('/fiscal/external-documents', { params });
        return response.data;
    },
    downloadXml: async (accessKey: string) => {
        const response = await api.get<Blob>(`/fiscal/external-documents/${accessKey}/xml`, { responseType: 'blob' });
        return response.data;
    },
    pdfUrl: async (accessKey: string) => {
        const response = await api.get<ApiResponse<LegacyFileDownload>>(`/fiscal/external-documents/${encodeURIComponent(accessKey)}/pdf`);
        return response.data;
    },
    numbering: async () => {
        const response = await api.get<ApiResponse<EmitterNumberingStatus[]>>('/fiscal/numbering');
        return response.data;
    },
    /** Grava o último número usado na série (o TSM emite o seguinte). Nunca volta. */
    continueNumbering: async (emitterId: string, model: 'CTE' | 'MDFE', lastNumber: number) => {
        const response = await api.post<ApiResponse<{ model: 'CTE' | 'MDFE'; series: number; lastNumber: number; nextNumber: number }>>(`/fiscal/numbering/${emitterId}/continue`, { model, lastNumber });
        return response.data;
    },
};

export interface BackupKindStatus {
    kind: 'DATABASE' | 'OBJECTS' | 'RESTORE_TEST';
    lastOkAt: string | null;
    lastRunAt: string | null;
    lastRunOk: boolean | null;
    lastDetail: string | null;
    lastSizeBytes: number | null;
    maxAgeHours: number;
    stale: boolean;
}

export const backupApi = {
    status: async () => {
        const response = await api.get<ApiResponse<{ monitored: boolean; kinds: BackupKindStatus[] }>>('/system-alerts/backup-status');
        return response.data;
    },
    /** Pacote de contingência (CSV) para reabrir a operação no sistema legado. */
    contingencyCsv: async (hub?: string) => {
        const response = await api.get<Blob>('/fiscal/contingency.csv', { params: hub ? { hub } : undefined, responseType: 'blob' });
        return response.data;
    },
};

export interface LegacyArchiveRow {
    id: string;
    entity: string;
    legacyKey: string;
    data: Record<string, unknown>;
    revisions: number;
    sourceFile: string | null;
    updatedAt: string;
}

export interface LegacyFileRow {
    id: string;
    entity: string;
    legacyKey: string;
    ref: string | null;
    kind: 'pdf' | 'image';
    fileName: string;
    mimeType: string;
    size: number;
    sha256: string;
    importedAt: string;
    updatedAt: string;
}

export type LegacyDossierKind = 'pedido' | 'viagem' | 'cte';

export interface LegacyRecordLite {
    id: string;
    entity: string;
    legacyKey: string;
    data: Record<string, unknown>;
    updatedAt: string;
}

export interface LegacyFileLite {
    id: string;
    entity: string;
    legacyKey: string;
    ref: string | null;
    kind: string;
    fileName: string;
    mimeType: string;
    size: number;
}

export interface LegacyFiscalLink {
    ref: string;
    accessKey: string | null;
    model: string | null;
    number: string | null;
    status: string | null;
    issuedAt: string | null;
    hasPdf: boolean;
    pdfFileId: string | null;
    /** CT-e da série MIN do Lonngren = Minuta: documento interno, sem XML fiscal. */
    minuta: boolean;
}

export interface LegacyDossier {
    kind: LegacyDossierKind;
    key: string;
    base: LegacyRecordLite | null;
    sections: Array<{ entity: string; records: LegacyRecordLite[] }>;
    fiscal: LegacyFiscalLink[];
    files: LegacyFileLite[];
    links: Array<{ kind: LegacyDossierKind; key: string; label: string }>;
}

/** Histórico do sistema legado guardado no TSM (tudo que foi exportado de lá). */
export type LegacySyncCounts = { created: number; updated: number; unchanged: number };
export interface LegacySyncRun {
    id: string;
    tier: 'HOURLY' | 'DAILY';
    trigger: 'manual' | 'schedule';
    startedAt: string;
    finishedAt: string | null;
    status: 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'SKIPPED';
    requests: number;
    filesChanged: number;
    archive: Record<string, LegacySyncCounts & { removed: number }>;
    promotion: Record<string, LegacySyncCounts & { rejected: number }>;
    error: string | null;
}
export interface LegacySyncOverview {
    runs: LegacySyncRun[];
    scheduleActive: boolean | null;
}
export interface LegacyCutover {
    at: string | null;
    by: string | null;
}

export const legacyArchiveApi = {
    syncRuns: async (limit = 10) => (await api.get<ApiResponse<LegacySyncOverview>>('/legacy-archive/sync-runs', { params: { limit } })).data,
    cutover: async () => (await api.get<ApiResponse<LegacyCutover>>('/legacy-archive/cutover')).data,
    recordCutover: async (at: string) => (await api.put<ApiResponse<LegacyCutover>>('/legacy-archive/cutover', { at })).data,
    undoCutover: async () => (await api.delete<ApiResponse<LegacyCutover>>('/legacy-archive/cutover')).data,
    summary: async () => {
        const response = await api.get<ApiResponse<Array<{ entity: string; count: number; lastImportAt: string | null }>>>('/legacy-archive/summary');
        return response.data;
    },
    search: async (params: { entity?: string; q?: string; page?: number; pageSize?: number }) => {
        const response = await api.get<ApiResponse<{ total: number; page: number; pageSize: number; rows: LegacyArchiveRow[] }>>('/legacy-archive', { params });
        return response.data;
    },
    files: async (params: { ref: string } | { entity: string; legacyKey: string }) => {
        const response = await api.get<ApiResponse<LegacyFileRow[]>>('/legacy-archive/files', { params });
        return response.data;
    },
    fileUrl: async (id: string) => {
        const response = await api.get<ApiResponse<LegacyFileDownload>>(`/legacy-archive/files/${encodeURIComponent(id)}/download`);
        return response.data;
    },
    /** Tudo que o legado guardou sobre um pedido, viagem ou CT-e, já ligado. */
    dossier: async (kind: LegacyDossierKind, key: string) => {
        const response = await api.get<ApiResponse<LegacyDossier>>(`/legacy-archive/dossier/${kind}/${encodeURIComponent(key)}`);
        return response.data;
    },
    /** Quantos registros de cada tipo citam o texto ou documento. */
    facets: async (q: string) => {
        const response = await api.get<ApiResponse<Array<{ entity: string; count: number }>>>('/legacy-archive/facets', { params: { q } });
        return response.data;
    },
    importFile: async (body: { entity: string; content: string; fileName?: string; keyColumn?: string }) => {
        const response = await api.post<ApiResponse<{ entity: string; keyColumn: string | null; created: number; updated: number; unchanged: number; total: number }>>('/legacy-archive/import', body);
        return response.data;
    },
};

// ========== CONTA (própria sessão) ==========

export const accountSecurityApi = {
    /** Troca a própria senha; as outras sessões caem e volta um token novo para esta. */
    changePassword: async (currentPassword: string, newPassword: string) => {
        const response = await api.post<ApiResponse<{ token: string }>>('/auth/change-password', { currentPassword, newPassword });
        return response.data;
    },
    /** Encerra todas as sessões do próprio usuário, inclusive esta. */
    logoutAll: async () => {
        const response = await api.post<ApiResponse<void>>('/auth/logout-all');
        return response.data;
    },
};

// ========== CLIENTS API (Admin) ==========

export const clientsApi = {
    list: async () => {
        const response = await api.get<ApiResponse<Client[]>>('/clients');
        return response.data;
    },

    getById: async (id: string) => {
        const response = await api.get<ApiResponse<Client>>(`/clients/${id}`);
        return response.data;
    },

    update: async (id: string, data: { contactName?: string; phone?: string; email?: string }) => {
        const response = await api.patch<ApiResponse<Client>>(`/clients/${id}`, data);
        return response.data;
    },
};

// ========== PRICING API ==========

export const pricingApi = {
    listTables: async (params?: { clientId?: string; routeId?: string; type?: string; active?: boolean; coverageOnly?: boolean }) => {
        const response = await api.get<ApiResponse<PricingTable[]>>('/pricing/tables', { params });
        return response.data;
    },

    getTableById: async (id: string) => {
        const response = await api.get<ApiResponse<PricingTable>>(`/pricing/tables/${id}`);
        return response.data;
    },

    createTable: async (data: Partial<PricingTable>) => {
        const response = await api.post<ApiResponse<PricingTable>>('/pricing/tables', data);
        return response.data;
    },

    updateTable: async (id: string, data: Partial<PricingTable>) => {
        const response = await api.patch<ApiResponse<PricingTable>>(`/pricing/tables/${id}`, data);
        return response.data;
    },

    listRoutes: async (params?: { includeInactive?: boolean }) => {
        const response = await api.get<ApiResponse<PricingRoute[]>>('/pricing/routes', {
            params: params?.includeInactive ? { includeInactive: 'true' } : undefined,
        });
        return response.data;
    },

    getRouteById: async (id: string) => {
        const response = await api.get<ApiResponse<PricingRoute>>(`/pricing/routes/${id}`);
        return response.data;
    },

    createRoute: async (data: Partial<PricingRoute>) => {
        const response = await api.post<ApiResponse<PricingRoute>>('/pricing/routes', data);
        return response.data;
    },

    updateRoute: async (id: string, data: Partial<PricingRoute>) => {
        const response = await api.patch<ApiResponse<PricingRoute>>(`/pricing/routes/${id}`, data);
        return response.data;
    },

    deleteRoute: async (id: string) => {
        const response = await api.delete<ApiResponse<{ message: string }>>(`/pricing/routes/${id}`);
        return response.data;
    },

    calculate: async (data: PricingCalculateRequest) => {
        const response = await api.post<ApiResponse<PricingCalculateResponse>>('/pricing/calculate', data);
        return response.data;
    },
};

// ========== OPPORTUNITIES API ==========

export const opportunitiesApi = {
    list: async (params?: { stage?: string; accountId?: string; sessionId?: string; limit?: number; offset?: number }) => {
        const response = await api.get<ApiResponse<any[]>>('/opportunities', { params });
        return response.data;
    },

    getById: async (id: string) => {
        const response = await api.get<ApiResponse<any>>(`/opportunities/${id}`);
        return response.data;
    },

    create: async (data: any) => {
        const response = await api.post<ApiResponse<any>>('/opportunities', data);
        return response.data;
    },

    update: async (id: string, data: any) => {
        const response = await api.patch<ApiResponse<any>>(`/opportunities/${id}`, data);
        return response.data;
    },

    convertToDemand: async (id: string) => {
        const response = await api.post<ApiResponse<any>>(`/opportunities/${id}/convert-to-demand`);
        return response.data;
    }
};

// ========== ACCOUNTS API ==========

export const accountsApi = {
    checkCnpj: async (cnpj: string) => {
        const response = await api.get<{ exists: boolean; accountName?: string }>('/accounts/check-cnpj', {
            params: { cnpj: cnpj.replace(/\D/g, '') },
        });
        return response.data;
    },
    checkEmail: async (email: string) => {
        const response = await api.get<{ exists: boolean }>('/accounts/check-email', {
            params: { email: email.trim().toLowerCase() },
        });
        return response.data;
    },
    getMe: async () => {
        const response = await api.get<ApiResponse<any>>('/accounts/me');
        return response.data;
    },

    getStats: async () => {
        const response = await api.get<ApiResponse<any>>('/accounts/me/stats');
        return response.data;
    },

    // Companies
    getCompanies: async () => {
        const response = await api.get<ApiResponse<any[]>>('/accounts/me/companies');
        return response.data;
    },

    addCompany: async (data: any) => {
        const response = await api.post<ApiResponse<any>>('/accounts/me/companies', data);
        return response.data;
    },

    updateCompany: async (id: string, data: any) => {
        const response = await api.patch<ApiResponse<any>>(`/accounts/me/companies/${id}`, data);
        return response.data;
    },

    deleteCompany: async (id: string) => {
        const response = await api.delete<ApiResponse<any>>(`/accounts/me/companies/${id}`);
        return response.data;
    },

    // Users
    getUsers: async () => {
        const response = await api.get<ApiResponse<any[]>>('/accounts/me/users');
        return response.data;
    },

    addUser: async (data: any) => {
        const response = await api.post<ApiResponse<any>>('/accounts/me/users', data);
        return response.data;
    },

    updateUser: async (id: string, data: any) => {
        const response = await api.patch<ApiResponse<any>>(`/accounts/me/users/${id}`, data);
        return response.data;
    },

    deleteUser: async (id: string) => {
        const response = await api.delete<ApiResponse<any>>(`/accounts/me/users/${id}`);
        return response.data;
    },

    // Contacts
    getContacts: async () => {
        const response = await api.get<ApiResponse<any[]>>('/accounts/me/contacts');
        return response.data;
    },

    addContact: async (data: any) => {
        const response = await api.post<ApiResponse<any>>('/accounts/me/contacts', data);
        return response.data;
    },

    updateContact: async (id: string, data: any) => {
        const response = await api.patch<ApiResponse<any>>(`/accounts/me/contacts/${id}`, data);
        return response.data;
    },

    deleteContact: async (id: string) => {
        const response = await api.delete<ApiResponse<any>>(`/accounts/me/contacts/${id}`);
        return response.data;
    },
};

// ========== LOCATIONS API ==========

export type GeoCity = { ibgeCode: string; name: string; state: string; lat: number; lng: number };

export const locationsApi = {
    getStates: async () => {
        const response = await api.get<ApiResponse<any[]>>('/locations/states');
        return response.data;
    },

    getCities: async (params?: { state?: string; q?: string }) => {
        const response = await api.get<ApiResponse<any[]>>('/locations/cities', { params });
        return response.data;
    },

    citiesWithin: async (polygon: Array<[number, number]>): Promise<GeoCity[]> => {
        const response = await api.post<ApiResponse<GeoCity[]>>('/locations/cities/within', { polygon });
        return response.data.data;
    },

    cityCoords: async (ibgeCodes: string[]): Promise<GeoCity[]> => {
        const response = await api.post<ApiResponse<GeoCity[]>>('/locations/cities/coords', { ibgeCodes });
        return response.data.data;
    },

    getCityById: async (id: string) => {
        const response = await api.get<ApiResponse<any>>(`/locations/cities/${id}`);
        return response.data;
    },

    getCEP: async (cep: string) => {
        const response = await api.get<ApiResponse<any>>(`/locations/cep/${cep}`);
        return response.data;
    },

    search: async (params: { q: string; state?: string }) => {
        const response = await api.get<ApiResponse<any[]>>('/locations/search', { params });
        return response.data;
    },
};

// ========== CNPJ API ==========

export const cnpjApi = {
    consult: async (cnpj: string) => {
        const response = await api.get<ApiResponse<any>>(`/accounts/cnpj/${cnpj}`);
        return response.data;
    },
};

// ========== ORDERS API ==========

export const ordersEntradaApi = {
    create: async (data: {
        freightTerm: 'CIF' | 'FOB' | 'REDESPACHO';
        remetentePersonId: string;
        destinatarioPersonId: string;
        consignatarioPersonId?: string;
        expedidorPersonId?: string;
        redespachantePersonId?: string;
        origemPrestacao: string;
        origemIbgeCode?: string;
        fimPrestacao: string;
        fimIbgeCode?: string;
        routeId?: string;
        hubId?: string;
        collectionData?: Record<string, unknown>;
        /** Chave NF-e (44 dígitos) — quando vem do prescan, backend reaproveita a Demand
         * AWAITING_ARRIVAL já criada em vez de duplicar. */
        documentKey?: string;
    }) => {
        const response = await api.post<ApiResponse<any>>('/orders/entrada', data);
        return response.data;
    },
    updatePeople: async (orderId: string, data: {
        freightTerm?: 'CIF' | 'FOB' | 'REDESPACHO';
        remetentePersonId?: string;
        destinatarioPersonId?: string;
        consignatarioPersonId?: string | null;
        expedidorPersonId?: string | null;
        redespachantePersonId?: string | null;
        origemPrestacao?: string;
        origemIbgeCode?: string | null;
        fimPrestacao?: string;
        fimIbgeCode?: string | null;
        routeId?: string | null;
        collectionData?: Record<string, unknown>;
    }) => {
        const response = await api.patch<ApiResponse<any>>(`/orders/${orderId}/people`, data);
        return response.data;
    },
    addInvoice: async (orderId: string, data: {
        type: 'NFE' | 'OUTRAS';
        nfNumber: string;
        nfKey?: string;
        emissionDate?: string;
        nature?: string;
        species?: string;
        volumes?: number;
        weight?: number;
        cubedVolume?: number;
        value?: number;
    }) => {
        const response = await api.post<ApiResponse<any>>(`/orders/${orderId}/invoices`, data);
        return response.data;
    },
    updateInvoice: async (orderId: string, invoiceId: string, data: {
        type?: 'NFE' | 'OUTRAS';
        nfNumber?: string;
        nfKey?: string;
        emissionDate?: string;
        nature?: string;
        species?: string;
        volumes?: number;
        weight?: number;
        cubedVolume?: number;
        value?: number;
    }) => {
        const response = await api.patch<ApiResponse<any>>(`/orders/${orderId}/invoices/${invoiceId}`, data);
        return response.data;
    },
};

// ========== ORDERS FREIGHT CALCULATIONS API ==========

export const ordersFreightApi = {
    list: async (orderId: string) => {
        const response = await api.get<ApiResponse<OrderFreightCalculation[]>>(
            `/orders/${orderId}/freight-calculations`
        );
        return response.data;
    },

    create: async (orderId: string, data: {
        documentType: 'CTE' | 'DCE' | 'MINUTA';
        emissorId: string;
        calculationMethod: 'ESPECIAL' | 'TARIFA_GERAL' | 'INFORMADO';
        pricingTableId?: string | null;
        routeId?: string | null;
        fiscalEmitterId?: string | null;
        originCity?: string | null;
        destCity?: string | null;
        cfop?: string | null;
        tipoFrete?: string | null;
        cst?: string | null;
        observacoes?: string | null;
    }) => {
        const response = await api.post<ApiResponse<OrderFreightCalculation>>(
            `/orders/${orderId}/freight-calculations`,
            data
        );
        return response.data;
    },

    update: async (orderId: string, calcId: string, data: {
        documentType?: 'CTE' | 'DCE' | 'MINUTA';
        emissorId?: string;
        calculationMethod?: 'ESPECIAL' | 'TARIFA_GERAL' | 'INFORMADO';
        pricingTableId?: string | null;
        routeId?: string | null;
        fiscalEmitterId?: string | null;
        originCity?: string | null;
        destCity?: string | null;
        cfop?: string | null;
        tipoFrete?: string | null;
        cst?: string | null;
        observacoes?: string | null;
        freightTotal?: number;
        breakdown?: Record<string, number> | null;
        icmsValue?: number | null;
    }) => {
        const response = await api.patch<ApiResponse<OrderFreightCalculation>>(
            `/orders/${orderId}/freight-calculations/${calcId}`,
            data
        );
        return response.data;
    },

    delete: async (orderId: string, calcId: string) => {
        const response = await api.delete<ApiResponse<{ message: string }>>(
            `/orders/${orderId}/freight-calculations/${calcId}`
        );
        return response.data;
    },

    calculate: async (orderId: string, calcId: string) => {
        const response = await api.post<ApiResponse<OrderFreightCalculation>>(
            `/orders/${orderId}/freight-calculations/${calcId}/calculate`,
            {}
        );
        return response.data;
    },

    /** "Tentar averbar agora" (AT&M): roda a averbação do CT-e na hora e devolve o resultado. */
    averbar: async (orderId: string, calcId: string) => {
        const response = await api.post<{
            success: boolean;
            data: { outcome: { status: string; message?: string }; averbacao: ({ attemptCount?: number } & CteAverbacao) | null };
        }>(`/orders/${orderId}/freight-calculations/${calcId}/averbar`, {});
        return response.data;
    },

    emitMinuta: async (orderId: string, calcId: string) => {
        const response = await api.post<{
            success: boolean;
            data: OrderFreightCalculation;
            payload?: unknown;
            branding?: BrandingForDocuments | null;
        }>(`/orders/${orderId}/freight-calculations/${calcId}/emit-minuta`, {});
        return response.data;
    },

    emitCte: async (orderId: string, calcId: string) => {
        const response = await api.post<{
            success: boolean;
            data: OrderFreightCalculation;
            preflight?: CtePreflightResult;
            payload?: unknown;
            branding?: BrandingForDocuments | null;
            fiscal?: {
                status: 'AUTHORIZED' | 'REJECTED';
                accessKey?: string;
                protocol?: string;
                rejectionReason?: string;
                rejectionCode?: string;
                rawResponse?: Record<string, unknown>;
            };
            message?: string;
        }>(`/orders/${orderId}/freight-calculations/${calcId}/emit-cte`, {});
        return response.data;
    },

    retryRejectedCte: async (orderId: string, calcId: string, data: { cfop: string; deliveredDirectlyToHub?: boolean }) => {
        const response = await api.post<ApiResponse<OrderFreightCalculation>>(
            `/orders/${orderId}/freight-calculations/${calcId}/retry-cte-cfop`, data,
        );
        return response.data;
    },

    ctePreflight: async (orderId: string, calcId: string) => {
        const response = await api.get<ApiResponse<CtePreflightResult>>(
            `/orders/${orderId}/freight-calculations/${calcId}/cte-preflight`
        );
        return response.data;
    },

    emitDce: async (orderId: string, calcId: string) => {
        const response = await api.post<{
            success: boolean;
            data: OrderFreightCalculation;
            payload?: unknown;
            branding?: BrandingForDocuments | null;
            fiscal?: { status: string; rejectionReason?: string };
            message?: string;
        }>(`/orders/${orderId}/freight-calculations/${calcId}/emit-dce`, {});
        return response.data;
    },

    getPrintPreview: async (orderId: string, calcId: string) => {
        const response = await api.get<{
            success: boolean;
            payload?: unknown;
            branding?: BrandingForDocuments | null;
        }>(`/orders/${orderId}/freight-calculations/${calcId}/print-preview`);
        return response.data;
    },

    /** TSM O.S.: pagador, documento, emitente, preço, prévia e pendências do frete do pedido. */
    suggestion: async (orderId: string) => {
        const response = await api.get<ApiResponse<FreightSuggestion>>(`/orders/${orderId}/freight-calculations/suggestion`);
        return response.data;
    },

    tablePreview: async (orderId: string, pricingTableId: string, signal?: AbortSignal) => {
        const response = await api.get<ApiResponse<NonNullable<FreightSuggestion['preview']>>>(
            `/orders/${orderId}/freight-calculations/table-preview`,
            { params: { pricingTableId }, signal },
        );
        return response.data;
    },

    /** TSM O.S.: deixa o cálculo pronto para emitir sem duplicar (ativo do mesmo tipo volta como está). */
    prepare: async (orderId: string, body: {
        documentType: FreightDocType;
        pricingTableId?: string;
        informed?: Partial<FreightBreakdownValues>;
        reason?: string;
        newDocument?: boolean;
    }) => {
        const response = await api.post<ApiResponse<{
            calc: OrderFreightCalculation;
            preflight: CtePreflightResult | null;
            alreadyActive: boolean;
        }>>(`/orders/${orderId}/freight-calculations/prepare`, body);
        return response.data;
    },

    /** Pode cancelar o CT-e? Se não, por quê (viagem, MDF-e, fatura, prazo). */
    cteCancelEligibility: async (orderId: string, calcId: string) => {
        const response = await api.get<ApiResponse<CteCancelEligibility>>(`/orders/${orderId}/freight-calculations/${calcId}/cancel-cte`);
        return response.data;
    },

    /** Cancela o CT-e (evento 110111). Pode devolver `PENDING`: o provedor ainda não confirmou. */
    cancelCte: async (orderId: string, calcId: string, reason: string) => {
        const response = await api.post<ApiResponse<CteCancelResult>>(`/orders/${orderId}/freight-calculations/${calcId}/cancel-cte`, { reason });
        return response.data;
    },

    /** Consulta o cancelamento pendente no provedor (nunca reenvia). */
    reconcileCteCancel: async (orderId: string, calcId: string) => {
        const response = await api.post<ApiResponse<CteCancelResult>>(`/orders/${orderId}/freight-calculations/${calcId}/cancel-cte/reconcile`, {});
        return response.data;
    },

    /** Conferir agora: procura o CT-e no emissor fiscal (ou reconsulta o status) — só reenvia com prova de que não existe. */
    reconcileCte: async (orderId: string, calcId: string) => {
        const response = await api.post<ApiResponse<{ state: string; message: string }>>(`/orders/${orderId}/freight-calculations/${calcId}/emit-cte/reconcile`, {});
        return response.data;
    },

    getCteDocumentUrl: async (orderId: string, calcId: string, type: 'xml' | 'pdf') => {
        const response = await api.get<{
            success: boolean;
            data?: { downloadUrl: string; expiresInSeconds: number };
            error?: string;
        }>(`/orders/${orderId}/freight-calculations/${calcId}/cte-document`, { params: { type } });
        return response.data;
    },
};

export const orderPackagesApi = {
    get: async (orderId: string) => {
        const response = await api.get<ApiResponse<{ packages: OrderPackage[]; volumeM3: number }>>(`/orders/${orderId}/packages`);
        return response.data;
    },

    /** Substitui as medidas dos volumes (ou só o m³ total) e recalcula o frete automático do pedido. */
    set: async (orderId: string, body: { packages: OrderPackage[]; totalM3?: number }) => {
        const response = await api.put<ApiResponse<{ packages: OrderPackage[]; volumeM3: number }>>(`/orders/${orderId}/packages`, body);
        return response.data;
    },
};

export const ordersApi = {
    getServiceStart: async (id: string) => {
        const response = await api.get<ApiResponse<{ city: string | null; mode: 'HUB' | 'REMETENTE'; allowed: boolean }>>(`/orders/${id}/service-start`);
        return response.data;
    },
    setServiceStart: async (id: string, mode: 'HUB' | 'REMETENTE') => {
        const response = await api.patch<ApiResponse<{ city: string | null; mode: 'HUB' | 'REMETENTE'; allowed: boolean }>>(`/orders/${id}/service-start`, { mode });
        return response.data;
    },
    list: async (params?: {
        status?: string;
        /** Vários status separados por vírgula (ex.: AT_HUB,IN_TRANSIT) — usado pelo Hub. */
        statuses?: string;
        accountId?: string;
        hubId?: string;
        originState?: string;
        originCity?: string;
        destinationState?: string;
        destinationCity?: string;
        senderState?: string;
        senderCity?: string;
        recipientState?: string;
        recipientCity?: string;
        collectionStatus?: 'COLLECTED' | 'NOT_COLLECTED' | 'WITH_COLLECTION_DATA' | 'WITHOUT_COLLECTION_DATA' | 'INCONSISTENT';
        hasCollectionData?: boolean;
        demandStatus?: string;
        q?: string;
        sortBy?: 'updatedAt' | 'createdAt' | 'status' | 'nfNumber' | 'currentHubName' | 'origin' | 'destination' | 'senderCity' | 'senderState' | 'recipientCity' | 'recipientState' | 'clientName';
        sortDir?: 'asc' | 'desc';
        limit?: number;
        offset?: number;
    }) => {
        const response = await api.get<PaginatedResponse<OrderListItem>>('/orders', { params });
        return response.data;
    },

    aggregate: async (params?: {
        status?: string;
        statuses?: string;
        accountId?: string;
        hubId?: string;
        originState?: string;
        originCity?: string;
        destinationState?: string;
        destinationCity?: string;
        senderState?: string;
        senderCity?: string;
        recipientState?: string;
        recipientCity?: string;
        collectionStatus?: 'COLLECTED' | 'NOT_COLLECTED' | 'WITH_COLLECTION_DATA' | 'WITHOUT_COLLECTION_DATA' | 'INCONSISTENT';
        hasCollectionData?: boolean;
        demandStatus?: string;
        q?: string;
    }) => {
        const response = await api.get<ApiResponse<OrderAggregateSummary>>('/orders/aggregate', { params });
        return response.data;
    },

    getById: async (id: string) => {
        const response = await api.get<ApiResponse<any>>(`/orders/${id}`);
        return response.data;
    },

    /** Rastreio do pedido para o O.S. (histórico, trechos e tentativas de entrega). */
    timeline: async (id: string) => {
        const response = await api.get<ApiResponse<unknown>>(`/orders/${id}/timeline`);
        return response.data;
    },

    resolve: async (code: string, manifestId?: string) => {
        const response = await api.get<OrderResolveResponse>('/orders/resolve', { params: { code, manifestId } });
        return response.data;
    },

    create: async (data: { demandId: string; nfNumber?: string; nfDocumentUrl?: string }) => {
        const response = await api.post<ApiResponse<any>>('/orders', data);
        return response.data;
    },

    updateStatus: async (id: string, data: { status: string; currentHubId?: string; description?: string; location?: string; photoUrl?: string }) => {
        const response = await api.patch<ApiResponse<any>>(`/orders/${id}/status`, data);
        return response.data;
    },

    addHistory: async (id: string, data: { eventType: string; description: string; location?: string; photoUrl?: string }) => {
        const response = await api.post<ApiResponse<any>>(`/orders/${id}/history`, data);
        return response.data;
    },

    listAttachments: async (id: string) => {
        const response = await api.get<ApiResponse<any[]>>(`/orders/${id}/attachments`);
        return response.data;
    },

    addAttachment: async (id: string, data: { file: string; filename: string; mimeType: string; category?: string }) => {
        const response = await api.post<ApiResponse<any>>(`/orders/${id}/attachments`, data);
        return response.data;
    },

    removeAttachment: async (id: string, attachmentId: string) => {
        const response = await api.delete<ApiResponse<{ id: string }>>(`/orders/${id}/attachments/${attachmentId}`);
        return response.data;
    },

    getFiscalDocSuggestion: async (orderId: string) => {
        const response = await api.get<
            ApiResponse<{
                suggested: 'CTE' | 'DCE';
                reason: string;
                allowedFreightDocType: 'CTE' | 'DCE' | null;
                blockingReason?: string;
                hasNfeKey: boolean;
                hasOutrasDeclaration?: boolean;
                hasCollectionDeclaration: boolean;
            }>
        >(`/orders/${orderId}/fiscal-doc-suggestion`);
        return response.data;
    },
};

// ========== HUB EXCEPTIONS (TSM O.S. — estação Exceções) ==========

export const hubExceptionsApi = {
    list: async (hubId?: string) => {
        const response = await api.get<ApiResponse<HubExceptionList>>('/hub/exceptions', { params: hubId ? { hubId } : undefined });
        return response.data;
    },
    acknowledge: async (id: string, hubId?: string) => {
        const response = await api.post<ApiResponse<unknown>>(`/hub/exceptions/${id}/acknowledge`, {}, { params: hubId ? { hubId } : undefined });
        return response.data;
    },
    resolve: async (id: string, resolutionNote: string, hubId?: string) => {
        const response = await api.post<ApiResponse<unknown>>(`/hub/exceptions/${id}/resolve`, { resolutionNote }, { params: hubId ? { hubId } : undefined });
        return response.data;
    },
};

// ========== HUB CARGO WORKSPACE API ==========

export const hubCargoApi = {
    convertAllTriage: async (hubId?: string) => {
        const response = await api.post<ApiResponse<{
            converted: number;
            failed: Array<{ id: string; message: string }>;
        }>>('/hub/cargo/triage/convert-all', hubId ? { hubId } : {});
        return response.data;
    },

    summary: async (hubId?: string) => {
        const response = await api.get<{
            success: true;
            data: HubCargoSummary;
            capabilities: HubCargoCapabilities;
        }>('/hub/cargo/summary', { params: hubId ? { hubId } : undefined });
        return response.data;
    },

    list: async (params: {
        bucket: HubCargoBucket;
        q?: string;
        limit?: number;
        offset?: number;
        withoutTrip?: boolean;
        sort?: 'recent' | 'oldest' | 'destination' | 'weight' | 'arrival';
        hubId?: string;
    }) => {
        const response = await api.get<PaginatedResponse<HubCargoItem>>(
            '/hub/cargo/items',
            { params },
        );
        return response.data;
    },

    resolve: async (code: string, hubId?: string) => {
        const response = await api.post<ApiResponse<HubCargoResolution>>(
            '/hub/cargo/resolve',
            { code, ...(hubId ? { hubId } : {}) },
        );
        return response.data;
    },

    /** Pedidos no estoque sem CT-e/minuta (emissão pedido a pedido ou em lote). */
    freightQueue: async (hubId?: string) => {
        const response = await api.get<ApiResponse<FreightQueueItem[]>>('/hub/cargo/freight-queue', {
            params: hubId ? { hubId } : undefined,
        });
        return response.data;
    },

    /** Fila de consolidação por próximo salto (G1). */
    queues: async (hubId?: string) => {
        const response = await api.get<ApiResponse<ConsolidationQueueGroup[]>>(
            '/hub/cargo/queues',
            { params: hubId ? { hubId } : undefined },
        );
        return response.data;
    },

    /** Monta a viagem a partir da fila; o servidor grava sugerido × final no ConsolidationFeedback. */
    consolidate: async (body: {
        groupKey: string;
        routeKey?: string;
        orderIds: string[];
        vehicleTypeId: string;
        hubId?: string;
        destHubId?: string;
        local?: boolean;
    }) => {
        const response = await api.post<ApiResponse<{
            manifestId: string;
            added: string[];
            failed: Array<{ orderId: string; message: string }>;
        }>>('/hub/cargo/queues/consolidate', body);
        return response.data;
    },
};

export const hubCoverageApi = {
    list: async (hubId: string) => {
        const response = await api.get<ApiResponse<HubCoverageEntry[]>>(`/hubs/${hubId}/coverage`);
        return response.data;
    },
    replace: async (
        hubId: string,
        entries: Array<{
            cityIbgeCode: string;
            leadTimeDays?: number;
            priority?: number;
            active?: boolean;
            pricingTableId?: string | null;
            tdeValue?: number | null;
            tdeUnit?: CoverageFeeUnit;
            tdeFixed?: number | null;
        }>,
    ) => {
        const response = await api.put<ApiResponse<HubCoverageEntry[]>>(`/hubs/${hubId}/coverage`, { entries });
        return response.data;
    },
};

export type HubRouteStop = {
    sequence: number;
    cityIbgeCode: string;
    cityName: string;
    state: string;
};

export type HubRoute = {
    id: string;
    name: string;
    notes: string | null;
    active: boolean;
    stops: HubRouteStop[];
};

export const hubRoutesApi = {
    list: async (hubId: string) => {
        const response = await api.get<ApiResponse<HubRoute[]>>(`/hubs/${hubId}/routes`);
        return response.data;
    },
    replace: async (hubId: string, payload: {
        routes: Array<{
            id?: string;
            name: string;
            notes?: string;
            active?: boolean;
            stops: Array<{ cityIbgeCode: string }>;
        }>;
    }) => {
        const response = await api.put<ApiResponse<HubRoute[]>>(`/hubs/${hubId}/routes`, payload);
        return response.data;
    },
};

// ========== INVOICES API ==========

export type InvoiceableOrder =
    | { id: string; nfNumber?: string | null; clientName?: string | null; accountId: string; amount: number; billable: true }
    | { id: string; nfNumber?: string | null; clientName?: string | null; amount: number; billable: false; reason: 'PAYER_WITHOUT_ACCOUNT' | 'PAYER_UNDEFINED'; payerPersonId: string | null; payerName: string | null };

export const invoicesApi = {
    eligibleOrders: async (params?: { limit?: number; offset?: number }) => {
        const response = await api.get<ApiResponse<InvoiceableOrder[]> & { pagination: { total: number; limit: number; offset: number; hasMore: boolean } }>('/invoices/eligible-orders', { params });
        return response.data;
    },
    /** Cria a conta de faturamento do pagador (sem credencial) e devolve o pedido já faturável. */
    preparePayer: async (orderId: string) => {
        const response = await api.post<ApiResponse<Extract<InvoiceableOrder, { billable: true }>>>('/invoices/prepare-payer', { orderId });
        return response.data;
    },
    createGroup: async (accountId: string, orderIds: string[], dueDate?: string) => {
        const response = await api.post<ApiResponse<unknown>>('/invoices/group', { accountId, orderIds, dueDate });
        return response.data;
    },
    receipts: async (id: string) => {
        const response = await api.get<ApiResponse<{ receipts: Array<{ id: string; amount: string; receivedAt: string; reference?: string | null; reversedAt?: string | null; reversalReason?: string | null }>; received: number; balance: number }>>(`/invoices/${id}/receipts`);
        return response.data;
    },
    addReceipt: async (id: string, data: { amount: number; reference?: string; evidenceStorageKey?: string; idempotencyKey: string }) => {
        const response = await api.post<ApiResponse<unknown>>(`/invoices/${id}/receipts`, data);
        return response.data;
    },
    reverseReceipt: async (id: string, receiptId: string, reason: string) => {
        const response = await api.post<ApiResponse<unknown>>(`/invoices/${id}/receipts/${receiptId}/reverse`, { reason });
        return response.data;
    },
    list: async (params?: { status?: string; accountId?: string; limit?: number; offset?: number }) => {
        const response = await api.get<ApiResponse<any[]>>('/invoices', { params });
        return response.data;
    },

    getById: async (id: string) => {
        const response = await api.get<ApiResponse<any>>(`/invoices/${id}`);
        return response.data;
    },

    create: async (data: {
        orderId?: string;
        demandId?: string;
        manifestId?: string;
        accountId: string;
        subtotal?: number;
        taxes?: number;
        discounts?: number;
        dueDate?: string;
        notes?: string;
    }) => {
        const response = await api.post<ApiResponse<any>>('/invoices', data);
        return response.data;
    },

    createBatch: async (invoices: Array<{
        orderId?: string;
        demandId?: string;
        manifestId?: string;
        accountId: string;
        subtotal: number;
        taxes?: number;
        discounts?: number;
        dueDate?: string;
        notes?: string;
    }>) => {
        const response = await api.post<ApiResponse<any[]>>('/invoices/batch', { invoices });
        return response.data;
    },

    updateStatus: async (id: string, data: { status: string; paidAt?: string }) => {
        const response = await api.patch<ApiResponse<any>>(`/invoices/${id}/status`, data);
        return response.data;
    },

    update: async (id: string, data: {
        subtotal?: number;
        taxes?: number;
        discounts?: number;
        dueDate?: string;
        notes?: string;
        pdfUrl?: string;
    }) => {
        const response = await api.patch<ApiResponse<any>>(`/invoices/${id}`, data);
        return response.data;
    }
};

export interface PayableRow {
    id: string;
    beneficiaryType: 'LINK' | 'PARTNER' | 'HUB' | 'OTHER';
    beneficiaryName: string;
    description: string;
    amount: string;
    dueDate: string;
    status: 'PENDING' | 'PAID' | 'CANCELLED';
    paid: number;
    balance: number;
    manifestId?: string | null;
}

export const payablesApi = {
    list: async () => (await api.get<ApiResponse<PayableRow[]>>('/payables')).data,
    settlementCandidates: async () => (await api.get<ApiResponse<Array<{ id: string; origin: string; destination: string; link?: { name: string } | null; freightAgreement?: { saldoLiquido: number } | null }>>>('/payables/settlement-candidates')).data,
    settlement: async (manifestId: string) => (await api.get<ApiResponse<unknown>>(`/payables/settlement/${manifestId}`)).data,
    fromManifest: async (manifestId: string, dueDate: string) => (await api.post<ApiResponse<PayableRow>>(`/payables/from-manifest/${manifestId}`, { dueDate })).data,
    create: async (data: { beneficiaryType: PayableRow['beneficiaryType']; beneficiaryName: string; beneficiaryDocument?: string; description: string; amount: number; dueDate: string }) => (await api.post<ApiResponse<PayableRow>>('/payables', data)).data,
    payments: async (id: string) => (await api.get<ApiResponse<{ payable: PayableRow & { payments: Array<{ id: string; amount: string; paidAt: string; reference?: string | null; reversedAt?: string | null; reversalReason?: string | null }> }; paid: number; balance: number }>>(`/payables/${id}/payments`)).data,
    addPayment: async (id: string, data: { amount: number; reference?: string; evidenceStorageKey?: string; idempotencyKey: string }) => (await api.post<ApiResponse<unknown>>(`/payables/${id}/payments`, data)).data,
    reversePayment: async (id: string, paymentId: string, reason: string) => (await api.post<ApiResponse<unknown>>(`/payables/${id}/payments/${paymentId}/reverse`, { reason })).data,
};

// ========== COST AGREEMENTS API (margem: custo do transportador e comissão do hub) ==========

export interface LinkCostAgreementRow {
    id: string;
    linkId: string;
    link?: { id: string; name: string };
    originCity: string;
    destinationCity: string;
    vehicleTypeCode: string;
    costMode: 'FLAT' | 'PER_M3' | 'PER_KG';
    flatRate: number;
    ratePerM3?: number | null;
    ratePerKg?: number | null;
    active: boolean;
    createdAt: string;
}

export interface HubCommissionAgreementRow {
    id: string;
    hubId: string;
    hub?: { id: string; name: string };
    handlingFeePerOrder: number;
    percentOfFreight?: number | null;
    active: boolean;
    createdAt: string;
}

export const costAgreementsApi = {
    listLink: async (params?: { active?: boolean }) => (await api.get<ApiResponse<LinkCostAgreementRow[]>>('/cost-agreements/link', { params: params?.active === undefined ? undefined : { active: String(params.active) } })).data,
    createLink: async (data: { linkId: string; originCity: string; destinationCity: string; vehicleTypeCode: string; costMode: 'FLAT' | 'PER_M3' | 'PER_KG'; flatRate: number; ratePerM3?: number | null; ratePerKg?: number | null }) => (await api.post<ApiResponse<LinkCostAgreementRow>>('/cost-agreements/link', data)).data,
    closeLink: async (id: string) => (await api.post<ApiResponse<LinkCostAgreementRow>>(`/cost-agreements/link/${id}/close`)).data,
    listHub: async (params?: { active?: boolean }) => (await api.get<ApiResponse<HubCommissionAgreementRow[]>>('/cost-agreements/hub', { params: params?.active === undefined ? undefined : { active: String(params.active) } })).data,
    createHub: async (data: { hubId: string; handlingFeePerOrder: number; percentOfFreight?: number | null }) => (await api.post<ApiResponse<HubCommissionAgreementRow>>('/cost-agreements/hub', data)).data,
    closeHub: async (id: string) => (await api.post<ApiResponse<HubCommissionAgreementRow>>(`/cost-agreements/hub/${id}/close`)).data,
};

// ========== PIPELINE API ==========

export const pipelineApi = {
    getColumns: async () => {
        const response = await api.get<ApiResponse<any[]>>('/pipeline/columns');
        return response.data;
    },

    createColumn: async (data: { name: string; color?: string; stage?: string; filters?: any }) => {
        const response = await api.post<ApiResponse<any>>('/pipeline/columns', data);
        return response.data;
    },

    updateColumn: async (id: string, data: { name?: string; color?: string; stage?: string; filters?: any; active?: boolean }) => {
        const response = await api.patch<ApiResponse<any>>(`/pipeline/columns/${id}`, data);
        return response.data;
    },

    deleteColumn: async (id: string) => {
        const response = await api.delete<ApiResponse<any>>(`/pipeline/columns/${id}`);
        return response.data;
    },

    reorderColumns: async (columnIds: string[]) => {
        const response = await api.patch<ApiResponse<any[]>>('/pipeline/columns/reorder', { columnIds });
        return response.data;
    },

    moveOpportunity: async (opportunityId: string, columnId: string) => {
        const response = await api.patch<ApiResponse<any>>(`/pipeline/opportunities/${opportunityId}/move-column`, { columnId });
        return response.data;
    }
};

// ========== CHAT MESSAGES API ==========

export const chatMessagesApi = {
    getBySession: async (sessionId: string) => {
        const response = await api.get<ApiResponse<{ session: any; messages: any[] }>>(`/chat/session/${sessionId}/messages`);
        return response.data;
    }
};

// ========== UPLOAD API ==========

export const uploadApi = {
    upload: async (
        fileBase64: string,
        filename: string,
        mimeType?: string,
        options?: { keyPrefix?: 'uploads/general' | 'branding/logos' }
    ) => {
        const response = await api.post<ApiResponse<{
            url: string;
            downloadUrl?: string;
            filename: string;
            storageKey?: string;
            bucket?: string;
            size?: number;
            checksum?: string;
            type?: 'IMAGE' | 'DOCUMENT' | 'OTHER';
        }>>('/upload', {
            file: fileBase64,
            filename,
            mimeType,
            ...(options?.keyPrefix ? { keyPrefix: options.keyPrefix } : {}),
        });
        return response.data;
    },
};

// ========== NF-e LOOKUP API ==========

// NF-e Lookup
export const nfeApi = {
  lookup: (chave: string, hubId?: string) =>
    api.get<{ success: boolean; data: {
      chave: string;
      uf: string;
      serie: string;
      numero: string;
      emissionDate: string;
      cnpjEmitente: string;
      emitenteRazaoSocial: string | null;
      emitenteTradeName: string | null;
      emitenteMunicipio: string | null;
      emitenteCep: string | null;
      emitenteLogradouro: string | null;
      emitenteNumero: string | null;
      emitenteBairro: string | null;
      emitenteIe: string | null;
      destinatario: {
        cnpj: string;
        razaoSocial: string | null;
        ie: string | null;
        municipio: string | null;
        uf: string | null;
        cep: string | null;
        logradouro: string | null;
        numero: string | null;
        bairro: string | null;
        /** `1`=contribuinte ICMS, `2`=isento de inscrição, `9`=não contribuinte. */
        indIEDest: string | null;
      } | null;
      transportador: { cnpj: string; razaoSocial: string | null; ie: string | null } | null;
      distribuicaoIndisponivel: { motivo: string; nextAllowedAt?: string; mensagem: string } | null;
      modelo: string;
    } }>(`/nfe/${encodeURIComponent(chave)}`, { params: hubId ? { hubId } : undefined }),
};

// ========== SYSTEM ALERTS API ==========

export const systemAlertsApi = {
    listOpen: async () => {
        const response = await api.get<{ success: boolean; data: Array<{
            id: string; category: string; severity: 'INFO' | 'WARNING' | 'CRITICAL'; title: string; message: string; createdAt: string;
        }> }>('/system-alerts', { params: { status: 'OPEN' } });
        return response.data;
    },
    resumeCteQueue: async (alertId: string) => {
        const response = await api.post<{ success: boolean; message?: string }>(`/system-alerts/${alertId}/resume-cte-queue`);
        return response.data;
    },
    resumeDistribuicaoNfeQueue: async (alertId: string) => {
        const response = await api.post<{ success: boolean; message?: string }>(`/system-alerts/${alertId}/resume-distribuicao-nfe-queue`);
        return response.data;
    },
    acknowledge: async (alertId: string) => {
        const response = await api.post<{ success: boolean }>(`/system-alerts/${alertId}/acknowledge`);
        return response.data;
    },
};

// ========== REPORTS API (somente leitura, ADMIN) ==========

export interface ReportPeriod { from: string; to: string }
export interface ReportExcluded { reason: string; count: number }
export interface ReportParams { from?: string; to?: string }

export interface TripsReportGroup {
    key: string; label: string; trips: number; tripsWithMargin: number;
    revenueNetCents: number; linkCostCents: number; hubCostCents: number; marginCents: number; marginPercent: number | null;
    avgOccupancyPercent: number | null; onTimeMeasured: number; onTimePercent: number | null;
}
export interface TripsReport {
    period: ReportPeriod;
    coverage: { tripsInPeriod: number; tripsAnalysed: number; truncated: boolean; limit: number };
    totals: {
        trips: number; tripsWithMargin: number; revenueNetCents: number; revenueRealizedCents: number; tripsWithEstimatedRevenue: number;
        linkCostCents: number; hubCostCents: number; marginCents: number; marginPercent: number | null; avgOccupancyPercent: number | null;
        onTimeMeasured: number; onTimeTrips: number; onTimePercent: number | null;
    };
    byRoute: TripsReportGroup[];
    byCarrier: TripsReportGroup[];
    trips: Array<{
        manifestId: string; route: string; carrierId: string | null; carrierName: string | null; completedAt: string;
        costComplete: boolean | null; revenueNetCents: number | null; revenueEstimated: boolean | null; linkCostCents: number | null;
        hubCostCents: number | null; marginCents: number | null; marginPercent: number | null; occupancyPercent: number | null;
        onTime: boolean | null; maxDelayMinutes: number | null;
    }>;
    excluded: ReportExcluded[];
}

export interface OrdersReport {
    period: ReportPeriod;
    coverage: { ordersDelivered: number; ordersAnalysed: number; truncated: boolean; limit: number };
    leadTime: { measured: number; avgHours: number | null; medianHours: number | null; p90Hours: number | null };
    onTime: { measured: number; onTime: number; percent: number | null; note: string };
    complete: { measured: number; complete: number; percent: number | null };
    stoppedByHub: Array<{ hubId: string; hubName: string | null; samples: number; totalHours: number; avgHours: number }>;
    excluded: ReportExcluded[];
}

export interface FinanceReport {
    period: ReportPeriod;
    asOf: string;
    totals: {
        invoicedCents: number; invoicesIssued: number; receivedCents: number; overdueOpenCents: number; overdueOpenInvoices: number;
        avgReceiptDays: number | null; paidToCarriersCents: number; openPayablesCents: number; openPayablesCount: number; openPayablesOverdueCents: number;
    };
    byClient: Array<{ accountId: string; accountName: string | null; invoicedCents: number; receivedCents: number; overdueCents: number }>;
    byMonth: Array<{ month: string; invoicedCents: number; receivedCents: number; paidToCarriersCents: number }>;
    truncatedSources: string[];
    excluded: ReportExcluded[];
}

export interface ExceptionsReport {
    period: ReportPeriod;
    coverage: { alertsAnalysed: number; truncated: boolean; limit: number };
    opened: number;
    resolved: number;
    resolvedBy: { system: number; person: number; unattributed: number };
    timeToResolve: { measured: number; avgHours: number | null; medianHours: number | null; p90Hours: number | null };
    withinDue: { measured: number; within: number; percent: number | null };
    backlogNow: { total: number; overdue: number };
    byCategory: Array<{ category: string; opened: number; resolved: number; avgHoursToResolve: number | null }>;
    byHub: Array<{ hubId: string; hubName: string | null; opened: number; resolved: number; avgHoursToResolve: number | null }>;
    excluded: ReportExcluded[];
}

export interface AutonomyBeforeAfter { samples: number; beforePercent: number | null; afterPercent: number | null }
export interface AutonomyReport {
    period: ReportPeriod;
    targetPercent: number;
    coverage: { feedbackAnalysed: number; truncated: boolean; limit: number };
    overall: { suggestions: number; accepted: number; modified: number; rejected: number; acceptedPercent: number | null; meetsTarget: boolean | null };
    byRoutine: Array<{
        routine: string; suggestions: number; accepted: number; modified: number; rejected: number; acceptedPercent: number | null;
        utilization: AutonomyBeforeAfter; margin: AutonomyBeforeAfter;
    }>;
    excluded: ReportExcluded[];
}

export const reportsApi = {
    trips: async (params?: ReportParams) => {
        const response = await api.get<{ success: boolean; data: TripsReport }>('/reports/trips', { params });
        return response.data;
    },
    orders: async (params?: ReportParams) => {
        const response = await api.get<{ success: boolean; data: OrdersReport }>('/reports/orders', { params });
        return response.data;
    },
    finance: async (params?: ReportParams) => {
        const response = await api.get<{ success: boolean; data: FinanceReport }>('/reports/finance', { params });
        return response.data;
    },
    exceptions: async (params?: ReportParams) => {
        const response = await api.get<{ success: boolean; data: ExceptionsReport }>('/reports/exceptions', { params });
        return response.data;
    },
    autonomy: async (params?: ReportParams) => {
        const response = await api.get<{ success: boolean; data: AutonomyReport }>('/reports/autonomy', { params });
        return response.data;
    },
};

export default api;
