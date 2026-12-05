/**
 * Serializador único dos segredos fiscais. Remove senhas fiscais de toda resposta JSON
 * por `fiscalSecretsGuard` (index.ts),
 * inclusive quando uma rota devolve o emitente inteiro via `include: { fiscalEmitter: true }`.
 */
import type { NextFunction, Request, Response } from 'express';

export const FISCAL_SECRET_KEYS: ReadonlySet<string> = new Set([
    'atmPasswordEncrypted',
    'certificatePasswordEncrypted',
    'efretePassword',
    'efretePasswordEncrypted',
    'ailogAccessKey',
    'ailogAccessKeyEncrypted',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/** Cópia profunda sem as chaves secretas. Mantém Date, Buffer e demais instâncias como estão. */
export function stripFiscalSecrets<T>(value: T, seen: WeakMap<object, object> = new WeakMap()): T {
    if (Array.isArray(value)) {
        const existing = seen.get(value);
        if (existing) return existing as T;
        const out: unknown[] = [];
        seen.set(value, out);
        for (const item of value) out.push(stripFiscalSecrets(item, seen));
        return out as T;
    }
    if (!isPlainObject(value)) return value;
    const existing = seen.get(value);
    if (existing) return existing as T;
    const out: Record<string, unknown> = {};
    seen.set(value, out);
    for (const [key, item] of Object.entries(value)) {
        if (FISCAL_SECRET_KEYS.has(key)) continue;
        out[key] = stripFiscalSecrets(item, seen);
    }
    return out as T;
}

export function fiscalSecretsGuard(_req: Request, res: Response, next: NextFunction): void {
    const json = res.json.bind(res);
    res.json = ((body?: unknown) => json(stripFiscalSecrets(body))) as Response['json'];
    next();
}
