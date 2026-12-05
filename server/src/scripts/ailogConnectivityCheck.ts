import { lookupAilogCarrierInHomologation } from '../services/ailog/ailogCiotProvider.js';

async function main() {
    const accessKey = process.env.AILOG_ACCESS_KEY?.trim();
    const documento = process.argv[2]?.replace(/\D/g, '');
    const rntrc = process.argv[3]?.replace(/\D/g, '');
    if (!accessKey || !documento || !/^\d{11}(?:\d{3})?$/.test(documento)) {
        console.error('Defina AILOG_ACCESS_KEY e informe o CPF ou CNPJ do transportador como primeiro argumento.');
        process.exitCode = 1;
        return;
    }

    try {
        const result = await lookupAilogCarrierInHomologation(accessKey, { documento, rntrc });
        console.log(`Consulta AILOG em homologação concluída. RNTRC ${result.rntrcAtivo ? 'ativo' : 'inativo'}.`);
    } catch {
        console.error('Falha ao consultar o transportador na AILOG em homologação.');
        process.exitCode = 1;
    }
}

void main();
