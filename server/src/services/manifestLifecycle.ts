import {
    DemandStatus,
    ManifestStatus,
    ManifestTripType,
    OrderEventType,
    OrderStatus,
    FeedbackAction,
    Prisma,
    UserRole,
} from '@prisma/client';
import prisma from '../lib/prisma.js';
import { assertManifestVehiclesAvailableForDeparture } from './manifestVehicleService.js';
import { AppError } from '../middleware/errorHandler.js';
import { getManifestMargin, allocateLegCosts } from './pricingService.js';
import { getManifestReadiness } from './manifestReadinessService.js';
import { resolveDeliveryOutcomes } from './deliveryAttempts.js';
import { settleDeliveryLegs } from './deliveryOutcome.js';
import {
    emptyArrivalSummary,
    indexArrivals,
    receiveTransferLeg,
    type ArrivalMark,
    type ArrivalSummary,
} from './arrivalConference.js';
import {
    getManifestOrderEligibility,
    HUB_CARGO_ACTIVE_MANIFEST_STATUSES,
} from './hubCargo/hubCargoPolicy.js';

export const ACTIVE_MANIFEST_STATUSES: ManifestStatus[] = [
    'DRAFT',
    'PENDING_ACCEPT',
    'ACCEPTED',
    'IN_PROGRESS',
];

export const OPERATIONAL_TRIP_TYPES = ['TRANSFER', 'DELIVERY', 'TRANSFER_DELIVERY'] as const;
export type OperationalTripType = (typeof OPERATIONAL_TRIP_TYPES)[number];

export function assertOperationalTripType(tripType: ManifestTripType): OperationalTripType {
    if (tripType === 'TRANSFER' || tripType === 'DELIVERY' || tripType === 'TRANSFER_DELIVERY') {
        return tripType;
    }
    throw new AppError('Tipo de viagem não suportado nesta versão', 400);
}

export type CreateManifestInput = {
    vehicleTypeId: string;
    origin: string;
    destination: string;
    tripType: OperationalTripType;
    hubId?: string;
    destHubId?: string;
    stops?: Prisma.InputJsonValue;
};

export async function validateDestHubForTransfer(destHubId: string, originHubId?: string | null) {
    const destHub = await prisma.hub.findUnique({ where: { id: destHubId } });
    if (!destHub || !destHub.active) {
        throw new AppError('Hub destino não encontrado ou inativo', 400);
    }
    if (originHubId && destHubId === originHubId) {
        throw new AppError('Hub destino não pode ser igual ao hub de origem', 400);
    }
    return destHub;
}

export async function validateCreateManifestInput(input: CreateManifestInput) {
    const vehicleType = await prisma.vehicleType.findUnique({
        where: { id: input.vehicleTypeId },
    });
    if (!vehicleType) {
        throw new AppError('Vehicle type not found', 404);
    }

    let destHub: { id: string; code: string } | null = null;
    if (input.tripType === 'TRANSFER' || input.tripType === 'TRANSFER_DELIVERY') {
        if (!input.destHubId) {
            throw new AppError('destHubId é obrigatório para transferência entre unidades', 400);
        }
        destHub = await validateDestHubForTransfer(input.destHubId, input.hubId ?? null);
    }

    return { vehicleType, destHub };
}

/**
 * Transição de estado com comparação no próprio `where` (id + estado esperado): se outra requisição
 * já mudou o registro, o Prisma responde P2025 e a transação inteira é desfeita. Vira 409 para o operador.
 */
function isStaleStateError(error: unknown): boolean {
    return (error as { code?: string } | null)?.code === 'P2025';
}

async function guardStaleState<T>(run: () => Promise<T>, message: string): Promise<T> {
    try {
        return await run();
    } catch (error) {
        if (isStaleStateError(error)) throw new AppError(message, 409);
        throw error;
    }
}

const STALE_TRIP_MESSAGE = 'A viagem mudou de situação enquanto você confirmava. Atualize a página.';

/** Trava a linha da viagem até o fim da transação e devolve os totais gravados (não os lidos antes dela). */
async function lockManifestTotals(tx: Prisma.TransactionClient, manifestId: string): Promise<ManifestTotals & { status: ManifestStatus }> {
    const rows = await tx.$queryRaw<Array<ManifestTotals & { status: ManifestStatus }>>`
        SELECT "status", "totalWeight", "totalVolume", "totalValue" FROM "Manifest" WHERE "id" = ${manifestId} FOR UPDATE
    `;
    const row = rows[0];
    if (!row) throw new AppError('Manifest not found', 404);
    return row;
}

function orderEffectiveWeight(order: { demand: { weight: number; cubedWeight: number | null } }) {
    return Math.max(order.demand.weight, order.demand.cubedWeight ?? 0);
}

type ManifestTotals = { totalWeight: number; totalVolume: number; totalValue: number };

/** Totais do manifesto depois de retirar um pedido (regra unica de removeOrderFromManifest e da liberacao na chegada). */
function totalsAfterRemovingOrder(
    totals: ManifestTotals,
    order: { demand: { weight: number; cubedWeight: number | null; volume: number; nfValue: number } },
): ManifestTotals {
    return {
        totalWeight: Math.max(0, totals.totalWeight - orderEffectiveWeight(order)),
        totalVolume: Math.max(0, totals.totalVolume - order.demand.volume),
        totalValue: Math.max(0, totals.totalValue - order.demand.nfValue),
    };
}

export async function assertOrderNotInOtherActiveManifest(
    orderId: string,
    exceptManifestId: string
) {
    const activeLeg = await prisma.orderLeg.findFirst({
        where: {
            orderId,
            manifestId: { not: exceptManifestId },
            manifest: {
                status: { in: HUB_CARGO_ACTIVE_MANIFEST_STATUSES },
            },
        },
        select: { manifestId: true },
    });
    if (activeLeg) {
        throw new AppError(
            `Pedido já está planejado em outra viagem ativa (${activeLeg.manifestId}).`,
            409,
        );
    }
    return activeLeg;
}

function allocationOrderHistoryDescription(
    manifestId: string,
    tripType: ManifestTripType,
    destHubCode?: string | null
) {
    if (tripType === 'DELIVERY' || tripType === 'TRANSFER_DELIVERY') {
        return `Pedido alocado ao manifesto ${manifestId} para entrega final.`;
    }
    const hubLabel = destHubCode ?? 'destino';
    return `Pedido alocado ao manifesto ${manifestId} para transferência ao hub ${hubLabel}.`;
}

export async function addOrderToManifest(
    manifestId: string,
    orderId: string,
    actor: { userId: string; role: UserRole; adminId?: string },
    stopId?: string,
    options?: { recordFeedback?: boolean },
) {
    const recordFeedback = options?.recordFeedback ?? true;
    const manifest = await prisma.manifest.findUnique({
        where: { id: manifestId },
        include: { vehicleType: true, destHub: { select: { code: true } } },
    });

    if (!manifest) {
        throw new AppError('Manifest not found', 404);
    }
    if (manifest.status !== 'DRAFT') {
        throw new AppError('Cannot modify manifest in current status', 400);
    }

    let stopPurpose: 'TRANSFER' | 'DELIVERY' | null = null;
    let stopHubId: string | null = null;
    if (stopId) {
        const stop = await prisma.manifestStop.findUnique({ where: { id: stopId } });
        if (!stop || stop.manifestId !== manifestId) {
            throw new AppError('Parada não encontrada para este manifesto', 404);
        }
        if (stop.purpose !== 'TRANSFER' && stop.purpose !== 'DELIVERY') {
            throw new AppError('Para vincular carga à parada, defina a finalidade como transferência ou entrega.', 400);
        }
        if (stop.purpose === 'TRANSFER' && !stop.destHubId) {
            throw new AppError('Parada de transferência sem hub de descarga.', 400);
        }
        stopPurpose = stop.purpose;
        stopHubId = stop.destHubId;
    }

    const tripType = assertOperationalTripType(manifest.tripType);
    if (tripType === 'TRANSFER_DELIVERY' && !stopId) {
        throw new AppError('Viagem mista exige escolher uma parada de transferência ou entrega para cada pedido.', 400);
    }

    const order = await prisma.order.findUnique({
        where: { id: orderId },
        include: { demand: true },
    });

    if (!order) {
        throw new AppError('Order not found', 404);
    }

    // Check if already assigned to this manifest
    const existingLeg = await prisma.orderLeg.findUnique({
        where: {
            orderId_manifestId: { orderId, manifestId }
        }
    });
    if (existingLeg) {
        throw new AppError('Order is already assigned to this manifest', 400);
    }

    const conflict = await prisma.orderLeg.findFirst({
        where: {
            orderId,
            manifestId: { not: manifestId },
            manifest: { status: { in: HUB_CARGO_ACTIVE_MANIFEST_STATUSES } },
        },
        select: { manifestId: true },
    });
    const eligibility = getManifestOrderEligibility(manifest, order, conflict);
    if (!eligibility.eligible) {
        throw new AppError(eligibility.message ?? 'Pedido inelegível para esta viagem.', 409);
    }

    const effectiveWeight = orderEffectiveWeight(order);
    // Totais calculados sobre o que está gravado, com a linha da viagem travada (duas inclusões
    // simultâneas somavam sobre a mesma leitura e uma delas se perdia).
    let utilizationBefore = 0;
    let newTotalWeight = 0;
    let newTotalVolume = 0;
    let newTotalValue = 0;

    const historyDescription = allocationOrderHistoryDescription(
        manifestId,
        tripType,
        manifest.destHub?.code
    );

    await prisma.$transaction(async (tx) => {
        const current = await lockManifestTotals(tx, manifestId);
        if (current.status !== 'DRAFT') {
            throw new AppError('Cannot modify manifest in current status', 400);
        }
        utilizationBefore = current.totalWeight / manifest.vehicleType.maxWeight;
        newTotalWeight = current.totalWeight + effectiveWeight;
        newTotalVolume = current.totalVolume + order.demand.volume;
        newTotalValue = current.totalValue + order.demand.nfValue;

        if (newTotalWeight > manifest.vehicleType.maxWeight) {
            throw new AppError(
                `Exceeds weight capacity: ${newTotalWeight}kg / ${manifest.vehicleType.maxWeight}kg`,
                400
            );
        }
        if (newTotalVolume > manifest.vehicleType.maxVolume) {
            throw new AppError(
                `Exceeds volume capacity: ${newTotalVolume}m³ / ${manifest.vehicleType.maxVolume}m³`,
                400
            );
        }
        if (newTotalValue > manifest.vehicleType.maxValue) {
            throw new AppError(
                `Exceeds value limit: R$ ${newTotalValue} / R$ ${manifest.vehicleType.maxValue}`,
                400
            );
        }

        // Calculate marginBefore
        const marginBeforeStats = await getManifestMargin(manifestId, tx);
        const marginBefore = (marginBeforeStats.margin !== null && marginBeforeStats.revenue > 0)
            ? marginBeforeStats.margin / marginBeforeStats.revenue
            : null;

        // Find highest sequence number for this order
        const maxLeg = await tx.orderLeg.findFirst({
            where: { orderId },
            orderBy: { sequence: 'desc' }
        });
        const sequence = maxLeg ? maxLeg.sequence + 1 : 1;

        // Create OrderLeg
        await tx.orderLeg.create({
            data: {
                orderId,
                manifestId,
                sequence,
                legType: stopPurpose === 'DELIVERY' || (!stopPurpose && tripType === 'DELIVERY') ? 'ENTREGA' : 'TRANSFERENCIA',
                executedBy: manifest.linkId ? 'LINK' : 'HUB',
                originHubId: manifest.hubId,
                destHubId: stopPurpose === 'TRANSFER' ? stopHubId : stopPurpose === 'DELIVERY' ? null : manifest.destHubId,
                stopId: stopId ?? null,
            }
        });

        // Set manifestId on Order for legacy/read compatibility
        await tx.order.update({
            where: { id: orderId },
            data: { manifestId },
        });

        await tx.orderHistory.create({
            data: {
                orderId: orderId,
                eventType: 'NOTE',
                description: historyDescription,
                actorUserId: actor.userId,
            },
        });

        await tx.manifest.update({
            where: { id: manifestId },
            data: {
                totalWeight: newTotalWeight,
                totalVolume: newTotalVolume,
                totalValue: newTotalValue,
            },
        });

        // Recalculate and allocate costs
        await allocateLegCosts(manifestId, tx);

        // Calculate marginAfter
        const marginAfterStats = await getManifestMargin(manifestId, tx);
        const marginAfter = (marginAfterStats.margin !== null && marginAfterStats.revenue > 0)
            ? marginAfterStats.margin / marginAfterStats.revenue
            : null;

        // Write ConsolidationFeedback (a consolidação pela fila grava um feedback único da viagem)
        if (recordFeedback) await tx.consolidationFeedback.create({
            data: {
                adminId: actor.adminId || null,
                actorUserId: actor.userId,
                actorRole: actor.role,
                action: 'ACCEPTED',
                orderIds: [orderId],
                suggestedManifests: Prisma.JsonNull,
                finalManifests: Prisma.JsonNull,
                utilizationBefore,
                utilizationAfter: newTotalWeight / manifest.vehicleType.maxWeight,
                marginBefore,
                marginAfter,
            }
        });
    });

    const updated = await prisma.manifest.findUnique({
        where: { id: manifestId },
        include: {
            vehicleType: true,
            legs: { include: { order: { include: { demand: true } } } },
            destHub: true
        },
    });

    return {
        manifest: updated!,
        utilization: {
            weight: ((newTotalWeight / manifest.vehicleType.maxWeight) * 100).toFixed(1) + '%',
            volume: ((newTotalVolume / manifest.vehicleType.maxVolume) * 100).toFixed(1) + '%',
            value: ((newTotalValue / manifest.vehicleType.maxValue) * 100).toFixed(1) + '%',
        },
    };
}

export async function removeOrderFromManifest(
    manifestId: string,
    orderId: string,
    actor: { userId: string; role: UserRole; adminId?: string }
) {
    const manifest = await prisma.manifest.findUnique({
        where: { id: manifestId },
        include: { vehicleType: true },
    });

    if (!manifest) {
        throw new AppError('Manifest not found', 404);
    }
    if (manifest.status !== 'DRAFT') {
        throw new AppError('Cannot modify manifest in current status', 400);
    }

    const order = await prisma.order.findUnique({
        where: { id: orderId },
        include: { demand: true },
    });

    if (!order) {
        throw new AppError('Order not found', 404);
    }

    const leg = await prisma.orderLeg.findUnique({
        where: {
            orderId_manifestId: { orderId, manifestId }
        }
    });

    if (!leg) {
        throw new AppError('Order not assigned to this manifest', 404);
    }

    if (leg.startedAt || leg.completedAt) {
        throw new AppError('Cannot remove a leg that is already started or completed', 400);
    }

    await prisma.$transaction(async (tx) => {
        const current = await lockManifestTotals(tx, manifestId);
        if (current.status !== 'DRAFT') {
            throw new AppError('Cannot modify manifest in current status', 400);
        }

        // Calculate marginBefore
        const marginBeforeStats = await getManifestMargin(manifestId, tx);
        const marginBefore = (marginBeforeStats.margin !== null && marginBeforeStats.revenue > 0)
            ? marginBeforeStats.margin / marginBeforeStats.revenue
            : null;

        await tx.orderLeg.delete({
            where: {
                orderId_manifestId: { orderId, manifestId }
            }
        });

        // Unset legacy manifestId if it matches this manifest
        if (order.manifestId === manifestId) {
            await tx.order.update({
                where: { id: orderId },
                data: { manifestId: null },
            });
        }

        await tx.orderHistory.create({
            data: {
                orderId: orderId,
                eventType: 'NOTE',
                description: `Pedido removido do manifesto ${manifestId}`,
                actorUserId: actor.userId,
            },
        });

        const { totalWeight: newTotalWeight, totalVolume: newTotalVolume, totalValue: newTotalValue } =
            totalsAfterRemovingOrder(current, order);

        await tx.manifest.update({
            where: { id: manifestId },
            data: {
                totalWeight: newTotalWeight,
                totalVolume: newTotalVolume,
                totalValue: newTotalValue,
            },
        });

        // Recalculate and allocate costs
        await allocateLegCosts(manifestId, tx);

        // Calculate marginAfter
        const marginAfterStats = await getManifestMargin(manifestId, tx);
        const marginAfter = (marginAfterStats.margin !== null && marginAfterStats.revenue > 0)
            ? marginAfterStats.margin / marginAfterStats.revenue
            : null;

        // Write ConsolidationFeedback
        await tx.consolidationFeedback.create({
            data: {
                adminId: actor.adminId || null,
                actorUserId: actor.userId,
                actorRole: actor.role,
                action: 'MODIFIED',
                orderIds: [orderId],
                suggestedManifests: Prisma.JsonNull,
                finalManifests: Prisma.JsonNull,
                utilizationBefore: current.totalWeight / manifest.vehicleType.maxWeight,
                utilizationAfter: newTotalWeight / manifest.vehicleType.maxWeight,
                marginBefore,
                marginAfter,
            }
        });
    });
}

type ManifestWithLegs = Prisma.ManifestGetPayload<{
    include: {
        legs: {
            include: {
                order: {
                    include: {
                        demand: true;
                    };
                };
            };
        };
        destHub: { select: { id: true; code: true } };
        hub: { select: { id: true; code: true } };
    };
}>;

async function loadManifestForLifecycle(manifestId: string): Promise<ManifestWithLegs> {
    const manifest = await prisma.manifest.findUnique({
        where: { id: manifestId },
        include: {
            legs: {
                include: {
                    order: {
                        include: {
                            demand: true,
                        },
                    },
                },
            },
            destHub: { select: { id: true, code: true } },
            hub: { select: { id: true, code: true } },
        },
    });
    if (!manifest) {
        throw new AppError('Manifest not found', 404);
    }
    return manifest;
}

/**
 * Ao receber o pedido num hub, libera-o de planejamentos obsoletos de OUTRO hub (o pedido e a
 * fonte unica do estado fisico): remove pernas nao iniciadas de viagens DRAFT/PENDING_ACCEPT cuja
 * origem nao e o hub de chegada, recalcula os totais dessas viagens e desfaz o vinculo legado
 * Order.manifestId. Viagens ACCEPTED/IN_PROGRESS de outro hub NAO sao tocadas nem bloqueiam a
 * chegada: apenas registram uma nota no historico do pedido para revisao manual.
 * Deve rodar dentro da mesma transacao que marca o pedido como AT_HUB.
 */
async function releaseStaleHubPlanning(
    tx: Prisma.TransactionClient,
    params: {
        orderIds: string[];
        arrivalHubId: string;
        arrivalHubLabel: string;
        completedManifestId: string;
        actorUserId?: string | null;
    },
) {
    if (params.orderIds.length === 0) return;
    const otherLegs = await tx.orderLeg.findMany({
        where: {
            orderId: { in: params.orderIds },
            manifestId: { not: params.completedManifestId },
            manifest: { status: { in: HUB_CARGO_ACTIVE_MANIFEST_STATUSES } },
        },
        include: {
            order: { include: { demand: true } },
            manifest: {
                select: {
                    id: true,
                    status: true,
                    hubId: true,
                    totalWeight: true,
                    totalVolume: true,
                    totalValue: true,
                    hub: { select: { code: true } },
                },
            },
        },
    });

    const runningTotals = new Map<string, ManifestTotals>();
    const touchedManifestIds = new Set<string>();

    for (const leg of otherLegs) {
        const m = leg.manifest;
        if (!m.hubId || m.hubId === params.arrivalHubId) continue;
        const shortId = m.id.slice(0, 8);
        const originLabel = m.hub?.code ?? m.hubId;
        const removable = !leg.startedAt && (m.status === 'DRAFT' || m.status === 'PENDING_ACCEPT');

        if (!removable) {
            await tx.orderHistory.create({
                data: {
                    orderId: leg.orderId,
                    eventType: 'NOTE',
                    description: `Atenção: a carga chegou em ${params.arrivalHubLabel}, mas ainda consta na viagem ${m.status} ${shortId} de ${originLabel}. Revise esse planejamento.`,
                    actorUserId: params.actorUserId ?? null,
                },
            });
            continue;
        }

        await tx.orderLeg.delete({
            where: { orderId_manifestId: { orderId: leg.orderId, manifestId: m.id } },
        });
        if (leg.order.manifestId === m.id) {
            await tx.order.update({ where: { id: leg.orderId }, data: { manifestId: null } });
        }
        const next = totalsAfterRemovingOrder(runningTotals.get(m.id) ?? m, leg.order);
        runningTotals.set(m.id, next);
        touchedManifestIds.add(m.id);
        await tx.manifest.update({ where: { id: m.id }, data: next });
        await tx.orderHistory.create({
            data: {
                orderId: leg.orderId,
                eventType: 'NOTE',
                description: `Retirado da viagem em rascunho ${shortId} de ${originLabel}: a carga chegou em ${params.arrivalHubLabel}.`,
                actorUserId: params.actorUserId ?? null,
            },
        });
    }

    for (const id of touchedManifestIds) {
        await allocateLegCosts(id, tx);
    }
}

function startStatuses(tripType: OperationalTripType): {
    orderStatus: OrderStatus;
    demandDescription: string;
    orderEventType: OrderEventType;
} {
    if (tripType === 'DELIVERY' || tripType === 'TRANSFER_DELIVERY') {
        return {
            orderStatus: 'OUT_FOR_DELIVERY',
            demandDescription: 'Carga saiu para entrega final',
            orderEventType: 'OUT_FOR_DELIVERY',
        };
    }
    return {
        orderStatus: 'IN_TRANSIT',
        demandDescription: 'Carga em trânsito entre hubs',
        orderEventType: 'IN_TRANSIT',
    };
}

export async function startManifest(
    manifestId: string,
    options?: { kmSaida?: number; actor?: { userId: string; onBehalfOfLink?: boolean } },
) {
    const manifest = await loadManifestForLifecycle(manifestId);

    if (manifest.status !== 'ACCEPTED') {
        throw new AppError('Manifest not found or not in accepted status', 400);
    }

    await assertManifestVehiclesAvailableForDeparture(manifestId);
    const readiness = await getManifestReadiness(manifestId);
    if (!readiness.canStart) {
        throw new AppError(`Saída bloqueada: ${readiness.issues.filter((item) => item.severity === 'blocking').map((item) => item.message).join(' ')}`, 422);
    }

    const tripType = assertOperationalTripType(manifest.tripType);

    // Verify invariant: none of the orders should have another leg IN_PROGRESS
    for (const leg of manifest.legs) {
        const orderId = leg.orderId;
        const activeLeg = await prisma.orderLeg.findFirst({
            where: {
                orderId,
                manifestId: { not: manifestId },
                manifest: {
                    status: 'IN_PROGRESS'
                }
            }
        });
        if (activeLeg) {
            throw new AppError(`Pedido ${leg.order.nfNumber ?? orderId} já está em trânsito em outro manifesto.`, 400);
        }
    }

    await guardStaleState(() => prisma.$transaction(async (tx) => {
        await tx.manifest.update({
            where: { id: manifestId, status: 'ACCEPTED' },
            data: {
                status: 'IN_PROGRESS',
                startedAt: new Date(),
                ...(options?.kmSaida != null ? { kmSaida: options.kmSaida } : {}),
            },
        });

        await tx.orderLeg.updateMany({
            where: { manifestId },
            data: { startedAt: new Date() }
        });

        await tx.manifestStop.updateMany({
            where: { manifestId },
            data: { startedAt: new Date() }
        });

        for (const leg of manifest.legs) {
            const statuses = startStatuses(leg.legType === 'ENTREGA' ? 'DELIVERY' : leg.legType === 'TRANSFERENCIA' ? 'TRANSFER' : tripType);
            await tx.order.update({
                where: { id: leg.orderId },
                data: { status: statuses.orderStatus },
            });
            await tx.orderHistory.create({
                data: {
                    orderId: leg.orderId,
                    eventType: statuses.orderEventType,
                    description: options?.actor?.onBehalfOfLink
                        ? `${statuses.demandDescription} (saída registrada pelo hub em nome do transportador)`
                        : statuses.demandDescription,
                    location: manifest.origin,
                    actorUserId: options?.actor?.userId ?? null,
                },
            });
        }
    }), STALE_TRIP_MESSAGE);
}

export type CompleteOptions = { kmChegada?: number; arrivals?: ArrivalMark[] };
export type CompleteResult = { arrivals: ArrivalSummary | null; allStopsCompleted?: boolean };

function assertNoArrivalsForDelivery(arrivals: ArrivalMark[] | undefined) {
    if (arrivals?.length) throw new AppError('A conferência de chegada só vale para transferência; em entrega registre as tentativas de cada pedido.', 400);
}

export async function completeManifest(
    manifestId: string,
    actor?: { userId: string; role: UserRole; adminId?: string },
    options?: CompleteOptions
): Promise<CompleteResult> {
    // Apenas paradas com pedidos vinculados controlam conclusão por descarga.
    // Pontos manuais de percurso sem pernas são declarativos e não bloqueiam a viagem.
    const stops = await prisma.manifestStop.findMany({
        where: { manifestId, legs: { some: {} } },
        select: { id: true },
    });
    if (stops.length === 1) {
        const done = await completeManifestStop(manifestId, stops[0].id, actor, options);
        return { arrivals: done.arrivals, allStopsCompleted: done.allStopsCompleted };
    }
    if (stops.length > 1) {
        throw new AppError(
            'Esta viagem tem múltiplas paradas — conclua cada parada individualmente (PATCH /manifests/:id/stops/:stopId/complete).',
            400
        );
    }

    // stops.length === 0: manifesto sem descargas vinculadas. Pontos de percurso opcionais
    // podem existir, mas a conclusão permanece no destino principal.
    const manifest = await loadManifestForLifecycle(manifestId);

    if (manifest.status !== 'IN_PROGRESS') {
        throw new AppError('Manifest not found or not in progress', 400);
    }

    const tripType = assertOperationalTripType(manifest.tripType);
    const now = new Date();
    if (manifest.legacyRef?.startsWith('legado:viagem:')) {
        const settings = await prisma.operationSettings.findUnique({ where: { id: 'global' }, select: { legacyCutoverAt: true } });
        if (!settings?.legacyCutoverAt || settings.legacyCutoverAt > now) {
            throw new AppError('Registre a virada do Lonngren antes de concluir uma viagem legada no TSM.', 422);
        }
        if (tripType === 'TRANSFER' && !manifest.destHubId) {
            if (actor?.role !== 'ADMIN') throw new AppError('Só ADMIN pode concluir viagem legada sem hub de destino.', 403);
            if (options?.arrivals?.length) throw new AppError('Configure o hub de destino para registrar a conferência das cargas.', 422);
            await guardStaleState(() => prisma.$transaction(async (tx) => {
                await tx.manifest.update({
                    where: { id: manifestId, status: 'IN_PROGRESS' },
                    data: { status: 'COMPLETED', completedAt: now, ...(options?.kmChegada != null ? { kmChegada: options.kmChegada } : {}) },
                });
                await tx.orderLeg.updateMany({ where: { manifestId }, data: { completedAt: now } });
                await tx.fiscalClosureTask.upsert({ where: { manifestId }, create: { manifestId }, update: { status: 'PENDING', reason: null } });
            }), STALE_TRIP_MESSAGE);
            return { arrivals: null };
        }
    }

    if (tripType !== 'TRANSFER') assertNoArrivalsForDelivery(options?.arrivals);
    if (tripType === 'TRANSFER_DELIVERY') throw new AppError('Viagem mista sem paradas de descarga definidas; regularize os trechos antes de concluir.', 422);
    const deliveryOutcomes = tripType === 'DELIVERY'
        ? await resolveDeliveryOutcomes(manifest.legs.map((leg) => leg.id))
        : new Map();

    if (tripType === 'TRANSFER') {
        if (!manifest.destHubId) {
            throw new AppError('destHubId é obrigatório para concluir viagem TRANSFER', 400);
        }

        const destCode = manifest.destHub?.code ?? manifest.destHubId;
        const arrivalIndex = indexArrivals(options?.arrivals, manifest.legs.map((leg) => leg.orderId));
        const summary = emptyArrivalSummary();

        await guardStaleState(() => prisma.$transaction(async (tx) => {
            await tx.manifest.update({
                where: { id: manifestId, status: 'IN_PROGRESS' },
                data: {
                    status: 'COMPLETED',
                    completedAt: now,
                    ...(options?.kmChegada != null ? { kmChegada: options.kmChegada } : {}),
                },
            });

            await tx.orderLeg.updateMany({
                where: { manifestId },
                data: { completedAt: now }
            });

            const arrivedOrderIds: string[] = [];
            for (const leg of manifest.legs) {
                const arrived = await receiveTransferLeg(tx, {
                    leg,
                    mark: arrivalIndex.get(leg.orderId),
                    manifest: { id: manifestId, hubId: manifest.hubId, hubLabel: manifest.hub?.code ?? manifest.hubId ?? 'hub de origem' },
                    arrivalHub: { id: manifest.destHubId!, label: destCode },
                    location: manifest.destination,
                    actorUserId: actor?.userId ?? null,
                    now,
                    summary,
                });
                if (arrived) arrivedOrderIds.push(leg.orderId);
            }

            await releaseStaleHubPlanning(tx, {
                orderIds: arrivedOrderIds,
                arrivalHubId: manifest.destHubId!,
                arrivalHubLabel: destCode,
                completedManifestId: manifestId,
                actorUserId: actor?.userId ?? null,
            });

            // Final cost allocation update
            await allocateLegCosts(manifestId, tx);
            await tx.fiscalClosureTask.upsert({ where: { manifestId }, create: { manifestId }, update: { status: 'PENDING', reason: null } });
        }), STALE_TRIP_MESSAGE);
        return { arrivals: summary };
    }

    // tripType === 'DELIVERY' | 'TRANSFER_DELIVERY'
    let deliveredCount = 0;
    await guardStaleState(() => prisma.$transaction(async (tx) => {
        await tx.manifest.update({
            where: { id: manifestId, status: 'IN_PROGRESS' },
            data: {
                status: 'COMPLETED',
                completedAt: now,
                ...(options?.kmChegada != null ? { kmChegada: options.kmChegada } : {}),
            },
        });

        await tx.orderLeg.updateMany({
            where: { manifestId },
            data: { completedAt: now }
        });

        const settled = await settleDeliveryLegs(tx, {
            legs: manifest.legs,
            outcomes: deliveryOutcomes,
            hubId: manifest.hubId,
            hubLabel: manifest.hub?.code ?? manifest.hubId ?? 'hub de origem',
            location: manifest.destination,
            deliveredDescription: 'Carga entregue ao destinatário',
            actorUserId: actor?.userId ?? null,
            now,
        });
        deliveredCount = settled.deliveredCount;

        // Final cost allocation update
        await allocateLegCosts(manifestId, tx);
        await tx.fiscalClosureTask.upsert({ where: { manifestId }, create: { manifestId }, update: { status: 'PENDING', reason: null } });
    }), STALE_TRIP_MESSAGE);

    if (manifest.linkId && deliveredCount > 0) {
        await prisma.link.update({
            where: { id: manifest.linkId },
            data: { deliveryCount: { increment: deliveredCount } },
        });
    }
    return { arrivals: null };
}

/**
 * Finaliza o manifesto (status COMPLETED) depois que todas as suas ManifestStop foram
 * concluídas. Roda dentro da transação que conclui a última parada (o custo das pernas já foi
 * rateado ali) e só passa se a viagem ainda estiver em andamento.
 */
async function finalizeManifestCompletion(tx: Prisma.TransactionClient, manifestId: string, completedAt: Date, kmChegada?: number) {
    await tx.manifest.update({
        where: { id: manifestId, status: 'IN_PROGRESS' },
        data: {
            status: 'COMPLETED',
            completedAt,
            ...(kmChegada != null ? { kmChegada } : {}),
        },
    });
    await tx.fiscalClosureTask.upsert({ where: { manifestId }, create: { manifestId }, update: { status: 'PENDING', reason: null } });
}

/**
 * Conclui uma parada/descarga específica da viagem (Fatia B). Só os pedidos daquela parada
 * mudam de estado — as demais paradas continuam pendentes. Quando a última parada pendente é
 * concluída, o manifesto inteiro vira COMPLETED (via finalizeManifestCompletion).
 */
export async function completeManifestStop(
    manifestId: string,
    stopId: string,
    actor?: { userId: string; role: UserRole; adminId?: string },
    options?: CompleteOptions
): Promise<{ allStopsCompleted: boolean; arrivals: ArrivalSummary | null }> {
    const manifest = await prisma.manifest.findUnique({ where: { id: manifestId }, include: { hub: { select: { id: true, code: true } } } });
    if (!manifest) {
        throw new AppError('Manifest not found', 404);
    }
    if (manifest.status !== 'IN_PROGRESS') {
        throw new AppError('Manifest not found or not in progress', 400);
    }

    const stop = await prisma.manifestStop.findUnique({
        where: { id: stopId },
        include: {
            destHub: { select: { id: true, code: true } },
            legs: { include: { order: true } },
        },
    });
    if (!stop || stop.manifestId !== manifestId) {
        throw new AppError('Parada não encontrada para este manifesto', 404);
    }
    if (stop.completedAt) {
        throw new AppError('Esta parada já foi concluída', 400);
    }

    const tripType = assertOperationalTripType(manifest.tripType);
    const now = new Date();

    const isTransfer = stop.purpose === 'TRANSFER';
    const isDelivery = stop.purpose === 'DELIVERY';
    if (stop.legs.length > 0 && !isTransfer && !isDelivery) {
        throw new AppError('Defina a finalidade da descarga como transferência ou entrega.', 400);
    }
    if (isTransfer && !stop.destHubId) {
        throw new AppError('Parada de transferência sem hub de destino definido.', 400);
    }
    if (isDelivery) assertNoArrivalsForDelivery(options?.arrivals);
    const deliveryOutcomes = isDelivery
        ? await resolveDeliveryOutcomes(stop.legs.map((leg) => leg.id))
        : new Map();
    let deliveredCount = 0;
    const arrivalIndex = indexArrivals(options?.arrivals, stop.legs.map((leg) => leg.orderId));
    const summary = emptyArrivalSummary();
    const arrivedOrderIds: string[] = [];

    let allStopsCompleted = false;
    await guardStaleState(() => prisma.$transaction(async (tx) => {
        await tx.manifestStop.update({
            where: { id: stopId, completedAt: null },
            data: { completedAt: now },
        });

        await tx.orderLeg.updateMany({
            where: { stopId },
            data: { completedAt: now },
        });

        if (isDelivery) {
            const settled = await settleDeliveryLegs(tx, {
                legs: stop.legs,
                outcomes: deliveryOutcomes,
                hubId: manifest.hubId,
                hubLabel: manifest.hub?.code ?? manifest.hubId ?? 'hub de origem',
                location: stop.destinationLabel ?? manifest.destination,
                deliveredDescription: `Carga entregue ao destinatário${stop.destinationLabel ? ` (${stop.destinationLabel})` : ''}.`,
                actorUserId: actor?.userId ?? null,
                now,
            });
            deliveredCount = settled.deliveredCount;
        }

        if (isTransfer) {
            for (const leg of stop.legs) {
                const arrived = await receiveTransferLeg(tx, {
                    leg,
                    mark: arrivalIndex.get(leg.orderId),
                    manifest: { id: manifestId, hubId: manifest.hubId, hubLabel: manifest.hub?.code ?? manifest.hubId ?? 'hub de origem' },
                    arrivalHub: { id: stop.destHubId!, label: stop.destHub?.code ?? stop.destHubId! },
                    location: stop.destinationLabel ?? manifest.destination,
                    actorUserId: actor?.userId ?? null,
                    now,
                    summary,
                });
                if (arrived) arrivedOrderIds.push(leg.orderId);
            }
        }

        if (isTransfer && stop.destHubId) {
            await releaseStaleHubPlanning(tx, {
                orderIds: arrivedOrderIds,
                arrivalHubId: stop.destHubId,
                arrivalHubLabel: stop.destHub?.code ?? stop.destHubId,
                completedManifestId: manifestId,
                actorUserId: actor?.userId ?? null,
            });
        }

        await allocateLegCosts(manifestId, tx);

        // Última descarga com pedidos: a viagem fecha na MESMA transação. Antes eram duas; se a segunda
        // falhasse, a parada ficava concluída e a viagem presa em andamento, sem como repetir.
        if (stop.legs.length > 0) {
            const pendingStops = await tx.manifestStop.count({
                where: { manifestId, completedAt: null, legs: { some: {} } },
            });
            if (pendingStops === 0) {
                await finalizeManifestCompletion(tx, manifestId, now, options?.kmChegada);
                allStopsCompleted = true;
            }
        }
    }), 'Esta parada já foi concluída ou a viagem mudou de situação. Atualize a página.');

    if (isDelivery && manifest.linkId && deliveredCount > 0) {
        await prisma.link.update({
            where: { id: manifest.linkId },
            data: { deliveryCount: { increment: deliveredCount } },
        });
    }

    // Um ponto de percurso sem pedidos não é uma descarga e não finaliza o manifesto.
    if (stop.legs.length === 0) {
        return { allStopsCompleted: false, arrivals: null };
    }

    return { allStopsCompleted, arrivals: isTransfer ? summary : null };
}
