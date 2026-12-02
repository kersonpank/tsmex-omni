import { createHash } from 'node:crypto';
import path from 'node:path';
import { legacyIdFromFileName } from './fileName.js';

const fileTypes = {
    pdf: { kind: 'pdf', mimeType: 'application/pdf' },
    jpg: { kind: 'image', mimeType: 'image/jpeg' },
    png: { kind: 'image', mimeType: 'image/png' },
} as const;

export function legacyFileExtension(fileName: string): keyof typeof fileTypes | undefined {
    const ext = path.extname(fileName).slice(1).toLowerCase();
    return ext === 'pdf' || ext === 'jpg' || ext === 'png' ? ext : undefined;
}

type ManifestFile = { ref?: unknown; fields?: Record<string, unknown> };

export function legacyFileMetadata(entity: string, fileName: string, bytes: Buffer, options: {
    refPrefix?: string;
    refField?: string;
    manifest?: ManifestFile;
} = {}) {
    const ext = legacyFileExtension(fileName);
    if (!ext) throw new Error(`Tipo de arquivo não suportado: ${fileName}`);
    const legacyKey = legacyIdFromFileName(fileName);
    if (!legacyKey) throw new Error(`ID do arquivo ausente no nome: ${fileName}`);

    const manifestRef = options.manifest?.ref;
    let ref = typeof manifestRef === 'string' && manifestRef.trim() ? manifestRef.trim() : null;
    if (!ref && options.refPrefix) {
        const refId = options.refField ? options.manifest?.fields?.[options.refField] : legacyKey;
        if ((typeof refId !== 'string' && typeof refId !== 'number') || !String(refId).trim()) {
            throw new Error(`Referência "${options.refField}" ausente no manifesto de ${fileName}.`);
        }
        ref = `${options.refPrefix}:${String(refId).trim()}`;
    }

    return {
        entity,
        legacyKey,
        ref,
        ...fileTypes[ext],
        fileName,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        storageKey: `legado/${entity}/${legacyKey}.${ext}`,
    };
}

type StoredContent = { sha256: string };

export function legacyFileNeedsUpload(existing: StoredContent | null, file: StoredContent): boolean {
    return existing?.sha256 !== file.sha256;
}
