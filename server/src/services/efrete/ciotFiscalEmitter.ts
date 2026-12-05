import type { Manifest } from '@prisma/client';
import prisma from '../../lib/prisma.js';

type EmitterLookup = Pick<typeof prisma.fiscalEmitter, 'findUnique' | 'findFirst'>;

export async function resolveCiotFiscalEmitter(
    manifest: Pick<Manifest, 'fiscalEmitterId' | 'hubId'>,
    fiscalEmitterId: string | null | undefined,
    emitters: EmitterLookup = prisma.fiscalEmitter,
) {
    const id = fiscalEmitterId ?? manifest.fiscalEmitterId;
    const select = {
        id: true, hubId: true, efreteEnvironment: true, efreteUser: true, efretePasswordEncrypted: true,
        ciotProvider: true, ailogEnvironment: true, ailogAccessKeyEncrypted: true,
        rntrc: true, mdfeCargoTotalsSource: true, person: true,
    } as const;
    if (id) return emitters.findUnique({ where: { id }, select });
    if (!manifest.hubId) return null;
    return emitters.findFirst({
        where: { hubId: manifest.hubId, active: true },
        orderBy: [{ defaultForHub: 'desc' }, { updatedAt: 'desc' }],
        select,
    });
}

/** Jobs antigos não gravavam o emitente. O ID fica apenas nos dados internos do job. */
export function getCiotJobEmitterId(requestData: unknown): string | undefined {
    if (!requestData || typeof requestData !== 'object' || !('fiscalEmitterId' in requestData)) return undefined;
    return typeof requestData.fiscalEmitterId === 'string' ? requestData.fiscalEmitterId : undefined;
}
