/** Carga de PDFs e comprovantes no object storage usando a identidade do arquivo no legado. */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import prisma from '../lib/prisma.js';
import { uploadBase64Object } from '../lib/objectStorage.js';
import { legacyIdFromFileName } from '../services/legacyImport/fileName.js';
import { legacyFileExtension, legacyFileMetadata, legacyFileNeedsUpload } from '../services/legacyImport/legacyFiles.js';

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(name);
    if (i < 0) return undefined;
    const value = process.argv[i + 1]?.trim();
    if (!value || value.startsWith('--')) throw new Error(`Informe um valor para ${name}.`);
    return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readFileManifest(dir: string, entity: string) {
    const manifest = new Map<string, { ref: unknown; fields?: Record<string, unknown> }>();
    let lines: string[];
    try {
        lines = (await readFile(path.join(dir, '..', 'manifest.jsonl'), 'utf8')).split('\n');
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return manifest;
        throw error;
    }

    let invalid = 0;
    for (const line of lines) {
        if (!line.trim()) continue;
        let entry: unknown;
        try {
            entry = JSON.parse(line);
        } catch {
            invalid++;
            continue;
        }
        if (!isRecord(entry) || entry.job !== entity || entry.ok !== true || typeof entry.file !== 'string') continue;
        const fileName = path.posix.basename(entry.file.replace(/\\/g, '/'));
        manifest.set(fileName, { ref: entry.ref, fields: isRecord(entry.fields) ? entry.fields : undefined });
    }
    if (invalid) console.warn(`  manifesto: ${invalid} linha(s) ilegível(is) ignorada(s)`);
    return manifest;
}

async function main() {
    const [entity, target] = process.argv.slice(2);
    if (!entity || !/^[a-z0-9_][a-z0-9._-]*$/i.test(entity) || !target || target.startsWith('--')) {
        throw new Error('uso: importLegacyFiles.js <entity> <dir> [--ref-prefix cte] [--ref-field pedido]');
    }
    const refPrefix = arg('--ref-prefix');
    const refField = arg('--ref-field');
    if (refField && !refPrefix) throw new Error('--ref-field exige --ref-prefix.');

    const dir = path.resolve(target);
    const manifest = await readFileManifest(dir, entity);
    const list = arg('--file-list');
    const files = list
        ? (JSON.parse(await readFile(list, 'utf8')) as string[]).map((file) => path.basename(file))
        : (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && legacyFileExtension(e.name)).map((e) => e.name).sort();
    const byId = new Map<string, string>();
    for (const fileName of files) {
        const id = legacyIdFromFileName(fileName);
        if (!id) throw new Error(`ID do arquivo ausente no nome: ${fileName}`);
        const previous = byId.get(id);
        if (previous) throw new Error(`Dois arquivos com o mesmo ID ${id}: ${previous}, ${fileName}`);
        byId.set(id, fileName);
    }
    let uploaded = 0;
    for (const fileName of files) {
        const bytes = await readFile(path.join(dir, fileName));
        const data = legacyFileMetadata(entity, fileName, bytes, { refPrefix, refField, manifest: manifest.get(fileName) });
        const where = { entity_legacyKey: { entity, legacyKey: data.legacyKey } };
        const didUpload = await prisma.$transaction(async (tx) => {
            // A chave no storage é fixa. Serializa duas cargas do mesmo ID até gravar seus metadados.
            const lockKey = `legado/${entity}/${data.legacyKey}`;
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}::text))::text AS "locked"`;
            const existing = await tx.legacyFile.findUnique({ where });
            const needsUpload = legacyFileNeedsUpload(existing, data);
            if (needsUpload) {
                await uploadBase64Object({
                    base64: bytes.toString('base64'),
                    fileName,
                    mimeType: data.mimeType,
                    keyPrefix: `legado/${entity}`,
                    storageKey: data.storageKey,
                });
            }
            const ref = data.ref ?? existing?.ref ?? null;
            if (!existing || needsUpload || existing.ref !== ref || existing.fileName !== fileName) {
                const update = needsUpload ? { ...data, ref } : { ref, fileName };
                await tx.legacyFile.upsert({ where, create: data, update });
            }
            return needsUpload;
        }, { timeout: 120_000 });
        if (didUpload) uploaded++;
    }
    console.log(`total ${entity}: ${files.length} arquivos, ${uploaded} enviados, ${files.length - uploaded} já armazenados`);
}

main()
    .catch((err) => {
        console.error(err instanceof Error ? err.message : err);
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
