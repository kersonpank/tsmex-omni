import { TSM_OWN_NUMBER_FLOOR, TSM_OWN_NUMBER_FLOOR_MESSAGE } from '../services/orderNumberFloor.js';
import { sealSecret } from '../lib/secretBox.js';
import { getEfreteIntegratorConfig, normalizeEfreteEnvironment, resolveMatrizCnpj } from '../services/efrete/efreteConfig.js';
import { integratorPersonReady } from '../services/efrete/ensureEfreteIntegratorPerson.js';
import crypto from 'crypto';
import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import { uploadBase64Object } from '../lib/objectStorage.js';
import { AppError } from '../middleware/errorHandler.js';
import { authenticate, authorize, AuthRequest } from '../middleware/auth.js';
import { resolveStoredLogoUrl } from '../services/visualIdentityService.js';
import {
    buildFiscalEmitterReadiness,
    encryptCertificatePassword,
    getCertificateStatus,
} from '../services/fiscalEmitterService.js';
import { getObjectDownloadUrl } from '../lib/objectStorage.js';
import { isAcbrCredentialsConfigured } from '../services/acbr/acbrConfig.js';
import { putAcbrEmpresaCertificado, syncFiscalEmitterToAcbr } from '../services/acbr/acbrEmpresa.js';
import { buildAcbrRuntimeDiagnostics } from '../services/acbr/acbrDiagnostics.js';
import { runEfreteDiagnostics } from '../services/efrete/efreteDiagnostics.js';
import { getCteCfopOption, getCteCstRule } from '../services/fiscal/cteTaxRules.js';
import { CertificateInfoError, readPkcs12Info } from '../services/fiscal/certificateInfo.js';
import {
    getDistribuicaoCheckpointStatus,
    getDistribuicaoCheckpointStatusBatch,
    distribuicaoCheckpointKey,
    type DistribuicaoAmbiente,
    type DistribuicaoCheckpointStatus,
} from '../services/fiscal/distribuicaoCheckpointStatus.js';

const router = Router();

function digitsOnly(s: string): string {
    return s.replace(/\D/g, '');
}

function formatCnpj(document: string): string {
    return digitsOnly(document).replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
}

/** Sincroniza empresa + config CT-e na ACBr quando emitente é ACBR e credenciais globais existem. */
async function trySyncAcbrEmitter(emitterId: string): Promise<{ acbrSync?: { ok: boolean; message?: string } }> {
    const e = await prisma.fiscalEmitter.findUnique({ where: { id: emitterId }, include: { person: true } });
    if (!e || e.provider !== 'ACBR' || !isAcbrCredentialsConfigured()) {
        return {};
    }
    const env = e.environment === 'PRODUCAO' ? 'PRODUCAO' : 'HOMOLOGACAO';
    const sync = await syncFiscalEmitterToAcbr({ environment: env, crt: e.crt, person: e.person });
    if (sync.ok) {
        await prisma.fiscalEmitter.update({
            where: { id: emitterId },
            data: {
                providerEmitterId: digitsOnly(e.person.document),
                providerStatus: 'READY',
            },
        });
    } else {
        await prisma.fiscalEmitter.update({
            where: { id: emitterId },
            data: { providerStatus: 'ERROR' },
        });
    }
    return { acbrSync: { ok: sync.ok, message: sync.message } };
}

const nullableCteTaxString = z.preprocess(
    (v) => (v === '' || v === undefined ? null : v),
    z.string().max(8).nullable().optional(),
);

/** Texto opcional: vazio vira null; limites do grupo seg do MDF-e (xSeg 30, nApol 20). */
const nullableTrimmed = (max: number) => z.preprocess(
    (v) => (typeof v === 'string' ? v.trim() || null : v),
    z.string().max(max).nullable().optional(),
);
/** CNPJ da seguradora: aceita máscara, grava só os 14 dígitos. */
const nullableInsurerCnpj = z.preprocess(
    (v) => (typeof v === 'string' ? v.replace(/\D/g, '') || null : v),
    z.string().length(14, 'CNPJ da seguradora deve ter 14 dígitos.').nullable().optional(),
);

const fiscalEmitterShape = z.object({
    personId: z.string().uuid(),
    hubId: z.string().uuid().nullable().optional(),
    displayName: z.string().max(500).nullable().optional(),
    tradeName: z.string().max(500).nullable().optional(),
    logoUrl: z.string().url().max(2048).nullable().optional(),
    logoStorageKey: z.string().max(1024).nullable().optional(),
    footerNote: z.string().max(2000).nullable().optional(),
    rntrc: z.string().max(64).nullable().optional(),
    taxRegime: z.enum(['SIMPLES_NACIONAL', 'LUCRO_PRESUMIDO', 'LUCRO_REAL', 'MEI', 'OUTRO']).nullable().optional(),
    crt: z.string().max(8).nullable().optional(),
    cteSeries: z.number().int().positive().optional(),
    lastCteNumber: z.number().int().min(0).optional(),
    mdfeSeries: z.number().int().positive().optional(),
    lastMdfeNumber: z.number().int().min(0).optional(),
    lastDceNumber: z.number().int().min(0).optional(),
    lastMinutaNumber: z.number().int().min(TSM_OWN_NUMBER_FLOOR, TSM_OWN_NUMBER_FLOOR_MESSAGE).optional(),
    /** Ambiente ACBr para CT-e/MDF-e. */
    environment: z.enum(['HOMOLOGACAO', 'PRODUCAO']).optional(),
    /** Virada para PRODUCAO: a torre confirma que conferiu série e último número (não é gravado). */
    confirmProductionNumbering: z.boolean().optional(),
    /** Ambiente e-Frete para CIOT, independente do ACBr. */
    efreteEnvironment: z.enum(['HOMOLOGACAO', 'PRODUCAO']).optional(),
    efreteUser: nullableTrimmed(120),
    efretePassword: z.string().max(200).optional(),
    ciotProvider: z.enum(['EFRETE', 'AILOG']).optional(),
    ailogEnvironment: z.enum(['HOMOLOGACAO', 'PRODUCAO']).optional(),
    ailogAccessKey: z.string().trim().max(500).optional(),
    provider: z.enum(['SIMULATED', 'ACBR', 'NUVEM_FISCAL', 'FOCUS_NFE', 'TECNOSPEED', 'PLUGNOTAS', 'OTHER']).optional(),
    providerEmitterId: z.string().max(256).nullable().optional(),
    providerStatus: z.enum(['NOT_CONFIGURED', 'PENDING', 'READY', 'ERROR']).optional(),
    active: z.boolean().optional(),
    defaultForHub: z.boolean().optional(),
    distribuicaoNfeEnabled: z.boolean().optional(),
    defaultCteCfop: nullableCteTaxString,
    defaultCteCst: nullableCteTaxString,
    /** Seguro da carga (RCTR-C) — grupo seg do MDF-e. */
    cargoInsurerName: nullableTrimmed(30),
    cargoInsurerCnpj: nullableInsurerCnpj,
    cargoInsurancePolicyNumber: nullableTrimmed(20),
    /** Averbação eletrônica (AT&M). `atmPassword` vazio/ausente = não altera; nunca é devolvida. */
    averbacaoProvider: z.enum(['NONE', 'ATM']).optional(),
    atmCode: nullableTrimmed(40),
    atmUser: nullableTrimmed(80),
    atmPassword: z.string().max(200).optional(),
    atmEnvironment: z.enum(['HOMOLOGACAO', 'PRODUCAO']).optional(),
    cargoTracked: z.boolean().optional(),
    cargoLoadUnloadCovered: z.boolean().optional(),
    /** Declara o MDF-e na AT&M (averba o RC-V) e se a recusa do RC-V bloqueia a saída. */
    atmDeclareMdfe: z.boolean().optional(),
    rcvBlocksDeparture: z.boolean().optional(),
    /** Peso e valor da carga no MDF-e (e peso no encerramento do CIOT): totais da viagem ou soma dos pedidos. */
    mdfeCargoTotalsSource: z.enum(['TRIP_COUNTER', 'ORDER_REAL_WEIGHT']).optional(),
});

/**
 * Numeração em produção (convivência com o legado, mesmo CNPJ na SEFAZ):
 * - virar para PRODUCAO exige `confirmProductionNumbering` — o contador vem da homologação e a
 *   série precisa ser exclusiva do TSM;
 * - em PRODUCAO o último número só anda para frente (voltar reusaria número já autorizado).
 */
export function assertProductionNumberingChange(
    current: { environment: string; lastCteNumber: number; lastMdfeNumber: number; cteSeries: number; mdfeSeries: number },
    data: { environment?: string; confirmProductionNumbering?: boolean; lastCteNumber?: number; lastMdfeNumber?: number; cteSeries?: number; mdfeSeries?: number },
): void {
    const turningOn = data.environment === 'PRODUCAO' && current.environment !== 'PRODUCAO';
    if (turningOn && data.confirmProductionNumbering !== true) {
        throw new AppError('Para passar para produção, confira a série e o último número de CT-e e MDF-e e marque a confirmação.', 400);
    }
    const inProduction = (data.environment ?? current.environment) === 'PRODUCAO' && !turningOn;
    if (!inProduction) return;
    const sameCteSeries = (data.cteSeries ?? current.cteSeries) === current.cteSeries;
    const sameMdfeSeries = (data.mdfeSeries ?? current.mdfeSeries) === current.mdfeSeries;
    if (sameCteSeries && data.lastCteNumber !== undefined && data.lastCteNumber < current.lastCteNumber) {
        throw new AppError(`Em produção o último CT-e não pode voltar (atual ${current.lastCteNumber}).`, 400);
    }
    if (sameMdfeSeries && data.lastMdfeNumber !== undefined && data.lastMdfeNumber < current.lastMdfeNumber) {
        throw new AppError(`Em produção o último MDF-e não pode voltar (atual ${current.lastMdfeNumber}).`, 400);
    }
}

/** Cifra as senhas recebidas. Se vazias ou ausentes, mantém os valores gravados. */
function sealEmitterPasswords<T extends { atmPassword?: string; efretePassword?: string; ailogAccessKey?: string }>(data: T) {
    const { atmPassword, efretePassword, ailogAccessKey, ...rest } = data;
    return {
        ...rest,
        ...(atmPassword?.trim() ? { atmPasswordEncrypted: sealSecret(atmPassword) } : {}),
        ...(efretePassword?.trim() ? { efretePasswordEncrypted: sealSecret(efretePassword) } : {}),
        ...(ailogAccessKey ? { ailogAccessKeyEncrypted: sealSecret(ailogAccessKey) } : {}),
    };
}

function refineFiscalEmitterCteTax(
    data: { defaultCteCfop?: string | null; defaultCteCst?: string | null },
    ctx: z.RefinementCtx,
) {
    if (data.defaultCteCfop != null && data.defaultCteCfop !== '' && !getCteCfopOption(data.defaultCteCfop)) {
        ctx.addIssue({
            code: 'custom',
            message: 'CFOP padrão não está no catálogo CT-e do sistema.',
            path: ['defaultCteCfop'],
        });
    }
    if (data.defaultCteCst != null && data.defaultCteCst !== '' && !getCteCstRule(data.defaultCteCst)) {
        ctx.addIssue({
            code: 'custom',
            message: 'CST padrão não está habilitado para CT-e no MVP.',
            path: ['defaultCteCst'],
        });
    }
}

const fiscalEmitterSchema = fiscalEmitterShape.superRefine(refineFiscalEmitterCteTax);
const fiscalEmitterPatchSchema = fiscalEmitterShape.partial().superRefine(refineFiscalEmitterCteTax);

const certificateSchema = z.object({
    file: z.string().min(1),
    filename: z.string().min(1),
    mimeType: z.string().optional(),
    password: z.string().min(1),
});

function distribuicaoAmbienteFromEnvironment(environment: string): DistribuicaoAmbiente {
    return environment === 'PRODUCAO' ? 'producao' : 'homologacao';
}

/** `null` quando o documento não é CNPJ — Distribuição DF-e é CNPJ-only (mesma guarda de `ensureDistribuicaoBootstrap.ts`). */
function distribuicaoCnpjFor(emitter: { person?: { document?: string | null; documentType?: string | null } | null }): string | null {
    const doc = emitter.person?.document?.replace(/\D/g, '') ?? '';
    return doc.length === 14 ? doc : null;
}

async function toPublicEmitter(emitter: any, precomputedCheckpoint?: Map<string, DistribuicaoCheckpointStatus>) {
    const {
        certificatePasswordEncrypted: _secret,
        certificateStorageKey: _storageKey,
        atmPasswordEncrypted: _atmSecret,
        efretePasswordEncrypted: _efreteSecret,
        ailogAccessKeyEncrypted: _ailogSecret,
        ...safe
    } = emitter;

    const cpfCnpj = distribuicaoCnpjFor(emitter);
    const ambiente = distribuicaoAmbienteFromEnvironment(safe.environment);
    let distribuicaoNfeCheckpoint: DistribuicaoCheckpointStatus | null = null;
    if (cpfCnpj) {
        distribuicaoNfeCheckpoint = precomputedCheckpoint
            ? precomputedCheckpoint.get(distribuicaoCheckpointKey(cpfCnpj, ambiente)) ?? null
            : await getDistribuicaoCheckpointStatus(cpfCnpj, ambiente);
    }

    return {
        ...safe,
        hasAtmPassword: Boolean(_atmSecret),
        hasEfretePassword: Boolean(_efreteSecret),
        hasAilogAccessKey: Boolean(_ailogSecret),
        logoUrl: await resolveStoredLogoUrl(safe.logoUrl ?? null, safe.logoStorageKey ?? null),
        distribuicaoNfeCheckpoint,
        readiness: buildFiscalEmitterReadiness({
            person: safe.person,
            rntrc: safe.rntrc,
            crt: safe.crt,
            cteSeries: safe.cteSeries,
            environment: safe.environment,
            certificateStorageKey: _storageKey,
            certificatePasswordEncrypted: emitter.certificatePasswordEncrypted,
            provider: safe.provider,
            defaultCteCfop: safe.defaultCteCfop,
            defaultCteCst: safe.defaultCteCst,
        }),
    };
}

function buildEmitterWhereForUser(req: AuthRequest) {
    const isAdmin = req.user?.roles.includes('ADMIN') ?? false;
    const hubId = req.user?.hubId;
    if (isAdmin) return {};
    if (req.user?.roles.includes('HUB') && hubId) {
        return { OR: [{ hubId }, { hubId: null }] };
    }
    return { id: '__forbidden__' };
}

async function assertPersonAndHub(data: { personId: string; hubId?: string | null }) {
    const person = await prisma.person.findUnique({ where: { id: data.personId } });
    if (!person) throw new AppError('Pessoa do emitente não encontrada', 404);
    if (person.documentType !== 'CNPJ') throw new AppError('Emitente credenciado precisa ser Pessoa Jurídica (CNPJ)', 400);

    if (data.hubId) {
        const hub = await prisma.hub.findUnique({ where: { id: data.hubId } });
        if (!hub) throw new AppError('Hub vinculado não encontrado', 404);
    }
}

router.get('/', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const baseWhere = buildEmitterWhereForUser(req);
        const hubIdParam = typeof req.query.hubId === 'string' ? req.query.hubId.trim() : '';
        const hubScope =
            hubIdParam && (req.user?.roles.includes('ADMIN') ?? false)
                ? { OR: [{ hubId: hubIdParam }, { hubId: null }] }
                : null;
        const where =
            hubScope && Object.keys(baseWhere).length > 0
                ? { AND: [baseWhere, hubScope] }
                : hubScope ?? baseWhere;

        const emitters = await prisma.fiscalEmitter.findMany({
            where,
            include: { person: true, hub: true },
            orderBy: [{ active: 'desc' }, { createdAt: 'desc' }],
        });
        const checkpointPairs = emitters
            .map((e) => {
                const cpfCnpj = distribuicaoCnpjFor(e);
                return cpfCnpj ? { cpfCnpj, ambiente: distribuicaoAmbienteFromEnvironment(e.environment) } : null;
            })
            .filter((p): p is { cpfCnpj: string; ambiente: DistribuicaoAmbiente } => p !== null);
        const checkpointMap = await getDistribuicaoCheckpointStatusBatch(checkpointPairs);
        res.json({ success: true, data: await Promise.all(emitters.map((e) => toPublicEmitter(e, checkpointMap))) });
    } catch (error) {
        next(error);
    }
});

router.get('/acbr-diagnostics', authenticate, authorize('ADMIN'), (_req: AuthRequest, res: Response) => {
    res.json({ success: true, data: buildAcbrRuntimeDiagnostics() });
});

// Só sinaliza se o integrador e-Frete está configurado no servidor — nunca devolve usuário, senha nem hash.
router.get('/efrete-status', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    const environment = normalizeEfreteEnvironment(typeof req.query.environment === 'string' ? req.query.environment : undefined);
    let configured = false;
    let integratorCnpjMasked: string | null = null;
    try {
        const { integradorCnpj } = getEfreteIntegratorConfig(environment);
        configured = true;
        const cnpj = (integradorCnpj ?? '').replace(/\D/g, '');
        if (cnpj.length === 14) integratorCnpjMasked = `${cnpj.slice(0, 8)}/****-**`;
    } catch {
        configured = false;
    }
    try {
        const document = resolveMatrizCnpj('', environment);
        const formatted = document.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
        const person = document ? await prisma.person.findFirst({ where: { document: { in: [document, formatted] } } }) : null;
        res.json({ success: true, data: { configured, environment, integratorCnpjMasked, integratorPersonReady: integratorPersonReady(person) } });
    } catch (error) { next(error); }
});

router.get('/:id/efrete-diagnostics', authenticate, authorize('ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const emitter = await prisma.fiscalEmitter.findUnique({
            where: { id: String(req.params.id) },
            select: { id: true, efreteEnvironment: true, efreteUser: true, efretePasswordEncrypted: true },
        });
        if (!emitter) throw new AppError('Emitente credenciado não encontrado', 404);
        res.json({ success: true, data: await runEfreteDiagnostics(emitter) });
    } catch (error) {
        next(error);
    }
});

/** Link assinado (curta duração) para baixar o PFX — só ADMIN; use auditoria nos logs de acesso. */
router.get('/:id/certificate-download', authenticate, authorize('ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const emitter = await prisma.fiscalEmitter.findUnique({
            where: { id },
            select: {
                certificateStorageKey: true,
                certificateFileName: true,
            },
        });
        if (!emitter?.certificateStorageKey) {
            throw new AppError('Nenhum certificado A1 armazenado para este emitente', 404);
        }
        const expiresInSeconds = 900;
        const downloadUrl = await getObjectDownloadUrl(emitter.certificateStorageKey, expiresInSeconds);
        res.json({
            success: true,
            data: {
                downloadUrl,
                filename: emitter.certificateFileName ?? 'certificado.pfx',
                expiresInSeconds,
            },
        });
    } catch (error) {
        next(error);
    }
});

router.get('/:id', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const emitter = await prisma.fiscalEmitter.findUnique({
            where: { id },
            include: { person: true, hub: true },
        });
        if (!emitter) throw new AppError('Emitente credenciado não encontrado', 404);
        const isAdmin = req.user?.roles.includes('ADMIN') ?? false;
        if (!isAdmin && req.user?.roles.includes('HUB') && emitter.hubId && emitter.hubId !== req.user.hubId) {
            throw new AppError('Not authorized to access this fiscal emitter', 403);
        }
        res.json({ success: true, data: await toPublicEmitter(emitter) });
    } catch (error) {
        next(error);
    }
});

router.post('/', authenticate, authorize('ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const data = fiscalEmitterSchema.parse(req.body);
        await assertPersonAndHub(data);
        // Criar já em produção passa pela mesma conferência de numeração da virada.
        assertProductionNumberingChange({ environment: 'HOMOLOGACAO', lastCteNumber: 0, lastMdfeNumber: 0, cteSeries: 1, mdfeSeries: 1 }, data);

        const { provider, providerEmitterId, providerStatus, confirmProductionNumbering: _confirm, ...restCreateRaw } = data;
        const emitter = await prisma.fiscalEmitter.create({
            data: {
                ...sealEmitterPasswords(restCreateRaw),
                provider: provider ?? 'SIMULATED',
                providerEmitterId: providerEmitterId ?? null,
                providerStatus: providerStatus ?? (provider === 'ACBR' ? 'PENDING' : 'NOT_CONFIGURED'),
                hubId: data.hubId ?? null,
                displayName: data.displayName ?? null,
                tradeName: data.tradeName ?? null,
                logoUrl: data.logoUrl ?? null,
                logoStorageKey: data.logoStorageKey ?? null,
                footerNote: data.footerNote ?? null,
                rntrc: data.rntrc ?? null,
                taxRegime: data.taxRegime ?? null,
                crt: data.crt ?? null,
                cteSeries: data.cteSeries ?? 1,
                environment: data.environment ?? 'HOMOLOGACAO',
            },
            include: { person: true, hub: true },
        });

        const acbrExtra = await trySyncAcbrEmitter(emitter.id);
        const fresh = await prisma.fiscalEmitter.findUnique({
            where: { id: emitter.id },
            include: { person: true, hub: true },
        });

        res.status(201).json({ success: true, data: await toPublicEmitter(fresh!), ...acbrExtra });
    } catch (error) {
        if (error instanceof z.ZodError) return next(new AppError(error.errors[0].message, 400));
        next(error);
    }
});

router.patch('/:id', authenticate, authorize('ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const data = fiscalEmitterPatchSchema.parse(req.body);
        const current = await prisma.fiscalEmitter.findUnique({ where: { id } });
        if (!current) throw new AppError('Emitente credenciado não encontrado', 404);

        if (data.personId || data.hubId !== undefined) {
            await assertPersonAndHub({ personId: data.personId ?? current.personId, hubId: data.hubId ?? null });
        }
        assertProductionNumberingChange(current, data);

        const { confirmProductionNumbering: _confirm, ...withoutConfirm } = data;
        const emitter = await prisma.fiscalEmitter.update({
            where: { id },
            data: sealEmitterPasswords(withoutConfirm),
            include: { person: true, hub: true },
        });
        const acbrExtra = await trySyncAcbrEmitter(emitter.id);
        const fresh = await prisma.fiscalEmitter.findUnique({
            where: { id },
            include: { person: true, hub: true },
        });
        res.json({ success: true, data: await toPublicEmitter(fresh!), ...acbrExtra });
    } catch (error) {
        if (error instanceof z.ZodError) return next(new AppError(error.errors[0].message, 400));
        next(error);
    }
});

router.post('/:id/certificate', authenticate, authorize('ADMIN'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const data = certificateSchema.parse(req.body);
        const emitter = await prisma.fiscalEmitter.findUnique({ where: { id }, include: { person: true } });
        if (!emitter) throw new AppError('Emitente credenciado não encontrado', 404);

        const lowerName = data.filename.toLowerCase();
        if (!lowerName.endsWith('.pfx') && !lowerName.endsWith('.p12')) {
            throw new AppError('Certificado A1 deve ser .pfx ou .p12', 400);
        }

        const certificateInfo = readPkcs12Info(data.file, data.password);
        if (certificateInfo.cnpj && certificateInfo.cnpj !== digitsOnly(emitter.person.document)) {
            throw new AppError(
                `Este certificado é do CNPJ ${formatCnpj(certificateInfo.cnpj)}, mas o emitente é ${formatCnpj(emitter.person.document)}.`,
                400,
            );
        }

        const upload = await uploadBase64Object({
            base64: data.file,
            fileName: data.filename,
            mimeType: data.mimeType ?? 'application/x-pkcs12',
            keyPrefix: `fiscal/emitters/${emitter.id}/certificates`,
        });

        const passwordEncrypted = encryptCertificatePassword(data.password);
        const updated = await prisma.fiscalEmitter.update({
            where: { id: emitter.id },
            data: {
                certificateStorageKey: upload.storageKey,
                certificateFileName: data.filename,
                certificatePasswordEncrypted: passwordEncrypted,
                certificateExpiresAt: certificateInfo.notAfter,
                certificateFingerprint: crypto.createHash('sha256').update(upload.checksum).digest('hex'),
                certificateStatus: getCertificateStatus({
                    certificateStorageKey: upload.storageKey,
                    certificatePasswordEncrypted: passwordEncrypted,
                    certificateExpiresAt: certificateInfo.notAfter,
                }),
            },
            include: { person: true, hub: true },
        });

        let acbrCert: { ok: boolean; message?: string } | undefined;
        if (updated.provider === 'ACBR' && isAcbrCredentialsConfigured()) {
            const env = updated.environment === 'PRODUCAO' ? 'PRODUCAO' : 'HOMOLOGACAO';
            const certRes = await putAcbrEmpresaCertificado(updated.person, env, data.file, data.password);
            acbrCert = { ok: certRes.ok, message: certRes.message };
            await prisma.fiscalEmitter.update({
                where: { id: updated.id },
                data: { providerStatus: certRes.ok ? 'READY' : 'ERROR' },
            });
        }

        const afterCert = await prisma.fiscalEmitter.findUnique({
            where: { id: updated.id },
            include: { person: true, hub: true },
        });

        res.json({
            success: true,
            data: await toPublicEmitter(afterCert!),
            ...(acbrCert ? { acbrCertificate: acbrCert } : {}),
        });
    } catch (error) {
        if (error instanceof CertificateInfoError) {
            return next(new AppError('Senha do certificado incorreta ou arquivo inválido.', 400));
        }
        if (error instanceof z.ZodError) return next(new AppError(error.errors[0].message, 400));
        next(error);
    }
});

router.get('/:id/readiness', authenticate, authorize('ADMIN', 'HUB'), async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = req.params.id as string;
        const emitter = await prisma.fiscalEmitter.findUnique({
            where: { id },
            include: { person: true, hub: true },
        });
        if (!emitter) throw new AppError('Emitente credenciado não encontrado', 404);
        const isAdmin = req.user?.roles.includes('ADMIN') ?? false;
        if (!isAdmin && req.user?.roles.includes('HUB') && emitter.hubId && emitter.hubId !== req.user.hubId) {
            throw new AppError('Not authorized to access this fiscal emitter', 403);
        }
        const publicEmitter = await toPublicEmitter(emitter);
        res.json({ success: true, data: publicEmitter.readiness });
    } catch (error) {
        next(error);
    }
});

export { router as fiscalEmittersRouter };
