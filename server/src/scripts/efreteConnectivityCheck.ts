import prisma from '../lib/prisma.js';
import { runEfreteDiagnostics } from '../services/efrete/efreteDiagnostics.js';

const environment = process.argv[2] === 'producao' ? 'producao' : 'homologacao';
const emitterId = process.argv[3];
void (async () => {
    try {
        const emitter = emitterId ? await prisma.fiscalEmitter.findUnique({
            where: { id: emitterId },
            select: { id: true, efreteEnvironment: true, efreteUser: true, efretePasswordEncrypted: true },
        }) : null;
        if (emitterId && !emitter) {
            console.error('Emitente credenciado não encontrado.');
            process.exitCode = 1;
            return;
        }
        const result = await runEfreteDiagnostics(emitter ?? environment);
        console.log(JSON.stringify(result));
        process.exitCode = result.authentication === 'OK' ? 0 : 1;
    } catch {
        console.error('Falha ao executar o diagnóstico eFrete.');
        process.exitCode = 1;
    } finally {
        if (emitterId) await prisma.$disconnect();
    }
})();
