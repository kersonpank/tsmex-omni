import assert from 'node:assert/strict';
import { afterEach, beforeEach, it } from 'node:test';
import type { Job } from 'bullmq';
import { sealSecret } from '../../lib/secretBox.js';
import { buildAilogCiotPayload } from '../ailog/ailogCiotMapper.js';
import type { CiotProviderInput } from '../ciotProvider.js';
import { processCiotEmissionJob, type CiotEmissionProcessorDeps } from './ciotEmissionProcessor.js';
import type { CiotEmissionJobData } from './ciotEmissionQueue.js';

const key = 'ailog-test-key-confidential';
const protocol = 'PROTOCOLO-ANTT-1';
const code = '560000617007';
const pdf = Buffer.from('%PDF-1.7\n').toString('base64');
const previousSecret = process.env.FISCAL_SECRET_KEY;
const endereco = { bairro: 'Centro', cep: '01310930', codigoMunicipio: 3550308, rua: 'Av. Paulista', numero: '100' };

beforeEach(() => { process.env.FISCAL_SECRET_KEY = 'ciot-test-key-ciot-test-key-ciot-test-key'; });
afterEach(() => {
    if (previousSecret === undefined) delete process.env.FISCAL_SECRET_KEY;
    else process.env.FISCAL_SECRET_KEY = previousSecret;
});

function input(): CiotProviderInput {
    return {
        tipoViagem: 'Padrao', idOperacaoCliente: 'CIOT-manifesto-1', matrizCnpj: '11222333000181',
        contratante: { cpfOuCnpj: '11222333000181', nomeOuRazaoSocial: 'Emitente', endereco },
        contratado: { cpfOuCnpj: '52998224725', rntrc: '01234567' },
        motorista: { cpfOuCnpj: '52998224725', cnh: '12345678901', celular: { ddd: 11, numero: 999999999 } },
        veiculos: ['ABC1D23', 'DEF4G56'], notasFiscais: [],
        codigoMunicipioOrigem: 3550308, codigoMunicipioDestino: 2111300, cepOrigem: '01310930', cepDestino: '65010000',
        ailog: {
            nomeContratado: 'Transportador', nomeMotorista: 'Motorista',
            veiculos: [
                { plate: 'ABC1D23', role: 'TRACTION', axles: 3, rntrc: '01234567' },
                { plate: 'DEF4G56', role: 'TRAILER', axles: 2 },
            ],
            origem: { city: 'São Paulo', state: 'SP' }, destino: { city: 'São Luís', state: 'MA' },
            inicioPrevisto: new Date('2026-12-05T02:10:00Z'),
        },
        requestData: {
            documentoViagem: 'OS-1', distanciaPercorrida: 2950, dataInicioViagem: '2026-12-05T02:10:00Z',
            dataFimViagem: '2026-12-08T13:00:00Z', codigoNcmNaturezaCarga: '1006', codigoTipoCarga: 5,
            pesoCarga: 1200, altoDesempenho: false, retornoVazio: false, composicaoVeicular: true,
            tipoPagamento: 'TransferenciaBancaria', entregaDocumentacao: 'Cliente',
            valores: { totalOperacao: 8000, totalViagem: 8000, totalAdiantamento: 0, totalQuitacao: 8000, pedagio: 50 },
            impostos: {}, destinatario: { cpfOuCnpj: '11444777000191', nomeOuRazaoSocial: 'Destinatário', endereco },
            pagamentos: [{
                idPagamentoCliente: 'PAG-1', dataLiberacao: '2026-12-08T13:00:00Z', valor: 8000,
                tipoPagamento: 'TransferenciaBancaria', categoria: 'SemCategoria', indicadorPagamento: 'Aprazo',
                cpfCnpjCreditado: '52998224725', numeroParcela: 1, pix: { tipoChave: 'CpfOuCnpj', valorChave: '52998224725' },
            }],
        },
    };
}

function fixture(attempts = 3) {
    const mapperInput = input();
    const emitter = {
        id: 'emitter-1', ciotProvider: 'EFRETE', efreteEnvironment: 'PRODUCAO', efreteUser: null, efretePasswordEncrypted: null,
        ailogEnvironment: 'PRODUCAO', ailogAccessKeyEncrypted: sealSecret(key),
    } as const;
    const record = {
        id: 'job-1', phase: 'QUEUED', idOperacaoCliente: mapperInput.idOperacaoCliente, provider: 'AILOG',
        environment: 'HOMOLOGACAO', manifestId: 'manifesto-1', ailogSubmissionStartedAt: null, providerProtocol: null,
        requestData: { fiscalEmitterId: emitter.id, ailogContratanteDocument: mapperInput.matrizCnpj },
        attemptCount: 0, maxAttempts: attempts, codigoIdentificacaoOperacao: null, lastError: null,
    };
    const docs: object[] = [];
    const deps = {
        prisma: {
            ciotEmissionJob: {
                findUniqueOrThrow: async () => ({ ...record }),
                update: async ({ data }: { data: object }) => Object.assign(record, data),
                updateMany: async ({ data }: { data: object }) => {
                    if (record.ailogSubmissionStartedAt || record.phase !== 'QUEUED') return { count: 0 };
                    Object.assign(record, data);
                    return { count: 1 };
                },
            },
            manifest: { findUniqueOrThrow: async () => ({ fiscalEmitterId: 'emitter-new', hubId: 'hub-1' }) },
            fiscalEmitter: {
                findUnique: async ({ where }: { where: { id: string } }) => {
                    assert.equal(where.id, emitter.id);
                    return emitter;
                },
            },
            manifestFiscalDocument: { findFirst: async () => null, create: async ({ data }: { data: object }) => { docs.push(data); } },
        },
        buildCiotEmissionInputForJob: async () => ({ mapperInput, environment: 'homologacao', emitter }),
        ensureMotoristaRegistrado: () => assert.fail('Cadastro e-Frete em job AILOG'),
        uploadBase64Object: async ({ base64 }: { base64: string }) => {
            assert.equal(base64, pdf);
            return { storageKey: 'ciot/file.pdf' };
        },
    } as unknown as CiotEmissionProcessorDeps;
    const job = { data: { ciotEmissionJobId: record.id }, moveToDelayed: async () => {} } as unknown as Job<CiotEmissionJobData>;
    return { record, docs, run: () => processCiotEmissionJob(job, deps) };
}

it('mapeia carga, rota, eixos, vencimento e PIX com os campos v3', () => {
    const ciot = input();
    const result = buildAilogCiotPayload(ciot, ciot.ailog!);
    assert.equal(result.tipoOperacao, 'CARGA_LOTACAO');
    assert.equal(result.dataInicio, '04/12/2026');
    assert.equal(result.valorFrete, 8000);
    assert.deepEqual(result.carga, { codigoNatureza: '1006', codigoTipoCarga: 'CARGA_GERAL', peso: 1200 });
    assert.deepEqual(result.viagens?.[0]?.destino, { cidade: { cidade: 'São Luís', codigoIbge: '2111300', uf: 'MA' }, cep: '65010000' });
    assert.deepEqual(result.veiculos, [
        { placa: 'ABC1D23', numeroEixos: 3, rntrc: '001234567' },
        { placa: 'DEF4G56', numeroEixos: 2, rntrc: undefined },
    ]);
    assert.equal(result.parcelasPagamento[0].tipoPagamento, 'PIX');
    assert.equal(result.parcelasPagamento[0].formaPagamento, 'PARCELADO');
    assert.equal(result.parcelasPagamento[0].dataVencimentoParcela, '08/12/2026');
    assert.equal('valePedagio' in result, false);
    assert.equal('pedagio' in result, false);
});

it('usa conta de pagamento, contratantes fracionados e saída planejada do TAC', () => {
    const ciot = input();
    ciot.tipoViagem = 'Fracionado';
    ciot.contratantesCargaFracionada = ['11444777000191'];
    ciot.requestData.pagamentos[0].pix = undefined;
    ciot.requestData.pagamentos[0].informacoesBancarias = {
        instituicaoBancaria: '001', agencia: '0100', conta: '123-4', tipoConta: 'ContaPagamento',
    };
    const result = buildAilogCiotPayload(ciot, ciot.ailog!);
    assert.deepEqual(result.carga?.contratantesCargaFracionada, [{ documento: '11444777000191' }]);
    assert.equal(result.parcelasPagamento[0].tipoPagamento, 'CONTA_DE_PAGAMENTO');
    assert.equal('chavePix' in result.parcelasPagamento[0], false);

    ciot.tipoViagem = 'TAC_Agregado';
    ciot.requestData.dataInicioViagem = undefined;
    const tac = buildAilogCiotPayload(ciot, ciot.ailog!);
    assert.equal(tac.dataInicio, '04/12/2026');
    assert.equal(tac.destinatario.documento, ciot.requestData.destinatario.cpfOuCnpj);
    assert.equal(tac.viagens, undefined);
    assert.throws(() => buildAilogCiotPayload(ciot, { ...ciot.ailog!, inicioPrevisto: null }), /data de início/);
});

it('pesquisa, emite uma vez e arquiva recibo no ambiente gravado no job', async (t) => {
    const { record, docs, run } = fixture();
    const paths: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
        const address = new URL(url);
        paths.push(address.pathname);
        assert.equal(address.host, 'way-hml.webrouter.com.br');
        assert.equal(new Headers(request.headers).get('chaveAcesso'), key);
        const body = JSON.parse(String(request.body));
        if (url.endsWith('/pesquisar')) {
            assert.deepEqual(body, { idViagem: record.idOperacaoCliente });
            return new Response(null, { status: 404 });
        }
        if (url.endsWith('/emitir')) {
            assert.ok(record.ailogSubmissionStartedAt);
            assert.equal(body.idViagemCliente, record.idOperacaoCliente);
            return Response.json({ idOperacaoTransporte: code, protocolo: protocol, chaveAcesso: key });
        }
        assert.deepEqual(body, { idOperacaoTransporte: code, protocolo: protocol });
        return Response.json(pdf);
    });
    await run();
    assert.deepEqual(paths, [
        '/AilogBankService/api/ciot/v3/pesquisar', '/AilogBankService/api/ciot/v3/emitir', '/crud/crud/portal/ciot/v3/recibo',
    ]);
    assert.equal(record.phase, 'DONE');
    assert.equal(record.providerProtocol, protocol);
    assert.equal(docs.length, 1);
    assert.ok(!JSON.stringify(docs).includes(key));
    assert.match(JSON.stringify(docs[0]), /AUTHORIZED/);
});

it('adota o CIOT encontrado por idViagem sem novo POST de emissão', async (t) => {
    const { record, run } = fixture();
    const paths: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
        paths.push(url.split('/').pop()!);
        return url.endsWith('/pesquisar')
            ? Response.json({ idViagemCliente: record.idOperacaoCliente, idOperacaoTransporte: code, numeroProtocolo: protocol, status: 'ABERTO' })
            : new Response(pdf);
    });
    await run();
    assert.deepEqual(paths, ['pesquisar', 'recibo']);
    assert.equal(record.codigoIdentificacaoOperacao, code);
});

for (const failure of ['timeout', 'HTTP 503']) {
    it(`${failure} na emissão mantém a trava quando a próxima pesquisa ainda não acha o CIOT`, async (t) => {
        const { record, run } = fixture(2);
        const paths: string[] = [];
        t.mock.method(globalThis, 'fetch', async (url: string) => {
            paths.push(url.split('/').pop()!);
            if (url.endsWith('/pesquisar')) return new Response(null, { status: 404 });
            if (failure === 'timeout') throw new DOMException(key, 'TimeoutError');
            return Response.json({ message: key }, { status: 503 });
        });
        await assert.rejects(run, { name: 'DelayedError' });
        assert.ok(record.ailogSubmissionStartedAt);
        assert.ok(!String(record.lastError).includes(key));
        await run();
        assert.deepEqual(paths, ['pesquisar', 'emitir', 'pesquisar']);
        assert.equal(record.phase, 'PENDING_RECONCILIATION');
    });
}

it('reconcilia autorização após timeout e usa o protocolo original ao retomar o PDF', async (t) => {
    const { record, docs, run } = fixture();
    const paths: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
        const endpoint = url.split('/').pop()!;
        paths.push(endpoint);
        if (endpoint === 'pesquisar') {
            return paths.length === 1 ? new Response(null, { status: 404 })
                : Response.json({ idOperacaoTransporte: code, numeroProtocolo: protocol, status: 'ABERTO' });
        }
        if (endpoint === 'emitir') throw new DOMException('tempo esgotado', 'TimeoutError');
        assert.deepEqual(JSON.parse(String(request.body)), { idOperacaoTransporte: code, protocolo: protocol });
        return paths.length === 4 ? new Response(null, { status: 503 }) : Response.json(pdf);
    });
    await assert.rejects(run, { name: 'DelayedError' });
    await assert.rejects(run, { name: 'DelayedError' });
    assert.equal(record.phase, 'DOWNLOADING_FILES');
    await run();
    assert.deepEqual(paths, ['pesquisar', 'emitir', 'pesquisar', 'recibo', 'recibo']);
    assert.equal(record.phase, 'DONE');
    assert.match(JSON.stringify(docs[0]), new RegExp(protocol));
});

it('grava a rejeição de negócio em português e redige a chave ecoada em resposta e logs', async (t) => {
    const { record, docs, run } = fixture();
    const log = t.mock.method(console, 'warn', () => {});
    const errors = t.mock.method(console, 'error', () => {});
    t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith('/pesquisar')
        ? new Response(null, { status: 404 })
        : Response.json({ mensagens: [`RNTRC inativo para esta operação. Credencial: ${key}`] }));
    await run();
    assert.equal(record.phase, 'FAILED');
    assert.match(String(record.lastError), /AILOG .*RNTRC inativo/);
    assert.ok(!JSON.stringify({ record, docs, log: log.mock.calls, errors: errors.mock.calls }).includes(key));
});
