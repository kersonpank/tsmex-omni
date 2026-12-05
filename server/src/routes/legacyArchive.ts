import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { getObjectDownloadUrl } from '../lib/objectStorage.js';
import prisma from '../lib/prisma.js';
import { authenticate, authorize, AuthRequest } from '../middleware/auth.js';
import { AppError } from '../middleware/errorHandler.js';
import { archiveLegacyRows, legacyArchiveSummary, parseLegacyExport, searchLegacyArchive } from '../services/legacyImport/legacyArchive.js';
import { buildLegacyDossier, legacyFacets } from '../services/legacyImport/legacyDossier.js';

/** Arquivo do sistema legado (histórico completo exportado de lá). Só ADMIN. Montado em /api/legacy-archive. */
const router = Router();
router.use(authenticate, authorize('ADMIN'));

const cutoverFields = { legacyCutoverAt: true, legacyCutoverBy: true, legacySyncScheduled: true } as const;

router.get('/sync-runs', async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(100).default(10) }).parse(req.query);
        const [runs, settings] = await Promise.all([
            prisma.legacySyncRun.findMany({ take: limit, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }] }),
            prisma.operationSettings.findUnique({ where: { id: 'global' }, select: { legacySyncScheduled: true } }),
        ]);
        const override = process.env.LEGADO_SYNC_ATIVO;
        const scheduleActive = override === undefined ? settings?.legacySyncScheduled ?? null : override === 'true';
        res.json({ success: true, data: { runs, scheduleActive } });
    } catch (error) { next(error); }
});

async function cutoverView(settings: { legacyCutoverAt: Date | null; legacyCutoverBy: string | null } | null) {
    const userId = settings?.legacyCutoverBy ?? null;
    const user = userId ? await prisma.user.findUnique({
        where: { id: userId }, select: { email: true, person: { select: { legalName: true } } },
    }) : null;
    return { at: settings?.legacyCutoverAt ?? null, by: user?.person?.legalName || user?.email || userId };
}

router.get('/cutover', async (_req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const settings = await prisma.operationSettings.findUnique({ where: { id: 'global' }, select: cutoverFields });
        res.json({ success: true, data: await cutoverView(settings) });
    } catch (error) { next(error); }
});

router.put('/cutover', async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const { at } = z.object({ at: z.string().datetime({ offset: true }) }).parse(req.body);
        const legacyCutoverAt = new Date(at);
        if (legacyCutoverAt > new Date()) throw new AppError('Informe o horário em que o Lonngren parou de emitir, sem data futura.', 422);
        const data = { legacyCutoverAt, legacyCutoverBy: req.user!.id };
        const row = await prisma.operationSettings.upsert({ where: { id: 'global' }, create: data, update: data, select: cutoverFields });
        res.json({ success: true, data: await cutoverView(row) });
    } catch (error) { next(error); }
});

router.delete('/cutover', async (_req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        await prisma.operationSettings.updateMany({ where: { id: 'global' }, data: { legacyCutoverAt: null, legacyCutoverBy: null } });
        res.json({ success: true, data: { at: null, by: null } });
    } catch (error) { next(error); }
});

router.get('/summary', async (_req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        res.json({ success: true, data: await legacyArchiveSummary() });
    } catch (error) {
        next(error);
    }
});

const dossierSchema = z.object({
    kind: z.enum(['pedido', 'viagem', 'cte']),
    key: z.string().regex(/^[0-9A-Za-z._-]{1,60}$/),
});

router.get('/dossier/:kind/:key', async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const { kind, key } = dossierSchema.parse(req.params);
        res.json({ success: true, data: await buildLegacyDossier(kind, key) });
    } catch (error) {
        next(error);
    }
});

const facetsSchema = z.object({ q: z.string().max(120).trim().min(2) });

router.get('/facets', async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const { q } = facetsSchema.parse(req.query);
        res.json({ success: true, data: await legacyFacets(q) });
    } catch (error) {
        next(error);
    }
});

const searchSchema = z.object({
    entity: z.string().max(60).optional(),
    q: z.string().max(120).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(30),
});

router.get('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const q = searchSchema.parse(req.query);
        res.json({ success: true, data: await searchLegacyArchive({ entity: q.entity || undefined, q: q.q, page: q.page, pageSize: q.pageSize }) });
    } catch (error) {
        next(error);
    }
});

const filesSchema = z.object({
    ref: z.string().trim().min(1).max(300).optional(),
    entity: z.string().trim().min(1).max(60).optional(),
    legacyKey: z.string().trim().min(1).max(200).optional(),
}).refine(({ ref, entity, legacyKey }) => Boolean(entity) === Boolean(legacyKey) && Boolean(ref || entity), {
    message: 'Informe ref ou entity e legacyKey.',
});

router.get('/files', async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const where = filesSchema.parse(req.query);
        const files = await prisma.legacyFile.findMany({
            where,
            omit: { storageKey: true },
            orderBy: [{ entity: 'asc' }, { legacyKey: 'asc' }],
        });
        res.json({ success: true, data: files });
    } catch (error) {
        next(error);
    }
});

router.get('/files/:id/download', async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const id = z.string().uuid().parse(req.params.id);
        const file = await prisma.legacyFile.findUnique({ where: { id }, select: { storageKey: true } });
        if (!file) throw new AppError('Arquivo do legado não encontrado.', 404);
        const expiresInSeconds = 300;
        const downloadUrl = await getObjectDownloadUrl(file.storageKey, expiresInSeconds);
        res.json({ success: true, data: { downloadUrl, expiresInSeconds } });
    } catch (error) {
        next(error);
    }
});

const importSchema = z.object({
    entity: z.string().trim().min(1).max(60),
    content: z.string().min(1),
    fileName: z.string().max(300).optional(),
    format: z.enum(['csv', 'json']).optional(),
    collection: z.string().max(200).optional(),
    keyColumn: z.string().max(100).optional(),
});

// POST /api/legacy-archive/import — um arquivo exportado do legado (CSV ou JSON). Carga grande: script.
router.post('/import', async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const body = importSchema.parse(req.body);
        let rows;
        try {
            rows = parseLegacyExport(body.content, { format: body.format, collection: body.collection });
        } catch (err) {
            throw new AppError(err instanceof Error ? err.message : 'Arquivo ilegível.', 400);
        }
        if (rows.length === 0) throw new AppError('O arquivo não tem linhas.', 400);
        try {
            res.json({ success: true, data: await archiveLegacyRows(body.entity, rows, { keyColumn: body.keyColumn || null, sourceFile: body.fileName ?? null }) });
        } catch (err) {
            if (err instanceof Error && /coluna-chave|tipo da listagem|não é única/.test(err.message)) throw new AppError(err.message, 400);
            throw err;
        }
    } catch (error) {
        next(error);
    }
});

export { router as legacyArchiveRouter };
