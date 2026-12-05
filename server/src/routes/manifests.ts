import { replaceManifestDrivers } from '../services/manifestDriverAssignments.js';
import { applyTripCompositionDefaults, resolveTripCompositionDefaults } from '../services/tripCompositionDefaults.js';
import { normalizePlate } from '../services/vehicleUnitRules.js';
import { ensureEfreteIntegratorPerson } from '../services/efrete/ensureEfreteIntegratorPerson.js';
import { validateSelectedAddress } from '../services/selectedCity.js';
import { freightDocState, type FreightDocState } from '../services/freight/freightDocRules.js';
import { selectedManifestCity } from '../services/manifestSelectedCity.js';
import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { recordManualAverbacaoNote } from '../services/averbacao/mdfeAverbacao.js';
import prisma from '../lib/prisma.js';
import { arrivalsSchema } from '../services/arrivalConference.js';
import { AppError } from '../middleware/errorHandler.js';
import { authenticate, authorize, AuthRequest } from '../middleware/auth.js';
import { isAcbrCredentialsConfigured } from '../services/acbr/acbrConfig.js';
import { emitMdfesForManifest } from '../services/acbr/acbrMdfeEmit.js';
import { archiveMdfePdf } from '../services/acbr/acbrMdfePdf.js';
import { summarizeMdfeEmission } from '../services/acbr/mdfeUfPlan.js';
import { describeOpenMdfe, findOpenMdfeForManifest } from '../services/fiscal/mdfeOpenByPlate.js';
import { getManifestMargin } from '../services/pricingService.js';
import { upsertFreightAgreement } from '../services/manifestFreightAgreementService.js';
import { getManifestTripPriceEstimate } from '../services/manifestTripPriceEstimateService.js';
import { isEfreteCredentialsConfigured, normalizeEfreteEnvironment, resolveCiotContratante, resolveMatrizCnpj } from '../services/efrete/efreteConfig.js';
import { getCiotJobEmitterId, resolveCiotFiscalEmitter } from '../services/efrete/ciotFiscalEmitter.js';
import { ciotCompositionFlag, emitCiotSchema, validateCiotPersonAddress, validateCiotPreflight } from '../services/efrete/ciotPreflight.js';
import { splitPhone } from '../services/efrete/efreteUtil.js';
import { suggestCiotTipoViagem } from '../services/efrete/ciotTipoViagemRule.js';
import { ciotSuggestionDefaults } from '../services/efrete/ciotSuggestionDefaults.js';
import { suggestCiotRecipient } from '../services/ciotRecipient.js';
import { manifestArrivalRouter } from './manifestArrival.js';
import { getManifestAnttSuggestion } from '../services/manifestAnttSuggestion.js';
import { ciotOperationEnvironment, createCiotProvider } from '../services/ciotProvider.js';
import { ailogAccessKeyFor, AilogApiError } from '../services/ailog/ailogCiotProvider.js';
import { mapAilogPayment } from '../services/ailog/ailogCiotMapper.js';
import { getObjectDownloadUrl } from '../lib/objectStorage.js';
import { enqueueCiotEmissionJob } from '../services/queues/ciotEmissionQueue.js';
import { resolveCiotRouteCeps } from '../services/efrete/ciotRouteCeps.js';
import { ciotNotasFiscaisFromLegs, type StoredCiotRequestData } from '../services/queues/ciotEmissionJobInput.js';
import { getManifestReadiness } from '../services/manifestReadinessService.js';
import { ciotDispensaSchema, ciotDispensaWarningForManifest, dispenseManifestCiot, undoManifestCiotDispensa } from '../services/manifestCiotDispensa.js';
import { ensureTripEmitter } from '../services/fiscal/resolveDefaultTripEmitter.js';
import { createManifestDraft } from '../services/manifestCreate.js';
import { manifestVehiclesSchema, setManifestVehicles, clearManifestVehicles, publishManifestOffer } from '../services/manifestVehicleService.js';
import { cancelManifest, deleteEmptyManifest, getPlanningActions, reopenAcceptedManifest, requestManifestCorrection, resolveManifestCorrection } from '../services/manifestPlanningChanges.js';
import { listManifestDeliveryProgress, recordDeliveryAttempt } from '../services/deliveryAttempts.js';
import { manifestScope, resourceGuard, uuidParam } from '../middleware/resourceAccess.js';
import { linkVehicleInclude, manifestVehicleAssignmentsInclude } from '../services/vehicleUnitService.js';
import { compositionIssues, describeUnitIssues, resolveManifestComposition, tractionRntrc } from '../services/vehicleUnitRules.js';
import {
    addOrderToManifest,
    assertOperationalTripType,
    completeManifest,
    completeManifestStop,
    OPERATIONAL_TRIP_TYPES,
    removeOrderFromManifest,
    startManifest,
    validateCreateManifestInput,
} from '../services/manifestLifecycle.js';

function mapManifestLegsToDemands(manifest: any) {
    if (!manifest) return null;
    const demands = (manifest.legs || []).map((leg: any) => {
        if (!leg.order || !leg.order.demand) return null;
        return {
            ...leg.order.demand,
            client: leg.order.demand.client,
            order: {
                id: leg.order.id,
                status: leg.order.status,
                nfNumber: leg.order.nfNumber,
                origemPrestacao: leg.order.origemPrestacao,
                fimPrestacao: leg.order.fimPrestacao,
                remetentePerson: leg.order.remetentePerson,
                destinatarioPerson: leg.order.destinatarioPerson,
                invoices: leg.order.invoicesRel ?? [],
            }
        };
    }).filter(Boolean);

    const demandsCount = demands.length;
    const { legs, _count, ...rest } = manifest;
    return {
        ...rest,
        demands,
        _count: _count ? { ..._count, demands: demandsCount } : undefined
    };
}

const router = Router();

// Anti-IDOR: HUB só viagens do próprio depósito (origem/destino/parada); LINK só as suas; CLIENT nunca.
router.use(uuidParam(), ...resourceGuard('manifest'));
router.use('/:id', manifestArrivalRouter); // PATCH /:id/arrive e /:id/stops/:stopId/arrive

const operationalTripTypeSchema = z.enum(OPERATIONAL_TRIP_TYPES);

/**
 * Quem está agindo sobre a execução da viagem: o próprio transportador (LINK atribuído) ou,
 * em nome dele, a torre (ADMIN) ou o hub de ORIGEM — nunca o hub de destino (NORTE #24).
 */
async function resolveTripActor(
    req: AuthRequest,
    manifest: { linkId: string | null; hubId: string | null },
): Promise<{ asLink: boolean; onBehalf: boolean }> {
    const roles = req.user!.roles;
    if (roles.includes('LINK')) {
        const link = await prisma.link.findFirst({ where: { userId: req.user!.id }, select: { id: true } });
        if (link && manifest.linkId === link.id) return { asLink: true, onBehalf: false };
    }
    const isOriginHub = roles.includes('HUB') && Boolean(req.user!.hubId) && manifest.hubId === req.user!.hubId;
    return { asLink: false, onBehalf: roles.includes('ADMIN') || isOriginHub };
}

// Validation schemas
const manifestSchema = z
    .object({
        vehicleTypeId: z.string().uuid('Invalid vehicle type ID'),
        origin: z.string().min(1, 'Origin is required'),
        originCity: z.string().min(1).optional(),
        originState: z.string().length(2).optional(),
        originCityIbgeCode: z.string().min(1).optional(),
        destination: z.string().min(1, 'Destination is required'),
        destinationCity: z.string().min(1).optional(),
        destinationState: z.string().length(2).optional(),
        destinationCityIbgeCode: z.string().min(1).optional(),
        startsWithCollection: z.boolean().default(false),
        tripType: operationalTripTypeSchema.default('TRANSFER'),
        hubId: z.string().uuid().optional(),
        destHubId: z.string().uuid().optional(),
        stops: z
            .array(
                z.object({
                    city: z.string(),
                    order: z.number(),
                })
            )
            .optional(),
    })
    .superRefine((data, ctx) => {
        if ((data.tripType === 'TRANSFER' || data.tripType === 'TRANSFER_DELIVERY') && !data.destHubId) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'Selecione o Hub ou filial da transferência',
                path: ['destHubId'],
            });
        }
    });

// GET /api/manifests - List manifests
router.get('/', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const { status, linkId, hubId, includeArchived } = req.query;

        manifestScope(req.user!); // CLIENT (sem HUB/LINK/ADMIN) → 403
        const andConditions: Prisma.ManifestWhereInput[] = [];

        if (req.user!.roles.includes('LINK')) {
            const link = await prisma.link.findFirst({ where: { userId: req.user!.id } });
            if (!link) throw new AppError('Link profile not found', 404);
            andConditions.push({ linkId: link.id });
        } else if (linkId) {
            andConditions.push({ linkId: linkId as string });
        }

        // HUB sees manifests where it é origem, destino singular (legado) ou destino de alguma parada
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && req.user!.hubId) {
            andConditions.push({
                OR: [
                    { hubId: req.user!.hubId },
                    { destHubId: req.user!.hubId },
                    { tripStops: { some: { destHubId: req.user!.hubId } } },
                ],
            });
        } else if (hubId) {
            andConditions.push({ hubId: hubId as string });
        }

        if (status) andConditions.push({ status: status as any });
        if (includeArchived !== 'true' && status !== 'CANCELLED') andConditions.push({ archivedAt: null });

        const manifests = await prisma.manifest.findMany({
            where: andConditions.length > 0 ? { AND: andConditions } : {},
            include: {
                vehicleType: true,
                link: {
                    select: {
                        id: true, name: true, phone: true, document: true, vehiclePlate: true,
                        rntrc: true, carrierType: true, vehicleAxles: true, vehicleChassi: true, vehicleRenavam: true,
                        trailerPlate: true, trailer2Plate: true, trailer3Plate: true, ...linkVehicleInclude,
                    },
                },
                driver: { select: { id: true, name: true, document: true, cnhNumber: true, birthDate: true } },
                hub: {
                    select: { name: true, code: true }
                },
                destHub: {
                    select: { name: true, code: true }
                },
                fiscalDocuments: { orderBy: { createdAt: 'desc' } },
                vehicleAssignments: manifestVehicleAssignmentsInclude,
                cancelledLegs: { orderBy: { createdAt: 'asc' }, include: { order: { select: { id: true, status: true, nfNumber: true } } } },
                corrections: { orderBy: { createdAt: 'desc' } },
                freightAgreement: true,
                tripStops: {
                    orderBy: { sequence: 'asc' },
                    include: { destHub: { select: { id: true, name: true, code: true } } },
                },
                legs: {
                    include: {
                        order: {
                            include: {
                                remetentePerson: {
                                    select: { id: true, legalName: true, tradeName: true, document: true, city: true, state: true },
                                },
                                destinatarioPerson: {
                                    select: { id: true, legalName: true, tradeName: true, document: true, city: true, state: true },
                                },
                                invoicesRel: {
                                    orderBy: { createdAt: 'asc' },
                                    select: {
                                        id: true,
                                        type: true,
                                        nfNumber: true,
                                        nfKey: true,
                                        volumes: true,
                                        weight: true,
                                        cubedVolume: true,
                                        value: true,
                                    },
                                },
                                demand: {
                                    select: { id: true, origin: true, destination: true, commodity: true, weight: true, volume: true, nfValue: true, status: true }
                                }
                            }
                        }
                    }
                },
                _count: {
                    select: { legs: true }
                }
            },
            orderBy: { createdAt: 'desc' },
        });

        const canSeeMargin = req.user!.roles.some((role) => role === 'ADMIN' || role === 'HUB');
        const mappedManifests = manifests.map(mapManifestLegsToDemands);
        const dataWithMargins = await Promise.all(
            mappedManifests.map(async (m: any) => {
                // Receita, custo e margem são da TSM: o transportador (LINK sem papel de gestão) não os recebe.
                const marginInfo = canSeeMargin ? await getManifestMargin(m.id) : {};
                return {
                    ...m,
                    ...marginInfo,
                };
            })
        );

        res.json({
            success: true,
            data: dataWithMargins,
        });
    } catch (error) {
        next(error);
    }
});

// GET /api/manifests/:id
router.get('/:id', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;

        // Rascunho sem emitente se corrige sozinho quando só há uma escolha possível (idempotente).
        // Antes da leitura, para o updatedAt devolvido já refletir a gravação (concorrência otimista).
        if (req.user!.roles.includes('ADMIN') || req.user!.roles.includes('HUB')) {
            await ensureTripEmitter(id).catch(() => null);
            await applyTripCompositionDefaults(id).catch(() => null);
        }

        const manifest = await prisma.manifest.findUnique({
            where: { id: id },
            include: {
                vehicleType: true,
                link: { include: { vehicleType: true, person: { include: { paymentAccounts: { where: { isPrimary: true } } } }, ...linkVehicleInclude } },
                driver: { include: { person: true } },
                driverAssignments: { orderBy: { sequence: 'asc' }, include: { driver: { include: { person: true } } } },
                hub: true,
                destHub: { include: { person: true } },
                fiscalEmitter: true,
                fiscalDocuments: { orderBy: { createdAt: 'desc' } },
                vehicleAssignments: manifestVehicleAssignmentsInclude,
                cancelledLegs: { orderBy: { createdAt: 'asc' }, include: { order: { select: { id: true, status: true, nfNumber: true } } } },
                freightAgreement: true,
                corrections: { orderBy: { createdAt: 'desc' } },
                tripStops: {
                    orderBy: { sequence: 'asc' },
                    include: { destHub: { select: { id: true, name: true, code: true } } },
                },
                legs: {
                    include: {
                        order: {
                            include: {
                                remetentePerson: {
                                    select: { id: true, legalName: true, tradeName: true, document: true, city: true, state: true },
                                },
                                destinatarioPerson: {
                                    select: { id: true, legalName: true, tradeName: true, document: true, city: true, state: true, cep: true, address: true, number: true, complement: true, neighborhood: true, cityIbgeCode: true },
                                },
                                invoicesRel: {
                                    orderBy: { createdAt: 'asc' },
                                    select: {
                                        id: true,
                                        type: true,
                                        nfNumber: true,
                                        nfKey: true,
                                        volumes: true,
                                        weight: true,
                                        cubedVolume: true,
                                        value: true,
                                    },
                                },
                                freightCalculations: {
                                    select: { status: true, documentType: true, cteNumber: true, minutaNumber: true },
                                },
                                demand: {
                                    include: {
                                        client: {
                                            select: { companyName: true }
                                        }
                                    }
                                }
                            }
                        }
                    }
                },
            }
        });

        if (!manifest) {
            throw new AppError('Manifest not found', 404);
        }

        // Estado do documento do frete por pedido (aditivo): a viagem mostra quem ainda não viaja documentado.
        for (const leg of manifest.legs) {
            const calcs = leg.order?.freightCalculations ?? [];
            (leg.order as unknown as { freightDocState?: FreightDocState }).freightDocState = freightDocState(calcs);
        }

        // Check access for links when the active account is not also an operational manager.
        if (req.user!.roles.includes('LINK') && !req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
            const link = await prisma.link.findFirst({
                where: { userId: req.user!.id }
            });
            if (!link || link.id !== manifest.linkId) {
                throw new AppError('Not authorized', 403);
            }
        }

        // Receita, custo e margem são da TSM: o transportador (LINK sem papel de gestão) não os recebe.
        const marginInfo = req.user!.roles.some((role) => role === 'ADMIN' || role === 'HUB') ? await getManifestMargin(id) : {};

        res.json({
            success: true,
            data: {
                ...mapManifestLegsToDemands(manifest),
                // Pernas enxutas para o O.S. (Carga da viagem): o mapper acima descarta `legs`.
                legs: manifest.legs.map((leg) => ({
                    id: leg.id,
                    orderId: leg.orderId,
                    legType: leg.legType,
                    legacyCoveringMdfeKey: leg.legacyCoveringMdfeKey,
                    destHubId: leg.destHubId,
                    stopId: leg.stopId,
                    completedAt: leg.completedAt,
                    order: leg.order
                        ? {
                              id: leg.order.id,
                              status: leg.order.status,
                              nfNumber: leg.order.nfNumber,
                              invoices: leg.order.invoicesRel?.map((invoice) => ({ nfNumber: invoice.nfNumber, nfKey: invoice.nfKey })) ?? [],
                              destinatarioPerson: leg.order.destinatarioPerson,
                              freightDocState: (leg.order as unknown as { freightDocState?: FreightDocState }).freightDocState ?? 'none',
                              freightCalculations: leg.order.freightCalculations,
                              demand: leg.order.demand
                                  ? { id: leg.order.demand.id, orderNumber: leg.order.demand.orderNumber, destination: leg.order.demand.destination }
                                  : null,
                          }
                        : null,
                })),
                ...marginInfo,
                ...(req.user!.roles.some((role) => role === 'ADMIN' || role === 'HUB') ? {
                    ciotSuggestion: { ...await suggestCiotTipoViagem(id), ...ciotSuggestionDefaults(manifest), ...await getManifestAnttSuggestion(id), recipient: await suggestCiotRecipient(id), override: manifest.ciotTipoViagemOverride },
                } : {}),
            },
        });
    } catch (error) {
        next(error);
    }
});

// POST /api/manifests - Create manifest (Admin or HUB for own hub)
router.post('/', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const data = manifestSchema.parse(req.body);

        // HUB can only create manifests for their own hub
        const isHubOnly = req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN');
        const effectiveHubId = isHubOnly
            ? req.user!.hubId
            : data.hubId;
        if (isHubOnly && (!effectiveHubId || effectiveHubId !== req.user!.hubId)) {
            throw new AppError('Hub user can only create manifests for their own hub', 403);
        }

        const manifest = await createManifestDraft(data, effectiveHubId ?? undefined);

        res.status(201).json({
            success: true,
            data: manifest,
        });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return next(new AppError(error.errors[0].message, 400));
        }
        next(error);
    }
});

const manifestSetupSchema = z.object({
    vehicleTypeId: z.string().uuid().optional(),
    origin: z.string().min(1).optional(),
    originCity: z.string().min(1).nullable().optional(),
    originState: z.string().length(2).nullable().optional(),
    originCityIbgeCode: z.string().min(1).nullable().optional(),
    destination: z.string().min(1).optional(),
    destinationCity: z.string().min(1).nullable().optional(),
    destinationState: z.string().length(2).nullable().optional(),
    destinationCityIbgeCode: z.string().min(1).nullable().optional(),
    startsWithCollection: z.boolean().optional(),
    tripType: operationalTripTypeSchema.optional(),
    hubId: z.string().uuid().nullable().optional(),
    destHubId: z.string().uuid().nullable().optional(),
});

// PATCH /api/manifests/:id/setup — edita a rota principal sem recriar o rascunho.
router.patch('/:id/setup', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const data = manifestSetupSchema.parse(req.body);
        const current = await prisma.manifest.findUnique({ where: { id } });
        if (!current) throw new AppError('Manifest not found', 404);
        if (current.status !== 'DRAFT') {
            throw new AppError('Retire a oferta antes de editar a rota da viagem.', 409);
        }

        const isHubOnly = req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN');
        if (isHubOnly && current.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to modify this manifest', 403);
        }

        const tripType = data.tripType ?? assertOperationalTripType(current.tripType);
        const hubId = isHubOnly ? req.user!.hubId : (data.hubId !== undefined ? data.hubId : current.hubId);
        const destHubId = tripType === 'TRANSFER' || tripType === 'TRANSFER_DELIVERY'
            ? (data.destHubId !== undefined ? data.destHubId : current.destHubId)
            : null;

        await validateCreateManifestInput({
            vehicleTypeId: data.vehicleTypeId ?? current.vehicleTypeId,
            origin: data.origin ?? current.origin,
            destination: data.destination ?? current.destination,
            tripType,
            hubId: hubId ?? undefined,
            destHubId: destHubId ?? undefined,
        });

        const originTouched = ['origin', 'originCity', 'originState', 'originCityIbgeCode'].some(key => key in data);
        const destinationTouched = ['destination', 'destinationCity', 'destinationState', 'destinationCityIbgeCode'].some(key => key in data);
        const originSelection = originTouched ? await selectedManifestCity(data, 'origin', hubId) : {};
        const destinationSelection = destinationTouched ? await selectedManifestCity(data, 'destination', tripType === 'TRANSFER' ? destHubId : undefined) : {};
        const updated = await prisma.manifest.update({
            where: { id },
            data: {
                vehicleTypeId: data.vehicleTypeId,
                origin: data.origin,
                originCity: data.originCity,
                originState: data.originState,
                originCityIbgeCode: data.originCityIbgeCode,
                destination: data.destination,
                destinationCity: data.destinationCity,
                destinationState: data.destinationState,
                destinationCityIbgeCode: data.destinationCityIbgeCode,
                ...originSelection,
                ...destinationSelection,
                startsWithCollection: data.startsWithCollection,
                tripType: data.tripType,
                hubId,
                destHubId,
            },
            include: {
                vehicleType: true,
                hub: true,
                destHub: true,
            },
        });

        res.json({ success: true, data: updated, message: 'Rota da viagem atualizada.' });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return next(new AppError(error.errors[0].message, 400));
        }
        next(error);
    }
});

// POST /api/manifests/:id/demands - Add order to manifest (Admin or HUB for own hub manifest)
router.post('/:id/demands', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const { demandId, orderId, stopId } = req.body;

        const targetOrderId = orderId ?? (demandId ? (await prisma.order.findUnique({ where: { demandId } }))?.id : null);
        if (!targetOrderId) {
            throw new AppError('Order ID or Demand ID with associated order is required', 400);
        }

        const manifestCheck = await prisma.manifest.findUnique({
            where: { id },
            select: { hubId: true },
        });
        if (!manifestCheck) {
            throw new AppError('Manifest not found', 404);
        }
        if (req.user!.roles.includes('HUB') && manifestCheck.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to modify this manifest', 403);
        }

        const admin = await prisma.admin.findUnique({ where: { userId: req.user!.id } });
        const actor = {
            userId: req.user!.id,
            role: req.user!.roles[0],
            adminId: admin?.id,
        };
        const { manifest, utilization } = await addOrderToManifest(id, targetOrderId, actor, stopId);

        res.json({
            success: true,
            data: mapManifestLegsToDemands(manifest),
            utilization,
        });
    } catch (error) {
        next(error);
    }
});

// DELETE /api/manifests/:id/demands/:demandId - Remove order from manifest
router.delete('/:id/demands/:demandId', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const demandId = req.params.demandId as string;

        const targetOrderId = (await prisma.order.findUnique({ where: { demandId } }))?.id;
        if (!targetOrderId) {
            throw new AppError('Order not found for this demand', 404);
        }

        const manifestCheck = await prisma.manifest.findUnique({
            where: { id },
            select: { hubId: true },
        });
        if (!manifestCheck) {
            throw new AppError('Manifest not found', 404);
        }
        if (req.user!.roles.includes('HUB') && manifestCheck.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to modify this manifest', 403);
        }

        const admin = await prisma.admin.findUnique({ where: { userId: req.user!.id } });
        const actor = {
            userId: req.user!.id,
            role: req.user!.roles[0],
            adminId: admin?.id,
        };
        await removeOrderFromManifest(id, targetOrderId, actor);

        res.json({
            success: true,
            message: 'Demand removed from manifest',
        });
    } catch (error) {
        next(error);
    }
});

const manifestStopSchema = z
    .object({
        destHubId: z.string().uuid().optional(),
        destinationLabel: z.string().min(1).optional(),
        destCity: z.string().min(1).optional(),
        destState: z.string().length(2).optional(),
        destCityIbgeCode: z.string().min(1).optional(),
        purpose: z.enum(['PASSAGE', 'OPERATIONAL', 'TRANSFER', 'COLLECTION', 'DELIVERY']).default('PASSAGE'),
        plannedArrivalAt: z.string().datetime().optional(),
    })
    .superRefine((data, ctx) => {
        if (!data.destHubId && !data.destinationLabel && !data.destCity) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'Informe um Hub/filial ou a cidade do ponto de percurso',
                path: ['destHubId'],
            });
        }
    });

// POST /api/manifests/:id/stops — cria uma parada/descarga da viagem (Admin/Hub, manifesto DRAFT)
router.post('/:id/stops', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const data = manifestStopSchema.parse(req.body);

        const manifest = await prisma.manifest.findUnique({
            where: { id },
            select: { hubId: true, status: true, tripType: true },
        });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to modify this manifest', 403);
        }
        if (manifest.status !== 'DRAFT') {
            throw new AppError('Só é possível adicionar paradas a um manifesto em rascunho', 400);
        }
        if (data.destHubId) {
            const destHub = await prisma.hub.findUnique({ where: { id: data.destHubId } });
            if (!destHub || !destHub.active) throw new AppError('Hub destino não encontrado ou inativo', 400);
        }

        const stopSelection = await selectedManifestCity(data, 'dest', data.destHubId);
        const lastStop = await prisma.manifestStop.findFirst({
            where: { manifestId: id },
            orderBy: { sequence: 'desc' },
        });
        const sequence = lastStop ? lastStop.sequence + 1 : 1;

        const stop = await prisma.manifestStop.create({
            data: {
                manifestId: id,
                sequence,
                destHubId: data.destHubId,
                destinationLabel: data.destinationLabel,
                destCity: data.destCity,
                destState: data.destState,
                destCityIbgeCode: data.destCityIbgeCode,
                ...stopSelection,
                purpose: data.purpose,
                plannedArrivalAt: data.plannedArrivalAt ? new Date(data.plannedArrivalAt) : undefined,
            },
        });

        res.status(201).json({ success: true, data: stop });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return next(new AppError(error.errors[0].message, 400));
        }
        next(error);
    }
});

const manifestStopUpdateSchema = z.object({
    destHubId: z.string().uuid().nullable().optional(),
    destinationLabel: z.string().min(1).nullable().optional(),
    destCity: z.string().min(1).nullable().optional(),
    destState: z.string().length(2).nullable().optional(),
    destCityIbgeCode: z.string().min(1).nullable().optional(),
    purpose: z.enum(['PASSAGE', 'OPERATIONAL', 'TRANSFER', 'COLLECTION', 'DELIVERY']).optional(),
    plannedArrivalAt: z.string().datetime().nullable().optional(),
});

// PATCH /api/manifests/:id/stops/:stopId — edita ponto manual em rascunho.
router.patch('/:id/stops/:stopId', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const stopId = req.params.stopId as string;
        const data = manifestStopUpdateSchema.parse(req.body);
        const manifest = await prisma.manifest.findUnique({ where: { id }, select: { hubId: true, status: true } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to modify this manifest', 403);
        }
        if (manifest.status !== 'DRAFT') throw new AppError('Retire a oferta antes de editar o percurso.', 409);

        const stop = await prisma.manifestStop.findUnique({ where: { id: stopId } });
        if (!stop || stop.manifestId !== id) throw new AppError('Ponto de percurso não encontrado.', 404);

        const destHubId = data.destHubId !== undefined ? data.destHubId : stop.destHubId;
        const destCity = data.destCity !== undefined ? data.destCity : stop.destCity;
        if (!destHubId && !destCity) throw new AppError('Informe um Hub/filial ou a cidade do ponto de percurso.', 400);
        if (destHubId) {
            const hub = await prisma.hub.findUnique({ where: { id: destHubId } });
            if (!hub?.active) throw new AppError('Hub destino não encontrado ou inativo.', 400);
        }

        const locationTouched = ['destCity', 'destState', 'destCityIbgeCode', 'destHubId'].some(key => key in data);
        const stopSelection = locationTouched ? await selectedManifestCity(data, 'dest', destHubId) : {};
        const updated = await prisma.manifestStop.update({
            where: { id: stopId },
            data: {
                destHubId: data.destHubId,
                destinationLabel: data.destinationLabel,
                destCity: data.destCity,
                destState: data.destState,
                destCityIbgeCode: data.destCityIbgeCode,
                ...stopSelection,
                purpose: data.purpose,
                plannedArrivalAt: data.plannedArrivalAt === null
                    ? null
                    : data.plannedArrivalAt
                        ? new Date(data.plannedArrivalAt)
                        : undefined,
            },
        });
        res.json({ success: true, data: updated, message: 'Ponto de percurso atualizado.' });
    } catch (error) {
        if (error instanceof z.ZodError) return next(new AppError(error.errors[0].message, 400));
        next(error);
    }
});

// DELETE /api/manifests/:id/stops/:stopId — remove somente ponto sem pedidos vinculados.
router.delete('/:id/stops/:stopId', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const stopId = req.params.stopId as string;
        const manifest = await prisma.manifest.findUnique({ where: { id }, select: { hubId: true, status: true } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to modify this manifest', 403);
        }
        if (manifest.status !== 'DRAFT') throw new AppError('Retire a oferta antes de editar o percurso.', 409);

        const stop = await prisma.manifestStop.findUnique({ where: { id: stopId }, include: { _count: { select: { legs: true } } } });
        if (!stop || stop.manifestId !== id) throw new AppError('Ponto de percurso não encontrado.', 404);
        if (stop._count.legs > 0) throw new AppError('Este ponto possui pedidos vinculados e não pode ser removido.', 409);

        await prisma.$transaction(async (tx) => {
            await tx.manifestStop.delete({ where: { id: stopId } });
            const remaining = await tx.manifestStop.findMany({ where: { manifestId: id }, orderBy: { sequence: 'asc' } });
            for (const [index, item] of remaining.entries()) {
                if (item.sequence !== index + 1) {
                    await tx.manifestStop.update({ where: { id: item.id }, data: { sequence: index + 10001 } });
                }
            }
            for (const [index, item] of remaining.entries()) {
                await tx.manifestStop.update({ where: { id: item.id }, data: { sequence: index + 1 } });
            }
        });
        res.json({ success: true, message: 'Ponto de percurso removido.' });
    } catch (error) {
        next(error);
    }
});

const reorderStopsSchema = z.object({ stopIds: z.array(z.string().uuid()).min(1) });

router.patch('/:id/stops/reorder/all', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const { stopIds } = reorderStopsSchema.parse(req.body);
        const manifest = await prisma.manifest.findUnique({ where: { id }, select: { hubId: true, status: true } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to modify this manifest', 403);
        }
        if (manifest.status !== 'DRAFT') throw new AppError('Retire a oferta antes de reordenar o percurso.', 409);
        const existing = await prisma.manifestStop.findMany({ where: { manifestId: id }, select: { id: true } });
        const existingIds = new Set(existing.map((item) => item.id));
        if (stopIds.length !== existing.length || stopIds.some((stopId) => !existingIds.has(stopId))) {
            throw new AppError('A ordem precisa conter todos os pontos desta viagem.', 400);
        }
        await prisma.$transaction(async (tx) => {
            for (const [index, stopId] of stopIds.entries()) {
                await tx.manifestStop.update({ where: { id: stopId }, data: { sequence: index + 10001 } });
            }
            for (const [index, stopId] of stopIds.entries()) {
                await tx.manifestStop.update({ where: { id: stopId }, data: { sequence: index + 1 } });
            }
        });
        res.json({ success: true, message: 'Percurso reordenado.' });
    } catch (error) {
        if (error instanceof z.ZodError) return next(new AppError(error.errors[0].message, 400));
        next(error);
    }
});

router.get('/:id/delivery-progress', authenticate, authorize('ADMIN', 'HUB', 'LINK'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try { res.json({ success: true, data: await listManifestDeliveryProgress(req.params.id as string) }); }
    catch (error) { next(error); }
});

router.post('/:id/delivery-attempts', authenticate, authorize('ADMIN', 'HUB', 'LINK'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const input = z.object({
            orderId: z.string().uuid(),
            result: z.enum(['DELIVERED', 'PARTIAL', 'FAILED']),
            deliveredQuantity: z.number().int().min(0).optional(),
            receiverName: z.string().trim().max(160).optional(),
            occurredAt: z.string().datetime().optional(),
            evidenceStorageKey: z.string().trim().max(500).optional(),
            exceptionReason: z.string().trim().max(1000).optional(),
            nextAction: z.enum(['REATTEMPT', 'RETURN_TO_HUB', 'TRANSFER']).optional(),
            performedByUserId: z.string().uuid().optional(),
            idempotencyKey: z.string().uuid(),
        }).parse(req.body);
        const performedByUserId = req.user!.roles.includes('LINK') && !req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB') ? req.user!.id : input.performedByUserId;
        const attempt = await recordDeliveryAttempt(req.params.id as string, req.user!.id, { ...input, performedByUserId });
        res.status(201).json({ success: true, data: attempt });
    } catch (error) {
        if (error instanceof z.ZodError) return next(new AppError(error.errors[0].message, 400));
        next(error);
    }
});

/** Conferência de chegada opcional no corpo da conclusão (ausente = tudo OK, compatível com clientes antigos). */
function parseArrivals(raw: unknown) {
    if (raw === undefined || raw === null) return undefined;
    const parsed = arrivalsSchema.safeParse(raw);
    if (!parsed.success) throw new AppError(parsed.error.errors[0]?.message ?? 'Conferência de chegada inválida.', 400);
    return parsed.data;
}

// PATCH /api/manifests/:id/stops/:stopId/complete — conclui só os pedidos daquela parada
// HUB pode concluir a parada em que é o destino (confirma recebimento da carga que chegou);
// LINK/ADMIN mantêm acesso total (motorista confirmando entrega, ou operação central).
router.patch('/:id/stops/:stopId/complete', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('LINK') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const stopId = req.params.stopId as string;
        const kmChegada = typeof req.body?.kmChegada === 'number' ? req.body.kmChegada : undefined;
        const arrivals = parseArrivals(req.body?.arrivals);

        if (req.user!.roles.includes('LINK') && !req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
            const link = await prisma.link.findFirst({ where: { userId: req.user!.id }, select: { id: true } });
            const assigned = link && await prisma.manifest.findFirst({ where: { id, linkId: link.id }, select: { id: true } });
            if (!assigned) throw new AppError('Manifest not found', 404);
        }

        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('LINK')) {
            const stop = await prisma.manifestStop.findUnique({ where: { id: stopId }, select: { manifestId: true, destHubId: true, purpose: true, manifest: { select: { hubId: true } } } });
            if (!stop || stop.manifestId !== id) {
                throw new AppError('Parada não encontrada para este manifesto', 404);
            }
            const hubId = req.user!.hubId;
            const isArrivalAtMyHub = !!hubId && stop.destHubId === hubId;
            // Entrega: o hub de origem opera a viagem em nome do transportador (NORTE #24).
            const isMyDelivery = !!hubId && stop.purpose === 'DELIVERY' && stop.manifest.hubId === hubId;
            if (!isArrivalAtMyHub && !isMyDelivery) {
                throw new AppError('Not authorized — esta parada não é destino nem entrega do seu hub.', 403);
            }
        }

        const admin = await prisma.admin.findUnique({ where: { userId: req.user!.id } });
        const actor = {
            userId: req.user!.id,
            role: req.user!.roles[0],
            adminId: admin?.id,
        };
        const result = await completeManifestStop(id, stopId, actor, { kmChegada, arrivals });
        res.json({
            success: true,
            data: result,
            message: result.allStopsCompleted ? 'Parada concluída — viagem finalizada.' : 'Parada concluída.',
        });
    } catch (error) {
        next(error);
    }
});

const manifestCapaSchema = z.object({
    fiscalEmitterId: z.string().uuid().optional(),
    plannedDepartureAt: z.string().datetime().optional(),
    plannedArrivalAt: z.string().datetime().optional(),
    notes: z.string().optional(),
    seloLacre: z.string().optional(),
    liberacao: z.string().optional(),
    cargoInsuranceAverbacao: z.string().trim().max(500).optional(),
});

// PATCH /api/manifests/:id/capa — dados de capa da viagem (emitente, datas previstas, lacre etc.)
router.patch('/:id/capa', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const data = manifestCapaSchema.parse(req.body);

        const manifest = await prisma.manifest.findUnique({ where: { id }, select: { hubId: true, status: true } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to modify this manifest', 403);
        }
        if (manifest.status === 'COMPLETED' || manifest.status === 'CANCELLED') {
            throw new AppError('Não é possível editar a capa de uma viagem concluída/cancelada', 400);
        }

        const updated = await prisma.manifest.update({
            where: { id },
            data: {
                fiscalEmitterId: data.fiscalEmitterId,
                plannedDepartureAt: data.plannedDepartureAt ? new Date(data.plannedDepartureAt) : undefined,
                plannedArrivalAt: data.plannedArrivalAt ? new Date(data.plannedArrivalAt) : undefined,
                notes: data.notes,
                seloLacre: data.seloLacre,
                liberacao: data.liberacao,
                cargoInsuranceAverbacao: data.cargoInsuranceAverbacao === undefined ? undefined : data.cargoInsuranceAverbacao || null,
            },
        });

        if (data.cargoInsuranceAverbacao?.trim()) {
            // Contingência: averbação digitada com emitente AT&M prevalece sobre a eletrônica; deixa rastro no histórico.
            try {
                const atmEmitter = updated.fiscalEmitterId
                    ? await prisma.fiscalEmitter.findUnique({ where: { id: updated.fiscalEmitterId } })
                    : updated.hubId ? await prisma.fiscalEmitter.findFirst({ where: { hubId: updated.hubId, active: true }, orderBy: [{ defaultForHub: 'desc' }, { updatedAt: 'desc' }] }) : null;
                await recordManualAverbacaoNote({ manifestId: id, emitter: atmEmitter, manualAverbacao: data.cargoInsuranceAverbacao, actorUserId: req.user!.id });
            } catch (noteError) {
                console.error('[manifests] nota de averbação manual falhou', noteError instanceof Error ? noteError.message : noteError);
            }
        }

        res.json({ success: true, data: updated });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return next(new AppError(error.errors[0].message, 400));
        }
        next(error);
    }
});

const freightAgreementSchema = z.object({
    freteBruto: z.number().nonnegative(),
    adiantamento: z.number().nonnegative().optional(),
    pedagio: z.number().nonnegative().optional(),
    irrf: z.number().nonnegative().optional(),
    inss: z.number().nonnegative().optional(),
    issqn: z.number().nonnegative().optional(),
    sestSenat: z.number().nonnegative().optional(),
    outrosDescontos: z.number().nonnegative().optional(),
    outrosDescontosDescricao: z.string().optional(),
});

// GET /api/manifests/:id/trip-price-estimate — prévia de custo sem alterar a Carta Frete
router.get('/:id/trip-price-estimate', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const manifest = await prisma.manifest.findUnique({ where: { id }, select: { hubId: true } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to access this manifest', 403);
        }
        res.json({ success: true, data: await getManifestTripPriceEstimate(id) });
    } catch (error) {
        next(error);
    }
});

// GET /api/manifests/:id/freight-agreement — Carta Frete estruturada da viagem
router.get('/:id/freight-agreement', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const agreement = await prisma.manifestFreightAgreement.findUnique({ where: { manifestId: id } });
        res.json({ success: true, data: agreement });
    } catch (error) {
        next(error);
    }
});

// PUT /api/manifests/:id/freight-agreement — cria/atualiza a Carta Frete estruturada da viagem
router.put('/:id/freight-agreement', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const data = freightAgreementSchema.parse(req.body);

        const manifest = await prisma.manifest.findUnique({ where: { id }, select: { hubId: true, status: true } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to modify this manifest', 403);
        }
        if (manifest.status === 'COMPLETED' || manifest.status === 'CANCELLED') {
            throw new AppError('Não é possível editar a Carta Frete de uma viagem concluída/cancelada', 400);
        }

        const agreement = await upsertFreightAgreement(id, data);

        res.json({ success: true, data: agreement });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return next(new AppError(error.errors[0].message, 400));
        }
        next(error);
    }
});

const manifestAssignmentSchema = z.object({
    linkId: z.string().uuid().nullable(),
    driverId: z.string().uuid().nullable().optional(),
});

// PATCH /api/manifests/:id/assignment — escolhe o responsável sem enviar a oferta.
router.patch('/:id/assignment', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const data = manifestAssignmentSchema.parse(req.body);
        const manifest = await prisma.manifest.findUnique({ where: { id } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to modify this manifest', 403);
        }
        if (manifest.status !== 'DRAFT') {
            throw new AppError('Retire a oferta antes de trocar o responsável.', 409);
        }

        if (!data.linkId) {
            const cleared = await replaceManifestDrivers(id, [], manifest.updatedAt, null);
            if (manifest.linkId) await clearManifestVehicles(id);
            return res.json({ success: true, data: cleared, defaultsApplied: null, message: 'Responsável removido.' });
        }

        const link = await prisma.link.findUnique({ where: { id: data.linkId } });
        if (!link || link.approvalStatus === 'REJECTED') {
            throw new AppError('Transportador não encontrado ou recusado.', 404);
        }

        const linkDrivers = await prisma.driver.findMany({
            where: { active: true, OR: [{ linkId: link.id }, { carriers: { some: { linkId: link.id, active: true } } }] },
            orderBy: { createdAt: 'asc' },
        });
        // Motorista é global (por CPF): se o escolhido está ativo mas ainda sem vínculo com este transportador, vincula.
        let selectedExternal: { id: string } | null = null;

        const existingAssignments = await prisma.manifestDriverAssignment.findMany({ where: { manifestId: id }, orderBy: { sequence: 'asc' } });
        const retained = existingAssignments.map((assignment) => assignment.driverId).filter((id) => linkDrivers.some((driver) => driver.id === id));
        const defaults = data.driverId || retained.length ? null : await resolveTripCompositionDefaults(link.id, id);
        const suggestedDrivers = defaults?.source === 'LAST_TRIP' ? defaults.driverIds : [];
        let driverId: string | null = null;
        if (data.driverId) {
            const selectedDriver = linkDrivers.find((driver) => driver.id === data.driverId)
                ?? await prisma.driver.findFirst({ where: { id: data.driverId, active: true }, select: { id: true } });
            if (!selectedDriver) throw new AppError('Motorista não encontrado ou inativo.', 404);
            if (!linkDrivers.some((driver) => driver.id === selectedDriver.id)) selectedExternal = selectedDriver;
            driverId = selectedDriver.id;
        } else if (retained.length) {
            driverId = retained[0];
        } else if (suggestedDrivers.length) {
            driverId = suggestedDrivers[0];
        } else if (linkDrivers.length === 1) {
            driverId = linkDrivers[0].id;
        } else if (manifest.driverId && linkDrivers.some((driver) => driver.id === manifest.driverId)) {
            driverId = manifest.driverId;
        }

        const chosenDrivers = data.driverId || retained.length ? retained : suggestedDrivers;
        let updated = await replaceManifestDrivers(id, driverId ? [driverId, ...chosenDrivers.filter((id) => id !== driverId)] : [], manifest.updatedAt, link.id, selectedExternal ? link.id : null);
        // Trocou o transportador: cavalo/reboques do anterior não valem para o novo (a prontidão
        // bloquearia por RNTRC de outro titular). Limpa e aplica a composição padrão do novo.
        if (manifest.linkId !== link.id) await clearManifestVehicles(id);
        const defaultsApplied = await applyTripCompositionDefaults(id);
        if (defaultsApplied) updated = await prisma.manifest.findUniqueOrThrow({ where: { id }, include: { link: true, driver: true, vehicleType: true, driverAssignments: { orderBy: { sequence: 'asc' }, include: { driver: true } } } });
        res.json({
            success: true,
            data: updated,
            defaultsApplied,
            message: driverId
                ? 'Responsável e dados fiscais vinculados.'
                : 'Responsável vinculado. Complete os dados fiscais do motorista.',
        });
    } catch (error) {
        if (error instanceof z.ZodError) return next(new AppError(error.errors[0].message, 400));
        next(error);
    }
});

router.get('/:id/composition-suggestion', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const manifest = await prisma.manifest.findUnique({ where: { id }, include: { vehicleAssignments: manifestVehicleAssignmentsInclude, driverAssignments: { orderBy: { sequence: 'asc' } } } });
        if (!manifest) throw new AppError('Viagem não encontrada.', 404);
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && manifest.hubId !== req.user!.hubId) throw new AppError('Sem permissão para consultar esta viagem.', 403);
        const suggestion = manifest.linkId ? await resolveTripCompositionDefaults(manifest.linkId, id) : null;
        if (!suggestion) return res.json({ success: true, data: null });
        const drivers = await prisma.driver.findMany({ where: { id: { in: suggestion.driverIds } }, select: { id: true, name: true } });
        const current = resolveManifestComposition(manifest);
        const plates = [current.traction?.plate ?? '', ...current.trailers.map((unit) => unit.plate)].map(normalizePlate);
        const suggestedPlates = [suggestion.traction, ...suggestion.trailers].map((unit) => normalizePlate(unit.plate));
        const driverIds = manifest.driverAssignments.length ? manifest.driverAssignments.map((item) => item.driverId) : manifest.driverId ? [manifest.driverId] : [];
        res.json({ success: true, data: {
            source: suggestion.source,
            fromManifestId: suggestion.fromManifestId,
            traction: { plate: suggestion.traction.plate },
            trailers: suggestion.trailers.map(({ plate }) => ({ plate })),
            drivers: suggestion.driverIds.flatMap((id) => { const driver = drivers.find((item) => item.id === id); return driver ? [{ id: driver.id, name: driver.name }] : []; }),
            differsFromTrip: JSON.stringify(plates) !== JSON.stringify(suggestedPlates) || JSON.stringify(driverIds) !== JSON.stringify(suggestion.driverIds),
        } });
    } catch (error) {
        next(error);
    }
});

// GET /api/manifests/:id/readiness — mesma prontidão usada pela UI e pela oferta.
router.get('/:id/readiness', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const manifest = await prisma.manifest.findUnique({ where: { id }, select: { hubId: true, linkId: true } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized', 403);
        }
        if (req.user!.roles.includes('LINK') && !req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
            const link = await prisma.link.findFirst({ where: { userId: req.user!.id }, select: { id: true } });
            if (!link || manifest.linkId !== link.id) throw new AppError('Not authorized', 403);
        }
        const readiness = await getManifestReadiness(id);
        // Quem planeja (ADMIN/HUB) recebe também quais ações de edição/cancelamento cabem agora e por quê.
        const planningActions = req.user!.roles.includes('ADMIN') || req.user!.roles.includes('HUB') ? await getPlanningActions(id) : undefined;
        res.json({ success: true, data: { ...readiness, ...(planningActions ? { planningActions } : {}) } });
    } catch (error) {
        next(error);
    }
});

// POST /api/manifests/:id/offer — transição explícita após a revisão.
router.put('/:id/vehicles', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        await assertManifestPlanningAccess(req);
        const data = manifestVehiclesSchema.parse(req.body);
        const assigned = await setManifestVehicles(req.params.id as string, data);
        res.json({ success: true, data: assigned, message: 'Composição da viagem salva. As unidades podem ser reutilizadas em outras viagens.' });
    } catch (error) { next(error); }
});

// POST /api/manifests/:id/offer — transição explícita após a revisão.
router.post('/:id/offer', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const manifest = await prisma.manifest.findUnique({ where: { id } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to modify this manifest', 403);
        }
        if (manifest.status !== 'DRAFT') throw new AppError('A viagem não está em rascunho.', 409);

        const readiness = await getManifestReadiness(id);
        if (!readiness.canOffer) {
            return res.status(422).json({
                success: false,
                error: 'A viagem ainda possui pendências antes da oferta.',
                data: readiness,
            });
        }

        const updated = await publishManifestOffer(id);
        res.json({ success: true, data: updated, message: 'Oferta enviada ao responsável.' });
    } catch (error) {
        next(error);
    }
});

router.post('/:id/withdraw-offer', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const manifest = await prisma.manifest.findUnique({ where: { id } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to modify this manifest', 403);
        }
        if (manifest.status !== 'PENDING_ACCEPT') throw new AppError('A viagem não possui uma oferta pendente.', 409);
        const withdrawn = await prisma.manifest.updateMany({
            where: { id, status: 'PENDING_ACCEPT' },
            data: { status: 'DRAFT', offeredAt: null, compositionSnapshot: Prisma.DbNull },
        });
        if (withdrawn.count !== 1) throw new AppError('A oferta já foi aceita ou retirada. Atualize a página.', 409);
        const updated = await prisma.manifest.findUniqueOrThrow({ where: { id } });
        res.json({ success: true, data: updated, message: 'Oferta retirada. O planejamento foi reaberto.' });
    } catch (error) {
        next(error);
    }
});

const reasonSchema = z.object({ reason: z.string().trim().min(8, 'Explique o motivo em pelo menos 8 caracteres.').max(2000) });

async function assertManifestPlanningAccess(req: AuthRequest) {
    if (req.user!.roles.includes('ADMIN')) return;
    const manifest = await prisma.manifest.findUnique({ where: { id: req.params.id as string }, select: { hubId: true } });
    if (!manifest || manifest.hubId !== req.user!.hubId) throw new AppError('Esta viagem não pertence à sua unidade de origem.', 403);
}

router.post('/:id/reopen', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        await assertManifestPlanningAccess(req);
        const { reason } = reasonSchema.parse(req.body);
        const data = await reopenAcceptedManifest(req.params.id as string, req.user!.id, reason);
        res.json({ success: true, data, message: 'Planejamento reaberto. Envie uma nova oferta após corrigir a viagem.' });
    } catch (error) { next(error); }
});

router.post('/:id/cancel', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        await assertManifestPlanningAccess(req);
        const { reason } = reasonSchema.parse(req.body);
        const data = await cancelManifest(req.params.id as string, req.user!.id, reason);
        res.json({ success: true, data, message: 'Viagem cancelada e retirada da lista operacional.' });
    } catch (error) { next(error); }
});

router.delete('/:id', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        await assertManifestPlanningAccess(req);
        await deleteEmptyManifest(req.params.id as string);
        res.json({ success: true, message: 'Rascunho vazio excluído.' });
    } catch (error) { next(error); }
});

router.post('/:id/corrections', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        await assertManifestPlanningAccess(req);
        const input = reasonSchema.extend({ kind: z.enum(['ROUTE', 'STOP', 'VEHICLE', 'DRIVER']), after: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])) }).parse(req.body);
        const data = await requestManifestCorrection({ manifestId: req.params.id as string, actorUserId: req.user!.id, ...input });
        res.status(202).json({ success: true, data, message: 'Correção registrada para análise fiscal. Os documentos e a rota não foram alterados.' });
    } catch (error) { next(error); }
});

// POST /api/manifests/:id/corrections/:correctionId/resolve — conclui a correção após a resposta dos provedores.
router.post('/:id/corrections/:correctionId/resolve', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        await assertManifestPlanningAccess(req);
        const input = z.object({
            outcome: z.enum(['APPLIED', 'REJECTED', 'SUCCESSOR']),
            note: z.string().trim().min(8, 'Descreva a conclusão em pelo menos 8 caracteres.').max(2000),
        }).parse(req.body);
        const data = await resolveManifestCorrection({ manifestId: req.params.id as string, correctionId: req.params.correctionId as string, actorUserId: req.user!.id, ...input });
        const message = input.outcome === 'SUCCESSOR' ? 'Viagem sucessora aberta em rascunho, vinculada à original.'
            : input.outcome === 'APPLIED' ? 'Correção concluída com os documentos regularizados.' : 'Correção descartada.';
        res.json({ success: true, data, message });
    } catch (error) {
        if (error instanceof z.ZodError) return next(new AppError(error.errors[0].message, 400));
        next(error);
    }
});

// PATCH /api/manifests/:id/assign - Assign manifest to link
router.patch('/:id/assign', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const { linkId } = req.body;

        if (!linkId) {
            throw new AppError('Link ID is required', 400);
        }

        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN')) {
            const manifestCheck = await prisma.manifest.findUnique({ where: { id }, select: { hubId: true } });
            if (!manifestCheck) throw new AppError('Manifest not found', 404);
            if (manifestCheck.hubId !== req.user!.hubId) {
                throw new AppError('Not authorized to modify this manifest', 403);
            }
        }

        const link = await prisma.link.findUnique({
            where: { id: linkId as string }
        });

        if (!link || link.approvalStatus !== 'APPROVED') {
            throw new AppError('Link not found or not approved', 404);
        }

        const current = await prisma.manifest.findUnique({ where: { id } });
        if (!current || current.status !== 'DRAFT') throw new AppError('Somente uma viagem em rascunho pode ser ofertada.', 409);
        await prisma.manifest.update({ where: { id }, data: { linkId } });
        const readiness = await getManifestReadiness(id);
        if (!readiness.canOffer) throw new AppError('Resolva as pendências antes de ofertar a viagem.', 422);
        const manifest = await publishManifestOffer(id);

        // TODO: Send WhatsApp notification to link

        res.json({
            success: true,
            data: mapManifestLegsToDemands(manifest),
            message: 'Manifest offered to link',
        });
    } catch (error) {
        next(error);
    }
});

// PATCH /api/manifests/:id/accept - Link accepts manifest
router.patch('/:id/accept', authenticate, authorize('LINK', 'HUB', 'ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const manifest = await prisma.manifest.findUnique({
            where: { id },
            select: { id: true, status: true, linkId: true, hubId: true, link: { select: { name: true } }, legs: { select: { orderId: true } } },
        });
        if (!manifest) throw new AppError('Manifest not found', 404);

        // NORTE #24: o hub de origem (ou a torre) confirma em nome do transportador.
        const { asLink, onBehalf } = await resolveTripActor(req, manifest);
        if (!asLink && !onBehalf) throw new AppError('Manifest not found or not assigned to you', 404);
        if (manifest.status !== 'PENDING_ACCEPT') throw new AppError('Manifest is not pending acceptance', 400);
        if (!manifest.linkId) throw new AppError('Defina o transportador antes de confirmar.', 422);

        const updated = await prisma.$transaction(async (tx) => {
            const changed = await tx.manifest.updateMany({
                where: { id, status: 'PENDING_ACCEPT' },
                data: { status: 'ACCEPTED', acceptedAt: new Date() },
            });
            if (changed.count !== 1) throw new AppError('A viagem mudou de situação. Atualize e tente de novo.', 409);
            if (onBehalf) {
                for (const leg of manifest.legs) {
                    await tx.orderHistory.create({
                        data: {
                            orderId: leg.orderId,
                            eventType: 'NOTE',
                            description: `Transportador ${manifest.link?.name ?? 'da viagem'} confirmado pelo hub, em nome do transportador`,
                            actorUserId: req.user!.id,
                        },
                    });
                }
            }
            return tx.manifest.findUnique({ where: { id } });
        });

        res.json({
            success: true,
            data: updated,
            message: 'Manifest accepted',
        });
    } catch (error) {
        next(error);
    }
});

// PATCH /api/manifests/:id/reject - Link rejects manifest
router.patch('/:id/reject', authenticate, authorize('LINK'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const { reason } = req.body;

        const link = await prisma.link.findFirst({
            where: { userId: req.user!.id }
        });

        if (!link) {
            throw new AppError('Link profile not found', 404);
        }

        const manifest = await prisma.manifest.findUnique({
            where: { id: id }
        });

        if (!manifest || manifest.linkId !== link.id) {
            throw new AppError('Manifest not found or not assigned to you', 404);
        }

        // Só oferta pendente pode ser recusada: viagem aceita, em trânsito ou concluída não volta a rascunho.
        const rejected = await prisma.manifest.updateMany({
            where: { id, linkId: link.id, status: 'PENDING_ACCEPT' },
            data: {
                status: 'DRAFT',
                linkId: null,
                rejectedAt: new Date(),
                rejectionReason: typeof reason === 'string' ? reason : null,
                offeredAt: null,
            },
        });
        if (rejected.count !== 1) throw new AppError('A viagem não tem oferta pendente para recusar. Atualize a página.', 409);
        const updated = await prisma.manifest.findUniqueOrThrow({ where: { id } });

        res.json({
            success: true,
            data: updated,
            message: 'Manifest rejected',
        });
    } catch (error) {
        next(error);
    }
});

// PATCH /api/manifests/:id/start - Start manifest execution
router.patch('/:id/start', authenticate, authorize('LINK', 'HUB', 'ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const kmSaida = typeof req.body?.kmSaida === 'number' ? req.body.kmSaida : undefined;

        const manifest = await prisma.manifest.findUnique({ where: { id }, select: { linkId: true, hubId: true } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        const { asLink, onBehalf } = await resolveTripActor(req, manifest);
        if (!asLink && !onBehalf) throw new AppError('Manifest not found', 404);

        await startManifest(id, { kmSaida, actor: { userId: req.user!.id, onBehalfOfLink: onBehalf } });

        res.json({
            success: true,
            message: 'Manifest started',
        });
    } catch (error) {
        next(error);
    }
});

// PATCH /api/manifests/:id/complete - Complete manifest. HUB pode concluir uma viagem TRANSFER
// da qual é o destino (confirma recebimento) e uma viagem DELIVERY da qual é a origem (opera a
// entrega em nome do transportador, NORTE #24); a conclusão exige entrega registrada em cada pedido.
router.patch('/:id/complete', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('LINK') && !req.user!.roles.includes('HUB')) {
        return next(new AppError('Not authorized', 403));
    }
    try {
        const id = req.params.id as string;
        const kmChegada = typeof req.body?.kmChegada === 'number' ? req.body.kmChegada : undefined;
        const arrivals = parseArrivals(req.body?.arrivals);

        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && !req.user!.roles.includes('LINK')) {
            const manifest = await prisma.manifest.findUnique({ where: { id }, select: { tripType: true, destHubId: true, hubId: true } });
            if (!manifest) throw new AppError('Manifest not found', 404);
            const hubId = req.user!.hubId;
            const isArrivalAtMyHub = manifest.tripType === 'TRANSFER' && !!hubId && manifest.destHubId === hubId;
            const isMyDelivery = manifest.tripType === 'DELIVERY' && !!hubId && manifest.hubId === hubId;
            if (!isArrivalAtMyHub && !isMyDelivery) {
                throw new AppError('Not authorized — esta viagem não é uma transferência com destino ao seu hub nem uma entrega saída do seu hub.', 403);
            }
        }

        const admin = await prisma.admin.findUnique({ where: { userId: req.user!.id } });
        const actor = {
            userId: req.user!.id,
            role: req.user!.roles[0],
            adminId: admin?.id,
        };
        const result = await completeManifest(id, actor, { kmChegada, arrivals });

        res.json({
            success: true,
            data: result,
            message: 'Manifest completed',
        });
    } catch (error) {
        next(error);
    }
});

// POST /api/manifests/:id/emit-mdfe — MDF-e (ACBr), UM POR UF de descarregamento, para viagem com CT-es autorizados.
// Emite os que faltam (idempotente: autorizado só é reportado, enviado é conciliado). Resposta:
//   { success, pending, message, mdfes: [{ uf, status: AUTHORIZED|PENDING|REJECTED, number, message, docId }] }
//   200 = todos autorizados; 202 = algum em processamento; 422 = algum recusado (a lista vem junto).
router.post('/:id/emit-mdfe', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        if (!isAcbrCredentialsConfigured()) {
            throw new AppError('MDF-e via ACBr requer ACBR_CLIENT_ID e ACBR_CLIENT_SECRET.', 503);
        }

        const manifest = await prisma.manifest.findUnique({ where: { id }, include: { hub: true } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && req.user!.hubId && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized', 403);
        }
        if (manifest.status !== 'ACCEPTED') throw new AppError('Aceite a oferta antes de emitir o MDF-e desta viagem.', 409);

        // Placa com MDF-e aberto: a SEFAZ rejeitaria. O do TSM sempre bloqueia; o do legado libera só com confirmação.
        const openCheck = await findOpenMdfeForManifest(id);
        const confirmedExternal = (req.body as { confirmarMdfeLegadoEncerrado?: unknown } | undefined)?.confirmarMdfeLegadoEncerrado === true;
        if (openCheck.blockedByTsm || (openCheck.needsExternalConfirmation && !confirmedExternal)) {
            const message = describeOpenMdfe(openCheck);
            return res.status(409).json({ success: false, error: message, message, openMdfe: openCheck });
        }

        const mdfes = await emitMdfesForManifest(id);
        const summary = summarizeMdfeEmission(mdfes);
        if (summary.httpStatus === 422) return res.status(422).json({ success: false, pending: summary.pending, error: summary.message, message: summary.message, mdfes });
        if (summary.httpStatus === 202) return res.status(202).json({ success: true, pending: true, message: summary.message, mdfes });
        res.json({ success: true, pending: false, mdfes });
    } catch (error) {
        next(error);
    }
});

// PATCH /api/manifests/:id/driver — "Definir Motorista", passo separado de assign (Link)
router.patch('/:id/driver', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const { driverId } = req.body as { driverId?: string };
        if (!driverId) throw new AppError('driverId is required', 400);

        const manifest = await prisma.manifest.findUnique({ where: { id } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && req.user!.hubId && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized', 403);
        }
        if (!manifest.linkId) throw new AppError('Defina o Link (transportador) antes de definir o motorista.', 400);
        if (manifest.status !== 'DRAFT') throw new AppError('Reabra o planejamento ou registre uma correção antes de trocar o motorista.', 409);

        const driver = await prisma.driver.findUnique({ where: { id: driverId }, select: { id: true, active: true } });
        if (!driver || !driver.active) throw new AppError('Motorista não encontrado ou inativo.', 404);

        const current = await prisma.manifestDriverAssignment.findMany({ where: { manifestId: id }, orderBy: { sequence: 'asc' } });
        const updated = await replaceManifestDrivers(id, [driverId, ...current.map((assignment) => assignment.driverId).filter((id) => id !== driverId)], manifest.updatedAt, undefined, manifest.linkId);
        res.json({ success: true, data: updated, message: 'Motorista definido' });
    } catch (error) {
        next(error);
    }
});

// A ordem é operacional: o primeiro condutor é o principal usado no CIOT.
router.put('/:id/drivers', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const { driverIds } = z.object({ driverIds: z.array(z.string().uuid()).min(1).max(10) }).parse(req.body);
        if (new Set(driverIds).size !== driverIds.length) throw new AppError('Não repita o mesmo motorista na viagem.', 400);
        const manifest = await prisma.manifest.findUnique({ where: { id } });
        if (!manifest) throw new AppError('Viagem não encontrada.', 404);
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && manifest.hubId !== req.user!.hubId) throw new AppError('Sem acesso a esta viagem.', 403);
        if (manifest.status !== 'DRAFT') throw new AppError('Retire a oferta ou registre correção antes de alterar os motoristas.', 409);
        if (!manifest.linkId) throw new AppError('Selecione primeiro o transportador.', 400);
        const drivers = await prisma.driver.findMany({ where: { id: { in: driverIds }, active: true } });
        if (drivers.length !== driverIds.length) throw new AppError('Motorista não encontrado ou inativo.', 400);
        const updated = await replaceManifestDrivers(id, driverIds, manifest.updatedAt, undefined, manifest.linkId);
        res.json({ success: true, data: updated });
    } catch (error) {
        if (error instanceof z.ZodError) return next(new AppError(error.errors[0].message, 400));
        next(error);
    }
});

// POST /api/manifests/:id/ciot-dispensa — decisão fiscal justificada e auditada.
router.post('/:id/ciot-dispensa', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const data = ciotDispensaSchema.parse(req.body);
        const updated = await dispenseManifestCiot(String(req.params.id), req.user!, data);
        const warning = await ciotDispensaWarningForManifest(String(req.params.id)).catch(() => null);
        res.json({ success: true, data: updated, message: 'Dispensa de CIOT registrada.', ...(warning ? { warning } : {}) });
    } catch (error) {
        if (error instanceof z.ZodError) return next(new AppError(error.errors[0].message, 400));
        next(error);
    }
});

// POST /api/manifests/:id/ciot-dispensa/desfazer — permitido até a autorização do MDF-e.
router.post('/:id/ciot-dispensa/desfazer', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const updated = await undoManifestCiotDispensa(String(req.params.id), req.user!);
        res.json({ success: true, data: updated, message: 'Dispensa de CIOT desfeita.' });
    } catch (error) {
        next(error);
    }
});

// GET /api/manifests/:id/ciot-suggestion — sugestão Padrao/Fracionado antes de emitir
router.get('/:id/ciot-suggestion', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const manifest = await prisma.manifest.findUnique({ where: { id } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        if (req.user!.roles.includes('HUB') && req.user!.hubId && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized', 403);
        }

        const suggestion = await suggestCiotTipoViagem(id);
        res.json({ success: true, data: { ...suggestion, ...ciotSuggestionDefaults(manifest), ...await getManifestAnttSuggestion(id), recipient: await suggestCiotRecipient(id), override: manifest.ciotTipoViagemOverride } });
    } catch (error) {
        next(error);
    }
});

// GET /api/manifests/:id/antt-floor — prévia editável, sem gravar a Carta Frete.
router.get('/:id/antt-floor', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = String(req.params.id);
        const manifest = await prisma.manifest.findUnique({ where: { id }, select: { hubId: true } });
        if (!manifest) throw new AppError('Viagem não encontrada.', 404);
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && manifest.hubId !== req.user!.hubId) throw new AppError('Sem acesso a esta viagem.', 403);
        const params = z.object({
            tipoCarga: z.coerce.number().int().min(1).max(12).default(5),
            distanceKm: z.coerce.number().positive().finite().optional(),
            altoDesempenho: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
        }).parse(req.query);
        const suggestion = await getManifestAnttSuggestion(id, { useLastCiotDistance: true, ...params });
        res.json({ success: true, data: suggestion.anttFloor });
    } catch (error) {
        if (error instanceof z.ZodError) return next(new AppError(error.errors[0].message, 400));
        next(error);
    }
});

// GET /api/manifests/:id/ciot-status — polling da fila assíncrona
router.get('/:id/ciot-status', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const job = await prisma.ciotEmissionJob.findFirst({ where: { manifestId: id }, orderBy: { createdAt: 'desc' } });
        res.json({ success: true, data: job });
    } catch (error) {
        next(error);
    }
});

// POST /api/manifests/:id/fiscal-closure/retry — repete o encerramento de CIOT/MDF-e que falhou ao
// concluir a viagem. Sem isso o documento fica aberto para sempre e a SEFAZ recusa novo MDF-e da placa.
router.post('/:id/fiscal-closure/retry', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const manifest = await prisma.manifest.findUnique({ where: { id }, select: { id: true, hubId: true, status: true } });
        if (!manifest) throw new AppError('Viagem não encontrada.', 404);
        if (!req.user!.roles.includes('ADMIN') && manifest.hubId !== req.user!.hubId) {
            throw new AppError('Not authorized to modify this manifest', 403);
        }
        if (manifest.status !== 'COMPLETED') throw new AppError('O encerramento fiscal só existe para viagens concluídas.', 409);
        const open = await prisma.manifestFiscalDocument.count({
            where: { manifestId: id, status: 'AUTHORIZED', documentType: { in: ['CIOT', 'MDFE'] } },
        });
        if (!open) throw new AppError('Não há CIOT nem MDF-e aberto nesta viagem.', 409);
        // Também vale para a tarefa que espera a próxima repetição automática; o botão zera a contagem.
        const requeued = await prisma.fiscalClosureTask.updateMany({
            where: { manifestId: id, OR: [{ status: 'RECONCILIATION_REQUIRED' }, { status: 'PENDING', nextAttemptAt: { not: null } }] },
            data: { status: 'PENDING', reason: null, startedAt: null, finishedAt: null, attemptCount: 0, nextAttemptAt: null },
        });
        if (!requeued.count) {
            const existing = await prisma.fiscalClosureTask.findUnique({ where: { manifestId: id }, select: { status: true } });
            if (existing) throw new AppError('O encerramento fiscal desta viagem já está em andamento.', 409);
            await prisma.fiscalClosureTask.create({ data: { manifestId: id } });
        }
        res.status(202).json({ success: true, message: 'Encerramento fiscal reenfileirado. Acompanhe os documentos da viagem.' });
    } catch (error) {
        next(error);
    }
});

// GET /api/manifests/:manifestId/fiscal-documents/:documentId/pdf — CIOT e MDF-e (DAMDFE) autorizados ou já encerrados.
// ADMIN, ou HUB de origem OU destino da viagem (o hub que recebe também imprime). O PDF do MDF-e é baixado do
// provedor e arquivado na primeira vez; depois é servido por URL assinada.
router.get('/:id/fiscal-documents/:documentId/pdf', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const manifestId = String(req.params.id);
        const documentId = String(req.params.documentId);
        const manifest = await prisma.manifest.findUnique({ where: { id: manifestId }, select: { hubId: true, destHubId: true, tripStops: { select: { destHubId: true } } } });
        if (!manifest) throw new AppError('Manifesto não encontrado.', 404);
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN')) {
            const hubId = req.user!.hubId;
            const involved = !!hubId && (manifest.hubId === hubId || manifest.destHubId === hubId || manifest.tripStops.some((stop) => stop.destHubId === hubId));
            if (!involved) throw new AppError('Sem acesso a este manifesto.', 403);
        }
        const document = await prisma.manifestFiscalDocument.findFirst({
            where: { id: documentId, manifestId, documentType: { in: ['CIOT', 'MDFE'] }, status: { in: ['AUTHORIZED', 'CLOSED'] } },
        });
        if (!document) throw new AppError('Documento fiscal autorizado não encontrado.', 404);
        let key = document.pdfUrl?.startsWith('s3:') ? document.pdfUrl.slice(3) : '';
        if (!key && document.documentType === 'MDFE') {
            const archived = await archiveMdfePdf(document.id);
            if (!archived.ok) throw new AppError(`Não foi possível obter o PDF do MDF-e agora: ${archived.error}`, 502);
            key = archived.storageKey;
        }
        if (!key) throw new AppError(`PDF do ${document.documentType === 'CIOT' ? 'CIOT' : 'MDF-e'} não arquivado.`, 404);
        res.json({ downloadUrl: await getObjectDownloadUrl(key, 300), expiresInSeconds: 300 });
    } catch (err) { next(err); }
});

// POST /api/manifests/:id/emit-ciot — emissão assíncrona pela fila BullMQ
router.post('/:id/emit-ciot', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const body = emitCiotSchema.parse(req.body);

        const manifest = await prisma.manifest.findUnique({ where: { id }, include: { link: { include: { ...linkVehicleInclude, person: true } }, driver: { include: { person: true } }, fiscalEmitter: { include: { person: true } }, vehicleAssignments: manifestVehicleAssignmentsInclude, legs: { include: { order: { include: { demand: true } } } } } });
        if (!manifest) throw new AppError('Manifest not found', 404);
        const isAdmin = req.user!.roles.includes('ADMIN');
        if (!isAdmin && (!req.user!.hubId || manifest.hubId !== req.user!.hubId)) {
            throw new AppError('Not authorized', 403);
        }
        if (manifest.status !== 'ACCEPTED') throw new AppError('Aceite a oferta antes de emitir o CIOT desta viagem.', 409);

        // Preflight — falhar cedo com mensagem clara em vez de deixar o job travar depois na eFrete.
        if (!manifest.driverId || !manifest.driver) throw new AppError('Defina o motorista da viagem antes de emitir o CIOT ("Definir Motorista").', 400);
        if (!manifest.link) throw new AppError('Manifesto sem Link (transportador) atribuído.', 400);
        const composition = resolveManifestComposition(manifest);
        ciotCompositionFlag(composition);
        const contratadoRntrc = tractionRntrc(composition, manifest.link.rntrc);
        if (!contratadoRntrc || !manifest.link.carrierType) throw new AppError('Cadastre o RNTRC do cavalo e o tipo de transportador (TAC/ETC/CTC/FROTA) do Link antes de emitir o CIOT.', 400);
        const unitIssues = compositionIssues(composition);
        if (unitIssues.length) {
            throw new AppError(`Complete os dados do veículo antes de emitir o CIOT: ${unitIssues.map((i) => `${i.plate ?? 'cavalo'} (${describeUnitIssues(i)})`).join('; ')}.`, 400);
        }
        if (!manifest.driver.cnhNumber || !manifest.driver.birthDate) throw new AppError('Motorista sem CNH/data de nascimento cadastrados.', 400);
        if (!splitPhone(manifest.driver.phone)) throw new AppError('Motorista sem celular válido (DDD + número) cadastrado para o CIOT.', 400);

        const activeDoc = await prisma.manifestFiscalDocument.findFirst({ where: { manifestId: id, documentType: 'CIOT', status: 'AUTHORIZED' } });
        if (activeDoc) throw new AppError('Já existe um CIOT autorizado para este manifesto. Cancele antes de reemitir.', 409);

        const existingJob = await prisma.ciotEmissionJob.findFirst({ where: { manifestId: id }, orderBy: { createdAt: 'desc' } });
        if (existingJob && ['QUEUED', 'CADASTROS_ENSURING', 'SUBMITTED', 'POLLING'].includes(existingJob.phase)) {
            throw new AppError('Já existe uma emissão de CIOT em processamento para este manifesto.', 409);
        }
        const pdfJob = existingJob?.phase === 'DOWNLOADING_FILES' && existingJob.codigoIdentificacaoOperacao ? existingJob : null;
        const retryJob = existingJob && ['FAILED', 'PENDING_RECONCILIATION'].includes(existingJob.phase) ? existingJob : null;
        const jobEmitterId = getCiotJobEmitterId((pdfJob ?? retryJob)?.requestData);
        const fiscalEmitter = manifest.fiscalEmitter && (!jobEmitterId || jobEmitterId === manifest.fiscalEmitter.id)
            ? manifest.fiscalEmitter
            : await resolveCiotFiscalEmitter(manifest, jobEmitterId);
        if (fiscalEmitter && !isAdmin && fiscalEmitter.hubId !== null && fiscalEmitter.hubId !== req.user!.hubId) {
            throw new AppError('Emitente fiscal não autorizado para este hub.', 403);
        }
        // O CIOT já existe no provedor e só falta arquivar o PDF. Retoma o mesmo job e a mesma operação.
        if (pdfJob) {
            if (!fiscalEmitter) throw new AppError('Emitente do CIOT não encontrado para arquivamento do PDF.', 400);
            await enqueueCiotEmissionJob({ ciotEmissionJobId: pdfJob.id });
            return res.status(202).json({
                success: true,
                data: pdfJob,
                message: 'CIOT já emitido no provedor. Retomando o arquivamento do PDF.',
            });
        }
        if (!fiscalEmitter?.person) throw new AppError('Defina um emitente fiscal ativo com pessoa e endereço para o CIOT.', 400);
        const provider = retryJob ? retryJob.provider ?? 'EFRETE' : fiscalEmitter.ciotProvider ?? 'EFRETE';
        const operationEnvironment = ciotOperationEnvironment(provider, fiscalEmitter, retryJob?.environment);
        const environment = normalizeEfreteEnvironment(operationEnvironment);
        if (provider === 'AILOG') {
            ailogAccessKeyFor(fiscalEmitter);
            if (retryJob?.ailogSubmissionStartedAt) {
                // Retoma só a consulta. A Carta Frete original permanece ligada à tentativa incerta.
                const resumed = await prisma.ciotEmissionJob.updateMany({
                    where: { id: retryJob.id, phase: retryJob.phase },
                    data: { phase: 'QUEUED', attemptCount: 0 },
                });
                if (!resumed.count) throw new AppError('Já existe uma emissão de CIOT em processamento para este manifesto.', 409);
                await enqueueCiotEmissionJob({ ciotEmissionJobId: retryJob.id });
                return res.status(202).json({
                    success: true, data: { ...retryJob, phase: 'QUEUED' }, message: 'Consulta de conciliação do CIOT AILOG enfileirada.',
                });
            }
            for (const payment of body.requestData.pagamentos) mapAilogPayment(payment);
        } else {
            validateCiotPersonAddress(manifest.driver.person, 'Motorista');
            if (composition.traction?.rntrcHolder === undefined) validateCiotPersonAddress(manifest.link.person, 'Proprietário do veículo');
            const holders = new Map(composition.units.filter((unit) => unit.rntrcHolder).map((unit) => [unit.rntrcHolder!.personId, unit.rntrcHolder!]));
            for (const holder of holders.values()) {
                const person = await prisma.person.findUnique({ where: { id: holder.personId } });
                validateCiotPersonAddress(person, `Responsável RNTRC ${holder.name}`);
            }
            if (!isEfreteCredentialsConfigured({ ...fiscalEmitter, efreteEnvironment: operationEnvironment })) {
                throw new AppError('Configure as credenciais eFrete do ambiente do emitente antes de emitir o CIOT.', 503);
            }
        }
        const emitterDocument = fiscalEmitter.person.document.replace(/\D/g, '');
        let contratanteDocument = emitterDocument;
        let contratante = fiscalEmitter.person;
        if (provider === 'EFRETE') {
            try {
                contratanteDocument = resolveMatrizCnpj(emitterDocument, environment);
            } catch (error) {
                throw new AppError(error instanceof Error ? error.message : 'CNPJ do integrador eFrete inválido.', 400);
            }
            // Integrador = próprio emitente dispensa a pessoa separada (e a consulta pública).
            const integradorPerson = contratanteDocument === emitterDocument ? null : await ensureEfreteIntegratorPerson(environment);
            try {
                contratante = resolveCiotContratante(fiscalEmitter.person, integradorPerson, environment);
            } catch (error) {
                throw new AppError(error instanceof Error ? error.message : 'Complete o cadastro do integrador eFrete para homologação.', 400);
            }
        } else if (emitterDocument.length !== 14) {
            throw new AppError('O contratante do CIOT AILOG precisa de um CNPJ válido no emitente fiscal.', 400);
        }
        validateCiotPersonAddress(contratante, 'Contratante');

        const suggestion = await suggestCiotTipoViagem(id);
        const tipoViagem = body.tipoViagemOverride ?? manifest.ciotTipoViagemOverride ?? suggestion.tipoViagem;
        ciotNotasFiscaisFromLegs(manifest.legs, tipoViagem === 'TAC_AGREGADO');
        // Entrega no mesmo município do hub: a eFrete exige CEP; falha aqui, antes de enfileirar.
        const routeManifest = await prisma.manifest.findUnique({ where: { id }, include: {
            hub: { include: { person: true } }, destHub: true, tripStops: { orderBy: { sequence: 'asc' }, include: { destHub: true } },
            legs: { include: { order: { include: { destinatarioPerson: true } } } },
        } });
        if (routeManifest) resolveCiotRouteCeps({ manifest: routeManifest, emitterPerson: fiscalEmitter.person, destinatario: body.requestData.destinatario }, provider === 'AILOG');
        const { contratantesCargaFracionada, composicaoVeicular } = validateCiotPreflight({
            tipoViagem,
            requestData: body.requestData,
            composition,
            contratanteDocument,
            contratadoDocument: manifest.link.document,
            contratantesCargaFracionada: body.contratantesCargaFracionada ?? suggestion.clientDocuments,
        });
        if (tipoViagem === 'TAC_AGREGADO' && !(contratanteDocument === emitterDocument ? fiscalEmitter.rntrc : contratante.rntrc)) {
            throw new AppError('TAC Agregado exige RNTRC do contratante (emitente fiscal ou integrador em homologação).', 400);
        }
        const readiness = await getManifestReadiness(id, body.requestData);
        const efreteRegistrationIssues = ['RNTRC_HOLDER_ADDRESS_PENDING', 'LINK_PERSON_ADDRESS_PENDING', 'DRIVER_ADDRESS_PENDING'];
        const pendingOperational = readiness.issues.filter((issue) => issue.step !== 'fiscal' && issue.severity === 'blocking'
            && (provider === 'EFRETE' || !efreteRegistrationIssues.includes(issue.code)));
        if (pendingOperational.length) {
            throw new AppError(pendingOperational.map((issue) => issue.message).join(' '), 400);
        }
        if (tipoViagem !== 'TAC_AGREGADO') {
            const recipientAddress = body.requestData.destinatario.endereco;
            const recipientCity = await prisma.city.findUnique({ where: { ibgeCode: String(recipientAddress.codigoMunicipio) }, include: { state: true } });
            if (!recipientCity) throw new AppError('Selecione a cidade do destinatário pela busca ou pelo CEP.', 400);
            await validateSelectedAddress({ cep: recipientAddress.cep, city: recipientCity.name, state: recipientCity.state.code, cityIbgeCode: recipientCity.ibgeCode });
        }

        if (body.tipoViagemOverride && body.tipoViagemOverride !== manifest.ciotTipoViagemOverride) {
            await prisma.manifest.update({ where: { id }, data: { ciotTipoViagemOverride: body.tipoViagemOverride } });
        }

        const requestData: StoredCiotRequestData = {
            ...body.requestData, composicaoVeicular, contratantesCargaFracionada, fiscalEmitterId: fiscalEmitter.id,
            ...(provider === 'AILOG' ? { ailogContratanteDocument: contratanteDocument } : {}),
        };

        let job: { id: string };
        if (retryJob) {
            // Retry da mesma tentativa — reusa o idOperacaoCliente (mesma linha, não cria nova).
            job = await prisma.ciotEmissionJob.update({
                where: { id: retryJob.id },
                data: { tipoViagem, requestData: requestData as object, environment: operationEnvironment, phase: 'QUEUED', attemptCount: 0, lastError: null },
            });
        } else {
            const suffix = (await prisma.ciotEmissionJob.count({ where: { manifestId: id } })) + 1;
            job = await prisma.ciotEmissionJob.create({
                data: {
                    manifestId: id,
                    idOperacaoCliente: `CIOT-${id}-${suffix}`,
                    tipoViagem,
                    requestData: requestData as object,
                    environment: operationEnvironment,
                    provider,
                },
            });
        }

        await enqueueCiotEmissionJob({ ciotEmissionJobId: job.id });
        await prisma.ciotEmissionJob.update({ where: { id: job.id }, data: { queueJobId: job.id } });

        res.status(202).json({ success: true, data: job, message: 'Emissão de CIOT enfileirada.' });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return next(new AppError(error.errors[0].message, 400));
        }
        next(error);
    }
});

// POST /api/manifests/:id/cancel-ciot-trip — cascata: Lotação cancela CIOT+MDF-e; Fracionado/TAC_Agregado só CIOT
router.post('/:id/cancel-ciot-trip', authenticate, authorize('ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const { justificativa } = req.body as { justificativa?: string };
        if (!justificativa) throw new AppError('justificativa is required', 400);

        const ciotDoc = await prisma.manifestFiscalDocument.findFirst({
            where: { manifestId: id, documentType: 'CIOT', status: 'AUTHORIZED' },
            orderBy: { createdAt: 'desc' },
            include: { manifest: { select: { fiscalEmitterId: true, hubId: true } } },
        });
        if (!ciotDoc?.number) throw new AppError('Nenhum CIOT autorizado encontrado para este manifesto.', 404);

        const job = await prisma.ciotEmissionJob.findFirst({
            where: { manifestId: id, phase: 'DONE', codigoIdentificacaoOperacao: ciotDoc.number },
            orderBy: { createdAt: 'desc' },
        });

        const emitter = await resolveCiotFiscalEmitter(ciotDoc.manifest, ciotDoc.fiscalEmitterId ?? getCiotJobEmitterId(job?.requestData));
        if (!emitter) throw new AppError('Emitente do CIOT não encontrado para cancelamento.', 400);
        const provider = createCiotProvider(job?.provider, emitter, ciotDoc.environment ?? job?.environment ?? null);
        try {
            await provider.cancel({ codigoIdentificacaoOperacao: ciotDoc.number, protocoloServico: ciotDoc.protocol ?? undefined }, justificativa);
        } catch (error) {
            if (error instanceof AilogApiError) throw new AppError(error.message, error.rejected ? 400 : 502);
            throw error;
        }
        await prisma.manifestFiscalDocument.update({
            where: { id: ciotDoc.id },
            data: { status: 'CANCELLED', cancelledAt: new Date(), statusReason: justificativa },
        });

        // Lotação não permite retificação de CIOT — erro força cancelar CIOT + MDF-e + reemitir os
        // dois. O MDF-e não é cancelado aqui em cascata: o operador confirma pelo botão "Cancelar MDF-e"
        // (`POST /:id/fiscal-documents/:documentId/cancel-mdfe`), que só grava CANCELLED com protocolo.
        let mdfeRequiresManualCancellation: { id: string; accessKey: string | null } | null = null;
        if (job?.tipoViagem === 'PADRAO') {
            const mdfeDoc = await prisma.manifestFiscalDocument.findFirst({
                where: { manifestId: id, documentType: 'MDFE', status: 'AUTHORIZED' },
                orderBy: { createdAt: 'desc' },
            });
            if (mdfeDoc) {
                await prisma.manifestFiscalDocument.update({
                    where: { id: mdfeDoc.id },
                    data: { statusReason: `AÇÃO NECESSÁRIA: cancele este MDF-e (botão Cancelar MDF-e) — CIOT Lotação cancelado: ${justificativa}.` },
                });
                mdfeRequiresManualCancellation = { id: mdfeDoc.id, accessKey: mdfeDoc.accessKey };
            }
        }

        res.json({ success: true, message: 'CIOT cancelado.', mdfeRequiresManualCancellation });
    } catch (error) {
        next(error);
    }
});

export { router as manifestsRouter };
