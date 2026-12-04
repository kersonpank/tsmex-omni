import { PrismaClient } from '@prisma/client';

/** Chave fixa do lock consultivo que serializa os testes que gravam ou varrem o arquivo do legado. */
const LOCK_KEY = 4_183_501;

/**
 * Os arquivos de teste rodam em processos paralelos no mesmo banco. A promoção lê a listagem inteira do
 * arquivo, então um teste que grava `LegacyRecord` não pode rodar junto com ela. O lock é de sessão e fica
 * numa conexão própria (pool de 1), liberado no `after` mesmo se o `before` do teste falhar.
 */
export function legacyArchiveTestLock() {
    let client: PrismaClient | null = null;
    return {
        async acquire() {
            const url = new URL(process.env.DATABASE_URL ?? '');
            url.searchParams.set('connection_limit', '1');
            client = new PrismaClient({ datasources: { db: { url: url.toString() } } });
            await client.$queryRawUnsafe(`SELECT pg_advisory_lock(${LOCK_KEY}::bigint)::text AS "locked"`);
        },
        async release() {
            if (!client) return;
            await client.$queryRawUnsafe(`SELECT pg_advisory_unlock(${LOCK_KEY}::bigint)::text AS "unlocked"`).catch(() => undefined);
            await client.$disconnect();
            client = null;
        },
    };
}
