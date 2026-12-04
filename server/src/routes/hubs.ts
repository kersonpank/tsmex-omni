import { TSM_OWN_NUMBER_FLOOR, TSM_OWN_NUMBER_FLOOR_MESSAGE } from '../services/orderNumberFloor.js';
import { randomUUID } from 'node:crypto';
import { CoverageFeeUnit } from '@prisma/client';
import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { newPasswordSchema } from '../lib/passwordPolicy.js';
import bcrypt from 'bcryptjs';
import prisma from '../lib/prisma.js';
import { AppError } from '../middleware/errorHandler.js';
import { authenticate, authorize, AuthRequest } from '../middleware/auth.js';
import { resolveCatalogCity } from '../services/selectedCity.js';
import { getNextOrderNumber } from '../services/orderSequence.js';
import { validateGatewayAssignment } from '../services/hubCargo/hubGateway.js';
import { assertHubInvite, signHubInvite } from '../services/hubInvite.js';

const router = Router();

function normalizeDocument(doc: string): string {
    return doc.replace(/\D/g, '');
}

function inferDocumentType(doc: string): 'CPF' | 'CNPJ' {
    const digits = normalizeDocument(doc);
    return digits.length === 11 ? 'CPF' : 'CNPJ';
}

// Validation schema
const hubSchema = z.object({
    name: z.string().min(1, 'Name is required'),
    code: z.string().min(1, 'Code is required'),
    city: z.string().min(1, 'City is required'),
    state: z.string().length(2, 'State must be 2 characters'),
    personId: z.string().uuid().optional(),
    address: z.string().optional(),
    lat: z.number().optional(),
    lng: z.number().optional(),
    coverageCities: z.array(z.string()).default([]),
    coverageRadius: z.number().optional(),
    storageCapacity: z.number().optional(),
    dailyThroughput: z.number().optional(),
    managerName: z.string().optional(),
    phone: z.string().optional(),
    email: z.string().email().optional(),
    canOrchestrate: z.boolean().default(false),
    active: z.boolean().default(true),
    // Fiscal / emissao CT-e e Minuta
    rntrc: z.string().optional().nullable(),
    lastCteNumber: z.number().int().min(0).optional(),
    lastMinutaNumber: z.number().int().min(TSM_OWN_NUMBER_FLOOR, TSM_OWN_NUMBER_FLOOR_MESSAGE).optional(),
    simplesNacional: z.boolean().optional().nullable(),
    cityIbgeCode: z.string().optional().nullable(),
    // Topologia: hub tronco que abastece esta unidade (null = direto do tronco / nenhum)
    gatewayHubId: z.string().uuid().optional().nullable(),
});

const addHubUserSchema = z.object({
    document: z.string().min(1, 'Documento (CPF/CNPJ) é obrigatório'),
    legalName: z.string().min(1, 'Nome ou razão social é obrigatório'),
    email: z.string().email('Email inválido'),
    password: newPasswordSchema,
    permissions: z.array(z.string()).optional().default([]),
});

const entradaHubSchema = z.object({
    clientId: z.string().uuid(),
    nfNumber: z.string().min(1, 'NF number is required'),
    nfValue: z.number().positive('NF value must be positive'),
    origin: z.string().min(1, 'Origin is required'),
    destination: z.string().min(1, 'Destination is required'),
    commodity: z.string().min(1, 'Commodity is required'),
    weight: z.number().positive('Weight must be positive'),
    volume: z.number().positive('Volume must be positive'),
    units: z.number().int().positive().default(1),
    riskClass: z.enum(['A', 'B', 'C']).default('B'),
});

// GET /api/hubs - List all hubs (HUB user sees only their hub)
router.get('/', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const { active, state } = req.query;

        const where: any = {
            ...(active !== undefined ? { active: active === 'true' } : {}),
            ...(state ? { state: state as string } : {}),
        };

        // Hub vê o diretório completo de hubs (todos pertencem à mesma transportadora TSM,
        // não é fronteira multi-tenant) — precisa disso pra escolher hub destino ao criar uma
        // viagem TRANSFER. A restrição por hubId é só pras entidades operacionais do próprio
        // hub (pedidos, manifestos, demandas), não pro diretório de hubs em si.

        const hubs = await prisma.hub.findMany({
            where,
            orderBy: { name: 'asc' },
            include: {
                person: { select: { id: true, document: true, legalName: true, cep: true, address: true, number: true, complement: true, neighborhood: true, city: true, state: true, cityIbgeCode: true } },
            },
        });

        res.json({
            success: true,
            data: hubs,
        });
    } catch (error) {
        next(error);
    }
});

// POST /api/hubs/entrada - Registrar entrada de mercadoria no hub (HUB user only)
router.post('/entrada', authenticate, authorize('HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        if (!req.user!.hubId) {
            throw new AppError('Hub user has no hub assigned', 403);
        }

        const data = entradaHubSchema.parse(req.body);

        const client = await prisma.client.findUnique({
            where: { id: data.clientId },
        });
        if (!client) {
            throw new AppError('Client not found', 404);
        }

        const hub = await prisma.hub.findUnique({
            where: { id: req.user!.hubId! },
        });
        if (!hub || !hub.active) {
            throw new AppError('Hub not found or inactive', 404);
        }

        const result = await prisma.$transaction(async (tx) => {
            const orderNumber = await getNextOrderNumber(tx);
            const demand = await tx.demand.create({
                data: {
                    clientId: data.clientId,
                    orderNumber,
                    nfNumber: data.nfNumber,
                    nfValue: data.nfValue,
                    origin: data.origin,
                    destination: data.destination,
                    commodity: data.commodity,
                    weight: data.weight,
                    volume: data.volume,
                    units: data.units,
                    riskClass: data.riskClass as 'A' | 'B' | 'C',
                    intentType: 'DROP_AT_HUB',
                    status: 'CONVERTED',
                    sourceType: 'FORM',
                },
            });

            await tx.demandEvent.create({
                data: {
                    demandId: demand.id,
                    status: 'CONVERTED',
                    description: 'Entrada registrada no hub',
                    location: hub.city + ', ' + hub.state,
                },
            });

            const order = await tx.order.create({
                data: {
                    demandId: demand.id,
                    nfNumber: demand.nfNumber,
                    status: 'AT_HUB',
                    currentHubId: req.user!.hubId!,
                    enteredAtHubAt: new Date(),
                },
            });

            await tx.orderHistory.create({
                data: {
                    orderId: order.id,
                    eventType: 'AT_HUB',
                    description: 'Entrada de mercadoria registrada no hub',
                    location: hub.city + ', ' + hub.state,
                },
            });

            return { demand, order };
        });

        const fullOrder = await prisma.order.findUnique({
            where: { id: result.order.id },
            include: {
                demand: { include: { client: { select: { companyName: true } } } },
                currentHub: { select: { id: true, name: true, code: true } },
            },
        });

        res.status(201).json({
            success: true,
            data: fullOrder,
            message: 'Entrada registrada no hub',
        });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return next(new AppError(error.errors[0].message, 400));
        }
        next(error);
    }
});

// POST /api/hubs/:id/invites - Gera link de convite (ADMIN, ou HUB do próprio depósito)
router.post('/:id/invites', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const isAdmin = req.user!.roles.includes('ADMIN');
        if (!isAdmin && req.user!.hubId !== id) {
            throw new AppError('Você só pode convidar operadores para o seu depósito.', 403);
        }
        const hub = await prisma.hub.findUnique({ where: { id }, select: { id: true, active: true } });
        if (!hub || !hub.active) throw new AppError('Hub não encontrado ou inativo', 404);
        res.status(201).json({ success: true, data: { token: signHubInvite(id), expiresInDays: 7 } });
    } catch (error) {
        next(error);
    }
});

// GET /api/hubs/:id/cadastro-info - Info para página de cadastro (público, exige convite)
router.get('/:id/cadastro-info', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        assertHubInvite(req.query.token, id);
        const hub = await prisma.hub.findUnique({
            where: { id },
            select: { id: true, name: true, code: true, active: true },
        });
        if (!hub || !hub.active) {
            throw new AppError('Hub não encontrado ou inativo', 404);
        }
        res.json({ success: true, data: { name: hub.name, code: hub.code } });
    } catch (error) {
        next(error);
    }
});

// POST /api/hubs/:id/register - Cadastro público via link de convite (token assinado, sem sessão)
router.post('/:id/register', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const hubId = req.params.id as string;
        assertHubInvite(req.body?.inviteToken, hubId);
        const body = addHubUserSchema.parse(req.body);

        const hub = await prisma.hub.findUnique({
            where: { id: hubId },
        });
        if (!hub || !hub.active) {
            throw new AppError('Hub não encontrado ou inativo', 404);
        }

        const doc = normalizeDocument(body.document);
        if (doc.length < 11) {
            throw new AppError('Documento inválido', 400);
        }

        const documentType = inferDocumentType(body.document);

        let person = await prisma.person.findUnique({
            where: { document: doc },
        });
        if (!person) {
            person = await prisma.person.create({
                data: {
                    documentType,
                    document: doc,
                    legalName: body.legalName,
                    country: 'BRASIL',
                },
            });
        }

        const existingUser = await prisma.user.findUnique({
            where: { email: body.email },
        });

        if (existingUser) {
            // Multi-conta: adicionar HUB ao usuário existente (verificar senha)
            const validPassword = await bcrypt.compare(body.password, existingUser.password);
            if (!validPassword) {
                throw new AppError('Senha incorreta para este email. Use a senha da sua conta existente.', 401);
            }
            const hasHub = (existingUser.roles ?? []).includes('HUB');
            if (hasHub && existingUser.hubId === hubId) {
                throw new AppError('Você já está cadastrado neste depósito.', 400);
            }
            if (hasHub && existingUser.hubId !== hubId) {
                throw new AppError('Você já opera outro depósito. Contate o admin para adicionar este.', 400);
            }
            const newRoles = [...(existingUser.roles ?? []), 'HUB'] as import('@prisma/client').UserRole[];
            const user = await prisma.user.update({
                where: { id: existingUser.id },
                data: {
                    roles: newRoles,
                    hubId,
                    personId: person.id,
                },
            });
            return res.status(201).json({
                success: true,
                data: {
                    id: user.id,
                    email: user.email,
                    hubId: user.hubId,
                    message: 'Perfil Hub atribuído. Faça login para acessar.',
                },
            });
        }

        const hashedPassword = await bcrypt.hash(body.password, 10);

        const user = await prisma.user.create({
            data: {
                email: body.email,
                password: hashedPassword,
                roles: ['HUB'],
                personId: person.id,
                hubId,
                // Cadastro público nunca concede permissões: quem convida as define depois (usersApi.updatePermissions).
                permissions: [],
            },
        });

        res.status(201).json({
            success: true,
            data: {
                id: user.id,
                email: user.email,
                hubId: user.hubId,
                message: 'Conta criada. Faça login para acessar.',
            },
        });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return next(new AppError(error.errors[0].message, 400));
        }
        next(error);
    }
});

// POST /api/hubs/:id/users - Create HUB user (Admin only); document creates/finds Person
router.post('/:id/users', authenticate, authorize('ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const hubId = req.params.id as string;
        const body = addHubUserSchema.parse(req.body);

        const hub = await prisma.hub.findUnique({
            where: { id: hubId },
        });
        if (!hub || !hub.active) {
            throw new AppError('Hub não encontrado ou inativo', 404);
        }

        const doc = normalizeDocument(body.document);
        if (doc.length < 11) {
            throw new AppError('Documento inválido', 400);
        }

        const documentType = inferDocumentType(body.document);

        let person = await prisma.person.findUnique({
            where: { document: doc },
        });
        if (!person) {
            person = await prisma.person.create({
                data: {
                    documentType,
                    document: doc,
                    legalName: body.legalName,
                    country: 'BRASIL',
                },
            });
        }

        const existingUser = await prisma.user.findUnique({
            where: { email: body.email },
        });
        if (existingUser) {
            throw new AppError('Email já cadastrado', 400);
        }

        const hashedPassword = await bcrypt.hash(body.password, 10);

        const user = await prisma.user.create({
            data: {
                email: body.email,
                password: hashedPassword,
                roles: ['HUB'],
                personId: person.id,
                hubId,
                permissions: body.permissions ?? [],
            },
        });

        res.status(201).json({
            success: true,
            data: {
                id: user.id,
                email: user.email,
                hubId: user.hubId,
                personId: user.personId,
                permissions: user.permissions,
            },
        });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return next(new AppError(error.errors[0].message, 400));
        }
        next(error);
    }
});

// ========================================
// Cobertura rica (tabela de roteamento da teia — G1)
// ========================================

const invalidCoveragePricingTable = 'Tabela de preço inválida para cobertura';
const coverageEntrySchema = z.object({
    cityIbgeCode: z.string().regex(/^\d{7}$/, 'Código IBGE deve ter 7 dígitos'),
    leadTimeDays: z.number().int().min(0).max(60).optional(),
    priority: z.number().int().min(1).max(9999).default(100),
    active: z.boolean().default(true),
    pricingTableId: z.string().min(1, invalidCoveragePricingTable).nullable().optional(), // tabelas do seed têm id não-UUID
    tdeValue: z.number({ message: 'O valor da TDE deve ser numérico.' })
        .finite('O valor da TDE é inválido.').min(0, 'O valor da TDE deve ser maior ou igual a zero.').nullish(),
    tdeUnit: z.nativeEnum(CoverageFeeUnit, { message: 'O tipo da TDE é inválido.' }).default(CoverageFeeUnit.PERCENT_FREIGHT),
    tdeFixed: z.number({ message: 'O valor fixo da TDE deve ser numérico.' })
        .min(0, 'O valor fixo da TDE deve ser maior ou igual a zero.')
        // A coluna DECIMAL(65,30) comporta 35 dígitos inteiros.
        .lt(1e35, 'O valor fixo da TDE excede o limite de armazenamento.').nullish(),
}).superRefine(({ tdeValue, tdeUnit }, ctx) => {
    const perKg = tdeUnit === CoverageFeeUnit.RS_KG;
    if (tdeValue != null && tdeValue > (perKg ? 1000 : 100)) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['tdeValue'],
            message: perKg ? 'A TDE por kg deve ser de até R$ 1.000.' : 'O percentual da TDE deve ser de até 100%.',
        });
    }
});
const coverageBodySchema = z.object({ entries: z.array(coverageEntrySchema).max(500) });

async function listHubCoverage(db: Pick<typeof prisma, 'hubCoverage'>, hubId: string) {
    const entries = await db.hubCoverage.findMany({
        where: { hubId },
        orderBy: [{ priority: 'asc' }, { cityName: 'asc' }],
        include: { pricingTable: { select: { id: true, description: true } } },
    });
    return entries.map(({ pricingTable, tdeValue, tdeFixed, ...entry }) => ({
        ...entry,
        pricingTableName: pricingTable?.description ?? null,
        tdeValue: tdeValue == null ? null : Number(tdeValue),
        tdeFixed: tdeFixed == null ? null : Number(tdeFixed),
    }));
}

// GET /api/hubs/:id/coverage — ADMIN ou o próprio hub
router.get('/:id/coverage', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && req.user!.hubId !== id) {
            throw new AppError('Not authorized to access this hub', 403);
        }
        const entries = await listHubCoverage(prisma, id);
        res.json({ success: true, data: entries });
    } catch (error) {
        next(error);
    }
});

// PUT /api/hubs/:id/coverage — substitui a cobertura do hub (ADMIN). Valida cada
// cidade contra a base IBGE e grava nome/UF oficiais; operação atômica.
router.put('/:id/coverage', authenticate, authorize('ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const { entries } = coverageBodySchema.parse(req.body);
        const hub = await prisma.hub.findUnique({ where: { id }, select: { id: true } });
        if (!hub) throw new AppError('Hub not found', 404);

        const codes = [...new Set(entries.map((e) => e.cityIbgeCode))];
        if (codes.length !== entries.length) throw new AppError('Cidade repetida na cobertura.', 400);
        const cities = await prisma.city.findMany({
            where: { ibgeCode: { in: codes } },
            select: { ibgeCode: true, name: true, state: { select: { code: true } } },
        });
        const byCode = new Map(cities.map((c) => [c.ibgeCode, c]));
        const missing = codes.filter((c) => !byCode.has(c));
        if (missing.length > 0) throw new AppError(`Código IBGE desconhecido: ${missing.join(', ')}`, 400);

        const pricingTableIds = [...new Set(entries.map((entry) => entry.pricingTableId).filter((id) => id != null))];
        const saved = await prisma.$transaction(async (tx) => {
            if (pricingTableIds.length > 0) {
                const validTables = await tx.pricingTable.findMany({
                    where: { id: { in: pricingTableIds }, type: 'GENERAL', active: true },
                    select: { id: true },
                });
                if (validTables.length !== pricingTableIds.length) {
                    throw new AppError(invalidCoveragePricingTable, 400);
                }
            }
            await tx.hubCoverage.deleteMany({ where: { hubId: id } });
            if (entries.length > 0) {
                await tx.hubCoverage.createMany({
                    data: entries.map((e) => ({
                        hubId: id,
                        cityIbgeCode: e.cityIbgeCode,
                        cityName: byCode.get(e.cityIbgeCode)!.name,
                        state: byCode.get(e.cityIbgeCode)!.state.code,
                        leadTimeDays: e.leadTimeDays ?? null,
                        priority: e.priority,
                        active: e.active,
                        pricingTableId: e.pricingTableId ?? null,
                        tdeValue: e.tdeValue ?? null,
                        tdeUnit: e.tdeUnit,
                        tdeFixed: e.tdeFixed ?? null,
                    })),
                });
            }
            return listHubCoverage(tx, id);
        });
        res.json({ success: true, data: saved });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return next(new AppError(error.errors[0]?.message ?? 'Cobertura inválida.', 400));
        }
        next(error);
    }
});

const hubRouteSchema = z.object({
    id: z.string().optional(),
    name: z.string().trim().min(1, 'Nome da rota é obrigatório'),
    notes: z.string().optional(),
    active: z.boolean().default(true),
    stops: z.array(z.object({
        cityIbgeCode: z.string().regex(/^\d{7}$/, 'Código IBGE deve ter 7 dígitos'),
    })).max(60, 'Cada rota pode ter até 60 paradas'),
});
const hubRoutesBodySchema = z.object({ routes: z.array(hubRouteSchema).max(50, 'O hub pode ter até 50 rotas') });

function listHubRoutes(db: Pick<typeof prisma, 'hubRoute'>, hubId: string) {
    return db.hubRoute.findMany({
        where: { hubId },
        orderBy: { name: 'asc' },
        select: {
            id: true,
            name: true,
            notes: true,
            active: true,
            stops: {
                orderBy: { sequence: 'asc' },
                select: { sequence: true, cityIbgeCode: true, cityName: true, state: true },
            },
        },
    });
}

// GET /api/hubs/:id/routes — ADMIN ou o próprio hub
router.get('/:id/routes', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        if (req.user!.roles.includes('HUB') && !req.user!.roles.includes('ADMIN') && req.user!.hubId !== id) {
            throw new AppError('Not authorized to access this hub', 403);
        }
        const routes = await listHubRoutes(prisma, id);
        res.json({ success: true, data: routes });
    } catch (error) {
        next(error);
    }
});

// PUT /api/hubs/:id/routes — substitui as rotas do hub (ADMIN)
router.put('/:id/routes', authenticate, authorize('ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const { routes } = hubRoutesBodySchema.parse(req.body);
        const names = new Set<string>();
        for (const route of routes) {
            const name = route.name.toLowerCase();
            if (names.has(name)) throw new AppError(`Nome de rota duplicado: ${route.name}`, 400);
            names.add(name);
            if (new Set(route.stops.map(({ cityIbgeCode }) => cityIbgeCode)).size !== route.stops.length) {
                throw new AppError(`Cidade repetida na rota ${route.name}`, 400);
            }
        }

        const codes = [...new Set(routes.flatMap(({ stops }) => stops.map(({ cityIbgeCode }) => cityIbgeCode)))];
        const saved = await prisma.$transaction(async (tx) => {
            // Serializa substituições do mesmo hub, inclusive quando a lista de rotas está vazia.
            const [hub] = await tx.$queryRaw<{ cityIbgeCode: string | null }[]>`
                SELECT "cityIbgeCode" FROM "Hub" WHERE "id" = ${id} FOR NO KEY UPDATE
            `;
            if (!hub) throw new AppError('Hub not found', 404);

            const coverage = await tx.hubCoverage.findMany({
                where: { hubId: id, active: true, cityIbgeCode: { in: codes } },
                select: { cityIbgeCode: true },
            });
            const activeCodes = new Set(coverage.map(({ cityIbgeCode }) => cityIbgeCode));
            const cities = await tx.city.findMany({
                where: { ibgeCode: { in: codes } },
                select: { ibgeCode: true, name: true, state: { select: { code: true } } },
            });
            const citiesByCode = new Map(cities.map((city) => [city.ibgeCode, city]));
            const existing = routes.some((route) => route.id !== undefined)
                ? await tx.hubRoute.findMany({ where: { hubId: id }, select: { id: true } })
                : [];
            const existingIds = new Set(existing.map((route) => route.id));
            const replacementIds = new Set<string>();
            const replacements = routes.map((route) => {
                const routeId = route.id !== undefined && existingIds.has(route.id) ? route.id : randomUUID();
                if (replacementIds.has(routeId)) throw new AppError('Identificador de rota duplicado', 400);
                replacementIds.add(routeId);
                const stops = route.stops.map(({ cityIbgeCode }, index) => {
                    const city = citiesByCode.get(cityIbgeCode);
                    if (!city) throw new AppError(`Código IBGE desconhecido: ${cityIbgeCode}`, 400);
                    if (cityIbgeCode !== hub.cityIbgeCode && !activeCodes.has(cityIbgeCode)) {
                        throw new AppError(`${city.name}/${city.state.code} não está na cobertura do hub`, 400);
                    }
                    return { routeId, cityIbgeCode, cityName: city.name, state: city.state.code, sequence: index + 1 };
                });
                return {
                    route: { id: routeId, hubId: id, name: route.name, notes: route.notes?.trim() || null, active: route.active },
                    stops,
                };
            });

            await tx.hubRoute.deleteMany({ where: { hubId: id } });
            if (replacements.length > 0) {
                await tx.hubRoute.createMany({ data: replacements.map(({ route }) => route) });
            }
            const stops = replacements.flatMap((replacement) => replacement.stops);
            if (stops.length > 0) {
                await tx.hubRouteStop.createMany({ data: stops });
            }
            return listHubRoutes(tx, id);
        }, { isolationLevel: 'ReadCommitted' });
        res.json({ success: true, data: saved });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return next(new AppError(error.errors[0]?.message ?? 'Rotas inválidas.', 400));
        }
        next(error);
    }
});

// GET /api/hubs/:id
router.get('/:id', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;

        if (req.user!.roles.includes('HUB') && req.user!.hubId !== id) {
            throw new AppError('Not authorized to access this hub', 403);
        }

        const hub = await prisma.hub.findUnique({
            where: { id: id },
            include: {
                person: { select: { id: true, document: true, legalName: true } },
                _count: {
                    select: { manifests: true, ordersAtHub: true }
                }
            }
        });

        if (!hub) {
            throw new AppError('Hub not found', 404);
        }

        res.json({
            success: true,
            data: hub,
        });
    } catch (error) {
        next(error);
    }
});

// POST /api/hubs - Create hub (Admin only)
router.post('/', authenticate, authorize('ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const data = hubSchema.parse(req.body);

        // Check if code exists
        const existing = await prisma.hub.findUnique({
            where: { code: data.code }
        });

        if (existing) {
            throw new AppError('Hub code already exists', 400);
        }

        if (data.city || data.state || data.cityIbgeCode) {
            Object.assign(data, await resolveCatalogCity(data));
        }

        if (data.gatewayHubId) {
            validateGatewayAssignment(null, data.gatewayHubId, await prisma.hub.findMany({ select: { id: true, active: true, gatewayHubId: true } }));
        }

        const hub = await prisma.hub.create({
            data,
        });

        res.status(201).json({
            success: true,
            data: hub,
        });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return next(new AppError(error.errors[0].message, 400));
        }
        next(error);
    }
});

// PATCH /api/hubs/:id - Update hub (Admin only)
router.patch('/:id', authenticate, authorize('ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const data = hubSchema.partial().parse(req.body);

        const current = await prisma.hub.findUnique({ where: { id: id } });
        if (!current) throw new AppError('Hub not found', 404);

        if (data.city !== undefined || data.state !== undefined || data.cityIbgeCode !== undefined) {
            Object.assign(data, await resolveCatalogCity({
                city: data.city ?? current.city,
                state: data.state ?? current.state,
                cityIbgeCode: data.cityIbgeCode || null,
            }));
        } else if (!current.cityIbgeCode) {
            // Hub antigo sem IBGE: qualquer edição completa a cidade pelo catálogo, sem travar a edição.
            const filled = await resolveCatalogCity({ city: current.city, state: current.state }).catch(() => null);
            if (filled) Object.assign(data, filled);
        }

        if (data.gatewayHubId) {
            validateGatewayAssignment(id, data.gatewayHubId, await prisma.hub.findMany({ select: { id: true, active: true, gatewayHubId: true } }));
        }

        const hub = await prisma.hub.update({
            where: { id: id },
            data,
        });

        res.json({
            success: true,
            data: hub,
        });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return next(new AppError(error.errors[0].message, 400));
        }
        next(error);
    }
});

// DELETE /api/hubs/:id - Soft delete (Admin only)
router.delete('/:id', authenticate, authorize('ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;

        await prisma.hub.update({
            where: { id: id },
            data: { active: false },
        });

        res.json({
            success: true,
            message: 'Hub deactivated',
        });
    } catch (error) {
        next(error);
    }
});

// GET /api/hubs/search/coverage - Search hubs by city coverage
router.get('/search/coverage', authenticate, async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const { city } = req.query;

        if (!city) {
            throw new AppError('City parameter is required', 400);
        }

        const hubs = await prisma.hub.findMany({
            where: {
                active: true,
                coverageCities: {
                    has: city as string,
                },
            },
        });

        res.json({
            success: true,
            data: hubs,
        });
    } catch (error) {
        next(error);
    }
});

export { router as hubsRouter };
