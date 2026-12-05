import type { Prisma } from '@prisma/client';
import prisma from '../lib/prisma.js';

import { TSM_OWN_NUMBER_FLOOR } from './orderNumberFloor.js';

export async function getNextOrderNumber(tx: Prisma.TransactionClient = prisma): Promise<number> {
    const [config] = await tx.$queryRaw<Array<{ lastNumber: number }>>`
        INSERT INTO "OrderSequenceConfig" (id, "lastNumber", "updatedAt")
        VALUES ('global', ${TSM_OWN_NUMBER_FLOOR + 1}, CURRENT_TIMESTAMP)
        ON CONFLICT (id) DO UPDATE
        SET "lastNumber" = GREATEST("OrderSequenceConfig"."lastNumber", ${TSM_OWN_NUMBER_FLOOR}) + 1, "updatedAt" = CURRENT_TIMESTAMP
        RETURNING "lastNumber"
    `;
    return config.lastNumber;
}
