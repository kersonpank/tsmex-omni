import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EfreteApiError } from '../efrete/efreteHttp.js';
import { AppError } from '../../middleware/errorHandler.js';
import { pdfRetryDelayMs, processCiotEmissionJob } from './ciotEmissionProcessor.js';

const emitter = { id: 'emitter-1', efreteEnvironment: 'PRODUCAO', efreteUser: 'emitter-user', efretePasswordEncrypted: 'sealed-fixture' } as const;

function setup(phase: string, existing: boolean) {
    const calls: Array<[string, unknown[]]> = [];
    const ciotJob = { id: 'job-1', manifestId: 'manifest-1', idOperacaoCliente: 'op-1', phase, attemptCount: 0, maxAttempts: 3, codigoIdentificacaoOperacao: phase === 'DOWNLOADING_FILES' ? 'CIOT-1' : undefined, environment: 'PRODUCAO', requestData: { fiscalEmitterId: emitter.id } };
    const deps: any = {
        prisma: {
            ciotEmissionJob: { findUniqueOrThrow: async () => ciotJob, update: async (...args: unknown[]) => calls.push(['update', [...args]]) },
            fiscalEmitter: { findUnique: async () => emitter, findFirst: async () => null },
            manifest: { findUniqueOrThrow: async () => ({ link: { id: 'link', vehiclePlate: 'ABC1D23', rntrc: '123456789', trailerPlate: 'REB1A11', tractionUnit: { id: 'u1', plate: 'ABC1D23', role: 'TRACTION', chassi: '9BWZZZ377VT004251', renavam: '12345678901', axles: 3, rntrc: '987654321', ownerDocument: '11222333000181', ownerName: 'Dono' } }, driver: { id: 'driver' } }) },
            manifestFiscalDocument: { create: async (...args: unknown[]) => calls.push(['document', [...args]]), findFirst: async () => null, update: async (...args: unknown[]) => calls.push(['document-update', [...args]]) },
        },
        buildCiotEmissionInputForJob: async () => ({ mapperInput: { tipoViagem: 'Padrao', idOperacaoCliente: 'op-1', matrizCnpj: '12345678901234', contratante: { nomeOuRazaoSocial: 'C', cpfOuCnpj: '12345678901234', endereco: { bairro: 'B', cep: '12345678', codigoMunicipio: 1, rua: 'R', numero: '1' } }, contratado: { cpfOuCnpj: '1', rntrc: '1' }, motorista: { cpfOuCnpj: '1', cnh: '1', celular: { ddd: 11, numero: 999999999 } }, codigoMunicipioOrigem: 1, codigoMunicipioDestino: 2, veiculos: ['ABC1D23'], notasFiscais: [{ numero: '1', serie: '1', valorTotal: 1, pesoKg: 1 }], requestData: { documentoViagem: 'D', distanciaPercorrida: 1, dataFimViagem: '2026-01-01', altoDesempenho: false, composicaoVeicular: false, tipoPagamento: 'TransferenciaBancaria', entregaDocumentacao: 'Cliente', valores: { totalOperacao: 1, totalViagem: 1, totalAdiantamento: 0, totalQuitacao: 1 }, impostos: {}, pagamentos: [], destinatario: { nomeOuRazaoSocial: 'D', cpfOuCnpj: '1', endereco: { bairro: 'B', cep: '12345678', codigoMunicipio: 2, rua: 'R', numero: '1' } } } }, environment: 'producao', emitter }),
        ensureMotoristaRegistrado: async (...args: unknown[]) => calls.push(['motorista', [...args]]),
        ensureProprietarioRegistrado: async (...args: unknown[]) => calls.push(['proprietario', [...args]]),
        ensureVeiculoRegistrado: async (...args: unknown[]) => calls.push(['veiculo', [...args]]),
        consultarStatusCiot: async (...args: unknown[]) => { calls.push(['consulta', [...args]]); return { exists: existing, codigoIdentificacaoOperacao: existing ? 'CIOT-1' : undefined, protocoloServico: 'P-1' }; },
        submitCiotToEfrete: async (...args: unknown[]) => { calls.push(['submit', [...args]]); return { codigoIdentificacaoOperacao: 'CIOT-1', protocoloServico: 'P-1', raw: {} }; },
        obterCiotPdf: async (...args: unknown[]) => { calls.push(['pdf', [...args]]); return Buffer.from('%PDF-test').toString('base64'); },
        uploadBase64Object: async (...args: unknown[]) => { calls.push(['upload', [...args]]); return { storageKey: 'key' }; },
    };
    return { calls, deps, job: { data: { ciotEmissionJobId: 'job-1' } } as any };
}

describe('CIOT processor environment and idempotency', () => {
    it('uses the same emitter for registration, consultation, submission, and PDF', async () => {
        const { calls, deps, job } = setup('QUEUED', false);
        await processCiotEmissionJob(job, deps);
        for (const name of ['motorista', 'proprietario', 'veiculo', 'consulta', 'submit', 'pdf']) {
            const call = calls.find(([kind]) => kind === name);
            assert.deepEqual(call?.[1].at(-1), emitter, name);
        }
        const document = calls.find(([kind]) => kind === 'document')?.[1][0] as { data: { fiscalEmitterId: string; environment: string } };
        assert.equal(document.data.fiscalEmitterId, emitter.id);
        assert.equal(document.data.environment, 'PRODUCAO');
    });

    it('registers one vehicle per plate (cavalo and reboque) and the owner with the cavalo RNTRC', async () => {
        const { calls, deps, job } = setup('QUEUED', false);
        await processCiotEmissionJob(job, deps);
        const plates = calls.filter(([kind]) => kind === 'veiculo').map(([, args]) => (args[0] as { plate: string }).plate);
        assert.deepEqual(plates, ['ABC1D23', 'REB1A11']);
        const owner = calls.find(([kind]) => kind === 'proprietario')?.[1][0] as { rntrc: string; document: string };
        assert.equal(owner.rntrc, '987654321');
        assert.equal(owner.document, '11222333000181');
    });

    it('com retrato por responsável RNTRC, grava cada responsável com os dados congelados na oferta', async () => {
        const { calls, deps, job } = setup('QUEUED', false);
        const party = (personId: string, document: string, name: string, rntrc: string) => ({ personId, document, name, state: 'SP', rntrc });
        const snapshot = {
            traction: { source: 'UNIT', role: 'TRACTION', plate: 'ABC1D23', chassi: '9BWZZZ377VT004251', renavam: '12345678901', axles: 3, rntrc: '11111111',
                owner: party('p-dono', '11222333000181', 'Dono CRLV', ''), rntrcHolder: party('p-etc', '52998224725', 'ETC Agregadora', '11111111') },
            trailers: [{ source: 'UNIT', role: 'TRAILER', plate: 'REB1A11', chassi: '9BWZZZ377VT004999', renavam: '12345678902', axles: 3, rntrc: '22222222',
                owner: party('p-dono', '11222333000181', 'Dono CRLV', ''), rntrcHolder: party('p-tac', '39053344705', 'TAC Agregado', '22222222') }],
        };
        deps.prisma.manifest.findUniqueOrThrow = async () => ({ link: { id: 'link', rntrc: '999999999' }, driver: { id: 'driver' }, compositionSnapshot: snapshot, vehicleAssignments: [] });
        // O cadastro atual mudou depois da oferta: não pode vazar para a emissão.
        deps.prisma.person = { findUnique: async ({ where }: any) => ({ id: where.id, rntrc: '99999999', city: 'São Paulo' }) };
        await processCiotEmissionJob(job, deps);
        const registered = calls.filter(([kind]) => kind === 'proprietario').map(([, args]) => args[0] as { document: string; rntrc: string; person: { id: string } });
        assert.deepEqual(registered.map((r) => [r.document, r.rntrc, r.person.id]), [['52998224725', '11111111', 'p-etc'], ['39053344705', '22222222', 'p-tac']]);
        const vehicles = calls.filter(([kind]) => kind === 'veiculo').map(([, args]) => args[0] as { plate: string; rntrc: string });
        assert.deepEqual(vehicles.map((v) => [v.plate, v.rntrc]), [['ABC1D23', '11111111'], ['REB1A11', '22222222']]);
    });

    it('consults existing CIOT with environment and does not submit', async () => {
        const { calls, deps, job } = setup('CADASTROS_ENSURING', true);
        await processCiotEmissionJob(job, deps);
        assert.deepEqual(calls.find(([kind]) => kind === 'consulta')?.[1], ['op-1', '12345678901234', emitter]);
        assert.equal(calls.some(([kind]) => kind === 'submit'), false);
    });

    it('preserves DONE idempotency without external calls', async () => {
        const { calls, deps, job } = setup('DONE', false);
        await processCiotEmissionJob(job, deps);
        assert.deepEqual(calls, []);
    });

    it('grava emitente e ambiente de job legado antes de qualquer chamada ao e-Frete', async () => {
        const { calls, deps, job } = setup('QUEUED', false);
        const record = await deps.prisma.ciotEmissionJob.findUniqueOrThrow();
        record.environment = null;
        record.requestData = { documentoViagem: 'D' };
        await processCiotEmissionJob(job, deps);
        assert.deepEqual(calls[0], ['update', [{
            where: { id: record.id },
            data: { requestData: { documentoViagem: 'D', fiscalEmitterId: emitter.id }, environment: 'PRODUCAO' },
        }]]);
        assert.equal(calls[1][0], 'motorista');
    });
});

for (const stage of ['consultarStatusCiot', 'submitCiotToEfrete']) {
    it(`registra aviso e preserva rejeições legíveis quando ${stage} falha`, async () => {
        const { calls, deps, job } = setup('CADASTROS_ENSURING', false);
        const warnings: unknown[] = [];
        const original = console.warn;
        console.warn = (value) => { warnings.push(value); };
        deps[stage] = async () => { throw new EfreteApiError('wrapper', { excecaoCodigo: 'ANTT', excecaoMensagem: 'ANTT: ["Rejeição: distância", "Rejeição: frete"]' }); };
        try { await processCiotEmissionJob(job, deps); } finally { console.warn = original; }
        assert.deepEqual(warnings, [{ source: 'ciotEmission', manifestId: 'manifest-1', idOperacaoCliente: 'op-1', excecaoCodigo: 'ANTT', message: 'Rejeição: distância | Rejeição: frete' }]);
        assert.ok(calls.some(([kind, args]) => kind === 'update' && (args[0] as any).data.lastError === 'Rejeição: distância | Rejeição: frete'));
        assert.equal(calls.some(([kind, args]) => kind === 'document' && (args[0] as any).data.status === 'AUTHORIZED'), false);
    });
}

describe('CIOT processor: erro local e arquivamento do PDF', () => {
    function delayedJob() {
        const moved: number[] = [];
        const job: any = { data: { ciotEmissionJobId: 'job-1' }, token: 'tok', moveToDelayed: async (at: number) => { moved.push(at); } };
        return { job, moved };
    }

    it('retoma o PDF no emitente do job e no ambiente original da operação', async () => {
        const { calls, deps, job } = setup('DOWNLOADING_FILES', true);
        const lookedUp: string[] = [];
        deps.prisma.manifest.findUniqueOrThrow = async () => ({ fiscalEmitterId: 'novo-emitente', hubId: 'hub-1' });
        deps.prisma.fiscalEmitter.findUnique = async ({ where }: { where: { id: string } }) => {
            lookedUp.push(where.id);
            return { ...emitter, efreteEnvironment: 'HOMOLOGACAO' };
        };
        await processCiotEmissionJob(job, deps);
        assert.deepEqual(lookedUp, [emitter.id]);
        assert.deepEqual(calls.find(([kind]) => kind === 'pdf')?.[1], ['CIOT-1', emitter]);
        assert.ok(calls.every(([kind]) => kind !== 'consulta' && kind !== 'submit'));
    });

    it('AppError 400 na montagem do pedido vira FAILED com a mensagem real, sem prefixo de comunicação', async () => {
        const { calls, deps, job } = setup('QUEUED', false);
        deps.buildCiotEmissionInputForJob = async () => { throw new AppError('Motorista sem celular válido (DDD + número) cadastrado.', 400); };
        await processCiotEmissionJob(job, deps);
        const updates = calls.filter(([kind]) => kind === 'update').map(([, args]) => (args[0] as any).data);
        assert.deepEqual(updates, [{ phase: 'FAILED', lastError: 'Motorista sem celular válido (DDD + número) cadastrado.' }]);
        assert.equal(calls.some(([kind]) => ['motorista', 'consulta', 'submit'].includes(kind)), false);
    });

    it('erro de formato (Error comum) na montagem também é FAILED, não reconciliação', async () => {
        const { calls, deps, job } = setup('QUEUED', false);
        deps.buildCiotEmissionInputForJob = async () => { throw new Error('Contratante do CIOT: informe um CEP válido com 8 dígitos para a eFrete.'); };
        await processCiotEmissionJob(job, deps);
        const data = calls.filter(([kind]) => kind === 'update').map(([, args]) => (args[0] as any).data)[0];
        assert.equal(data.phase, 'FAILED');
        assert.doesNotMatch(data.lastError, /comunicação/);
    });

    it('falha no PDF com CIOT já emitido reagenda com espera crescente e conta a tentativa', async () => {
        const { calls, deps, job } = setup('DOWNLOADING_FILES', true);
        deps.obterCiotPdf = async () => { throw new Error('timeout'); };
        const { job: bull, moved } = delayedJob();
        await assert.rejects(processCiotEmissionJob(bull, deps), (e: any) => e.name === 'DelayedError');
        assert.equal(moved.length, 1);
        const data = calls.filter(([kind]) => kind === 'update').map(([, args]) => (args[0] as any).data).at(-1);
        assert.deepEqual(data, { phase: 'DOWNLOADING_FILES', attemptCount: 1, lastError: 'timeout' });
        assert.equal(job.data.ciotEmissionJobId, 'job-1');
    });

    it('ao esgotar maxAttempts mantém a fase, zera o contador e explica o motivo', async () => {
        const { calls, deps } = setup('DOWNLOADING_FILES', true);
        const record = await deps.prisma.ciotEmissionJob.findUniqueOrThrow();
        record.attemptCount = 2; // maxAttempts = 3
        deps.obterCiotPdf = async () => { throw new Error('S3 indisponível'); };
        const { job: bull, moved } = delayedJob();
        await processCiotEmissionJob(bull, deps);
        assert.equal(moved.length, 0);
        const data = calls.filter(([kind]) => kind === 'update').map(([, args]) => (args[0] as any).data).at(-1);
        assert.equal(data.phase, 'DOWNLOADING_FILES');
        assert.equal(data.attemptCount, 0);
        assert.match(data.lastError, /CIOT-1 emitido, mas o PDF não foi arquivado após 3 tentativas: S3 indisponível/);
    });

    it('a espera cresce e tem teto', () => {
        assert.deepEqual([0, 1, 2, 3].map(pdfRetryDelayMs), [5000, 10000, 20000, 40000]);
        assert.equal(pdfRetryDelayMs(20), 300000);
    });
});
