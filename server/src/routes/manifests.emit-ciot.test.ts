import assert from 'node:assert/strict';
import { after, before, beforeEach, it } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import axios from 'axios';
import prisma from '../lib/prisma.js';
import { sealSecret } from '../lib/secretBox.js';
import { AppError, errorHandler } from '../middleware/errorHandler.js';

const manifestId = '11111111-1111-4111-8111-111111111111';
const secret = 'isolated-manifest-emit-ciot-test';
const emitterDocument = '11111111000191';
const restores: Array<() => void> = [];
const environmentKeys = ['JWT_SECRET', 'EFRETE_ENV', 'EFRETE_HOMOLOGACAO_USUARIO', 'EFRETE_HOMOLOGACAO_SENHA', 'EFRETE_HOMOLOGACAO_INTEGRADOR', 'EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ'] as const;
const originalEnvironment = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
let server: ReturnType<express.Express['listen']>;
let baseUrl: string;
let manifest: any;
let createdJobs: any[];
let updatedJobs: any[];
let manifestWrites: number;
let holderPerson: any;
let integradorPerson: any;

function stub(model: any, method: string, implementation: (...args: any[]) => any) {
    const original = model[method];
    model[method] = implementation;
    restores.push(() => { model[method] = original; });
}

function person() {
    return { neighborhood: 'Centro', cep: '01310930', address: 'Avenida Paulista', number: '100', city: 'São Paulo', state: 'SP', cityIbgeCode: '3550308' };
}

function unit(role = 'TRACTION', plate = 'ABC1D23') {
    return { id: `unit-${plate}`, role, plate, chassi: '12345678901234567', renavam: '12345678901', axles: 3, rntrc: '12345678', wheelType: 'Truck', bodyType: 'Aberta', licensedState: 'SP', tareKg: 8000, capacityKg: 12000 };
}

function requestBody(): any {
    return {
        requestData: {
            documentoViagem: 'TESTE-CIOT', distanciaPercorrida: 100,
            dataInicioViagem: new Date(Date.now() + 3600000).toISOString(),
            dataFimViagem: new Date(Date.now() + 7200000).toISOString(),
            codigoNcmNaturezaCarga: '1006', pesoCarga: 1000, codigoTipoCarga: 1,
            tipoEmbalagem: 'Caixa', altoDesempenho: false, retornoVazio: false,
            composicaoVeicular: false, tipoPagamento: 'TransferenciaBancaria', entregaDocumentacao: 'Cliente',
            valores: { totalOperacao: 100, totalViagem: 100, totalAdiantamento: 0, totalQuitacao: 100 },
            impostos: {},
            pagamentos: [{
                idPagamentoCliente: 'PAGAMENTO-1', dataLiberacao: new Date(Date.now() + 7200000).toISOString(),
                valor: 100, tipoPagamento: 'TransferenciaBancaria', categoria: 'Quitacao',
                cpfCnpjCreditado: '12345678901', indicadorPagamento: 'Avista',
                pix: { tipoChave: 'CpfOuCnpj', valorChave: '12345678901' },
            }],
            destinatario: { nomeOuRazaoSocial: 'Destinatário de teste', cpfOuCnpj: '22222222000191', endereco: { bairro: 'Centro', cep: '01310930', codigoMunicipio: 3550308, rua: 'Avenida Paulista', numero: '100' } },
        },
    };
}

before(async () => {
    stub(prisma.manifest, 'findMany', async () => []);
    Object.assign(process.env, { JWT_SECRET: secret, EFRETE_ENV: 'homologacao', EFRETE_HOMOLOGACAO_USUARIO: 'test', EFRETE_HOMOLOGACAO_SENHA: 'test', EFRETE_HOMOLOGACAO_INTEGRADOR: 'test', EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ: emitterDocument });
    stub(prisma.user, 'findUnique', async () => ({ id: 'admin-id', active: true, roles: ['ADMIN'], hubId: null }));
    stub(prisma.manifest, 'findFirst', async () => ({ id: manifestId }));
    stub(prisma.manifest, 'findUnique', async () => manifest);
    stub(prisma.manifest, 'update', async () => { manifestWrites += 1; return manifest; });
    stub(prisma.manifestFiscalDocument, 'findFirst', async () => null);
    stub(prisma.manifestFiscalDocument, 'findMany', async () => []);
    stub(prisma.manifestStop, 'findMany', async () => []);
    stub(prisma.orderLeg, 'findMany', async () => []);
    stub(prisma.order, 'findMany', async () => []);
    stub(prisma.person, 'findUnique', async () => holderPerson);
    stub(prisma.person, 'findFirst', async () => integradorPerson);
    stub(prisma.city, 'findUnique', async () => ({ ibgeCode: '3550308', name: 'São Paulo', state: { code: 'SP' } }));
    stub(prisma.cEP, 'findUnique', async () => ({ city: { ibgeCode: '3550308' } }));
    stub(prisma.ciotEmissionJob, 'findFirst', async () => null);
    stub(prisma.ciotEmissionJob, 'count', async () => 0);
    stub(prisma.ciotEmissionJob, 'update', async (input: any) => { updatedJobs.push(input); throw new Error('Unexpected CIOT job update'); });
    stub(prisma.ciotEmissionJob, 'create', async ({ data }: any) => {
        createdJobs.push(data);
        // Inspect the exact persisted payload at the job boundary, before any Redis connection.
        throw new AppError('Fronteira da fila interceptada pelo teste.', 418);
    });
    const { manifestsRouter } = await import('./manifests.js');
    const app = express();
    app.use(express.json());
    app.use('/api/manifests', manifestsRouter);
    app.use(errorHandler);
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing port');
    baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
    process.env.EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ = emitterDocument;
    manifest = {
        id: manifestId, status: 'ACCEPTED', hubId: 'hub-id', linkId: 'link-id', driverId: 'driver-id', fiscalEmitterId: 'emitter-id',
        origin: 'São Paulo/SP', destination: 'São Paulo/SP', originCityIbgeCode: '3550308', destinationCityIbgeCode: '3550308',
        vehicleType: { id: 'vehicle-type-id', active: true }, tripStops: [], legs: [{ order: { demand: { nfNumber: '123', nfValue: 100, weight: 1000 } } }], _count: { legs: 1 },
        plannedDepartureAt: new Date(Date.now() + 3600000), plannedArrivalAt: new Date(Date.now() + 7200000),
        fiscalEmitter: { id: 'emitter-id', hubId: 'hub-id', efreteEnvironment: 'HOMOLOGACAO', efreteUser: null, efretePasswordEncrypted: null, rntrc: '12345678', person: { ...person(), document: emitterDocument, legalName: 'Emitente de teste', stateRegistration: '110042490114' } },
        link: { id: 'link-id', userId: 'link-user-id', personId: 'link-person-id', document: '48384601000171', approvalStatus: 'APPROVED', rntrc: '12345678', carrierType: 'ETC', person: person() },
        driver: { id: 'driver-id', name: 'Motorista de teste', phone: '11999998888', linkId: 'link-id', active: true, cnhNumber: '12345678901', birthDate: new Date('1980-01-01'), person: person(), carriers: [] },
        driverAssignments: [], vehicleAssignments: [{ slot: 0, vehicleUnit: unit() }],
        freightAgreement: { id: 'agreement-id', freteBruto: 100 },
    };
    createdJobs = [];
    updatedJobs = [];
    manifestWrites = 0;
    holderPerson = null;
    integradorPerson = null;
});

after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const restore of restores.reverse()) restore();
    for (const key of environmentKeys) {
        const previous = originalEnvironment[key];
        if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    }
});

async function request(body: unknown) {
    return fetch(`${baseUrl}/api/manifests/${manifestId}/emit-ciot`, {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt.sign({ userId: 'admin-id' }, secret)}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
}

it('enfileira AILOG com ambiente e emitente fixos, sem usar configuração e-Frete', async () => {
    const previousKey = process.env.FISCAL_SECRET_KEY;
    try {
        process.env.FISCAL_SECRET_KEY = 'ailog-route-fiscal-secret-ailog-route';
        const key = 'credencial-ailog-de-teste';
        const encrypted = sealSecret(key);
        Object.assign(manifest.fiscalEmitter, { ciotProvider: 'AILOG', ailogEnvironment: 'PRODUCAO', ailogAccessKeyEncrypted: encrypted });
        process.env.EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ = '123';
        const response = await request(requestBody());
        assert.equal(response.status, 418, await response.text());
        assert.equal(createdJobs[0].provider, 'AILOG');
        assert.equal(createdJobs[0].environment, 'PRODUCAO');
        assert.equal(createdJobs[0].requestData.ailogContratanteDocument, emitterDocument);
        assert.ok(!JSON.stringify(createdJobs[0]).includes(key));
        assert.ok(!JSON.stringify(createdJobs[0]).includes(encrypted));
    } finally {
        if (previousKey === undefined) delete process.env.FISCAL_SECRET_KEY;
        else process.env.FISCAL_SECRET_KEY = previousKey;
    }
});

it('cancela na AILOG pelo número e ambiente do job após troca da configuração do emitente', async () => {
    const local: Array<() => void> = [];
    const mockMethod = (model: any, method: string, implementation: (...args: any[]) => any) => {
        const original = model[method];
        let calls = 0;
        model[method] = (...args: any[]) => { calls += 1; return implementation(...args); };
        local.push(() => { model[method] = original; });
        return { mock: { callCount: () => calls } };
    };
    const previousKey = process.env.FISCAL_SECRET_KEY;
    process.env.FISCAL_SECRET_KEY = 'ailog-route-fiscal-secret-ailog-route';
    try {
        const code = '560000617007';
        const doc = { id: 'doc-1', number: code, environment: null, fiscalEmitterId: 'emitter-id', manifest };
        mockMethod(prisma.manifestFiscalDocument, 'findFirst', async () => doc);
        const update = mockMethod(prisma.manifestFiscalDocument, 'update', async () => doc);
        mockMethod(prisma.ciotEmissionJob, 'findFirst', async ({ where }: any) => {
            assert.equal(where.codigoIdentificacaoOperacao, code);
            return { provider: 'AILOG', environment: 'HOMOLOGACAO', tipoViagem: 'FRACIONADO' };
        });
        mockMethod(prisma.fiscalEmitter, 'findUnique', async () => ({
            ...manifest.fiscalEmitter, ciotProvider: 'EFRETE', ailogEnvironment: 'PRODUCAO', ailogAccessKeyEncrypted: sealSecret('ailog-cancel-test'),
        }));
        const localFetch = globalThis.fetch;
        const calls: unknown[] = [];
        mockMethod(globalThis, 'fetch', async (url: string, init: RequestInit) => {
            if (url.startsWith(baseUrl)) return localFetch(url, init);
            assert.equal(url, 'https://way-hml.webrouter.com.br/AilogBankService/api/ciot/v3/cancelar');
            calls.push(JSON.parse(String(init.body)));
            return Response.json({ idOperacaoTransporte: code, protocolo: 'CANCELADO-1' });
        });
        const response = await fetch(`${baseUrl}/api/manifests/${manifestId}/cancel-ciot-trip`, {
            method: 'POST',
            headers: { authorization: `Bearer ${jwt.sign({ userId: 'admin-id' }, secret)}`, 'content-type': 'application/json' },
            body: JSON.stringify({ justificativa: 'Ajuste operacional' }),
        });
        assert.equal(response.status, 200, await response.text());
        assert.deepEqual(calls, [{ idOperacaoTransporte: code, motivo: 'Ajuste operacional' }]);
        assert.equal(update.mock.callCount(), 1);
    } finally {
        for (const restore of local.reverse()) restore();
        if (previousKey === undefined) delete process.env.FISCAL_SECRET_KEY;
        else process.env.FISCAL_SECRET_KEY = previousKey;
    }
});

it('GET antt-floor simula o piso com os eixos da composição sem gravar valores', async () => {
    manifest.vehicleAssignments = [{ slot: 0, vehicleUnit: { ...unit(), axles: 3 } }, { slot: 1, vehicleUnit: { ...unit('TRAILER', 'AFY2E46'), axles: 4 } }];
    const response = await fetch(`${baseUrl}/api/manifests/${manifestId}/antt-floor?tipoCarga=5&distanceKm=2950&altoDesempenho=false`, {
        headers: { authorization: `Bearer ${jwt.sign({ userId: 'admin-id' }, secret)}` },
    });
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.data.value, 25236.13);
    assert.equal(body.data.eixos, 7);
    assert.equal(body.data.table, 'A');
    assert.equal(manifestWrites, 0);
});

it('GET antt-floor valida parâmetros e mantém o motivo de eixos ausentes', async () => {
    const headers = { authorization: `Bearer ${jwt.sign({ userId: 'admin-id' }, secret)}` };
    for (const query of ['distanceKm=-1', 'tipoCarga=13', 'altoDesempenho=invalid']) {
        assert.equal((await fetch(`${baseUrl}/api/manifests/${manifestId}/antt-floor?${query}`, { headers })).status, 400);
    }
    manifest.vehicleAssignments = [];
    const response = await fetch(`${baseUrl}/api/manifests/${manifestId}/antt-floor?distanceKm=2950`, { headers });
    const body = await response.json() as any;
    assert.equal(body.data.value, null);
    assert.equal(body.data.reason, 'Informe os eixos de cada placa');
});

it('GET antt-floor exige autenticação e o hub de origem para HUB', async () => {
    const url = `${baseUrl}/api/manifests/${manifestId}/antt-floor?distanceKm=2950`;
    assert.equal((await fetch(url)).status, 401);
    const original = prisma.user.findUnique;
    try {
        prisma.user.findUnique = (async () => ({ id: 'hub-user', active: true, roles: ['HUB'], hubId: 'outro-hub' })) as any;
        assert.equal((await fetch(url, { headers: { authorization: `Bearer ${jwt.sign({ userId: 'hub-user' }, secret)}` } })).status, 403);
    } finally {
        prisma.user.findUnique = original;
    }
});

async function rejectsBeforeJob(body: unknown, message?: RegExp) {
    const response = await request(body);
    const payload = await response.json() as any;
    assert.equal(response.status, 400, JSON.stringify(payload));
    if (message) assert.match(payload.error, message);
    assert.equal(createdJobs.length, 0);
    assert.equal(updatedJobs.length, 0);
    assert.equal(manifestWrites, 0);
}

it('rejeita o tipo PIX inexistente antes de criar um job', async () => {
    const body = requestBody();
    body.requestData.pagamentos[0].pix.tipoChave = 'IdentificadorPix';
    await rejectsBeforeJob(body);
});

it('rejeita TAC agregado para ETC/CNPJ antes de criar job', async () => {
    await rejectsBeforeJob({ ...requestBody(), tipoViagemOverride: 'TAC_AGREGADO' }, /TAC agregado só vale.*CPF.*Padrão/);
});

it('rejeita CEP incompleto sem preencher zeros nem criar um job', async () => {
    const body = requestBody();
    body.requestData.destinatario.endereco.cep = '123';
    await rejectsBeforeJob(body, /CEP.*8 dígitos/);
});

it('rejeita pagamento a prazo sem número da parcela', async () => {
    const body = requestBody();
    body.requestData.pagamentos[0].indicadorPagamento = 'Aprazo';
    await rejectsBeforeJob(body, /número da parcela/);
});

it('rejeita agência e conta fora do formato bancário aceito', async () => {
    for (const field of ['agencia', 'conta']) {
        const body = requestBody();
        const payment = body.requestData.pagamentos[0];
        delete payment.pix;
        payment.informacoesBancarias = { instituicaoBancaria: '001', agencia: '1234-5', conta: '12345-6', tipoConta: 'ContaCorrente' };
        payment.informacoesBancarias[field] = field === 'agencia' ? 'ABC' : '123456';
        await rejectsBeforeJob(body, /Número-Dígito/);
    }
});

for (const [field, message] of [
    ['dataInicioViagem', /data de início/], ['codigoNcmNaturezaCarga', /NCM/],
    ['pesoCarga', /peso total/], ['codigoTipoCarga', /tipo de carga/],
    ['tipoEmbalagem', /tipo de embalagem/], ['retornoVazio', /retorno vazio/],
] as const) {
    it(`rejeita Padrão sem ${field} antes de criar um job`, async () => {
        const body = requestBody();
        delete body.requestData[field];
        await rejectsBeforeJob(body, message);
    });
}

it('rejeita distância zero, início passado e término além de 90 dias', async () => {
    const body = requestBody();
    body.requestData.distanciaPercorrida = 0;
    await rejectsBeforeJob(body, /distância percorrida maior que zero/);
    body.requestData.distanciaPercorrida = 100;
    body.requestData.dataInicioViagem = new Date(Date.now() - 3600000).toISOString();
    await rejectsBeforeJob(body, /igual ou posterior/);
    body.requestData.dataInicioViagem = new Date(Date.now() + 3600000).toISOString();
    body.requestData.dataFimViagem = new Date(Date.now() + 92 * 86400000).toISOString();
    await rejectsBeforeJob(body, /90 dias/);
});

it('rejeita parcelas divergentes e adiantamento mais quitação divergentes', async () => {
    const body = requestBody();
    body.requestData.pagamentos[0].valor = 99;
    await rejectsBeforeJob(body, /soma das parcelas/);
    body.requestData.pagamentos[0].valor = 100;
    body.requestData.valores.totalQuitacao = 99;
    await rejectsBeforeJob(body, /soma do adiantamento e da quitação/);
});

it('rejeita categoria no Fracionado e contratante adicional igual ao principal', async () => {
    const body = requestBody();
    body.tipoViagemOverride = 'FRACIONADO';
    body.contratantesCargaFracionada = ['22222222000191'];
    await rejectsBeforeJob(body, /SemCategoria/);
    body.requestData.pagamentos[0].categoria = 'SemCategoria';
    body.contratantesCargaFracionada = [emitterDocument];
    await rejectsBeforeJob(body, /contratante adicional diferente/);
});

it('rejeita motorista sem endereço ou com CEP incompleto antes da fila', async () => {
    manifest.driver.person = null;
    await rejectsBeforeJob(requestBody(), /Motorista: complete o endereço/);
    manifest.driver.person = { ...person(), cep: '123' };
    await rejectsBeforeJob(requestBody(), /Motorista:.*CEP.*8 dígitos/);
});

it('rejeita motorista sem celular válido antes de criar um job', async () => {
    for (const phone of [null, '', '12345']) {
        manifest.driver.phone = phone;
        await rejectsBeforeJob(requestBody(), /Motorista sem celular válido/);
    }
});

it('rejeita CEP com sete dígitos do responsável RNTRC antes do worker', async () => {
    manifest.vehicleAssignments[0].vehicleUnit.rntrcHolder = {
        personId: 'holder-id', document: '12345678901', name: 'Responsável de teste', state: 'SP', rntrc: '12345678',
    };
    holderPerson = { ...person(), cep: '1234567' };
    await rejectsBeforeJob(requestBody(), /Responsável RNTRC Responsável de teste:.*CEP.*8 dígitos/);
});

it('rejeita CNPJ inválido do integrador em homologação com erro 400', async () => {
    const previous = process.env.EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ;
    try {
        process.env.EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ = '123';
        await rejectsBeforeJob(requestBody(), /CNPJ do integrador eFrete inválido/);
    } finally {
        process.env.EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ = previous;
    }
});

it('rejeita integrador sem pessoa cadastrada em homologação antes da fila', async () => {
    const previous = process.env.EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ;
    try {
        process.env.EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ = '99999999000191';
        // Sem rede no teste: a consulta pública falha e o servidor orienta o cadastro manual.
        stub(axios, 'get', async () => { throw new Error('offline'); });
        await rejectsBeforeJob(requestBody(), /Não foi possível cadastrar automaticamente o integrador e-Frete.*Gestão → Pessoas/);
    } finally {
        process.env.EFRETE_HOMOLOGACAO_INTEGRADOR_CNPJ = previous;
    }
});

it('rejeita cavalo-trator sem implemento mesmo quando o cliente informa composição', async () => {
    manifest.vehicleAssignments[0].vehicleUnit.wheelType = 'Cavalo';
    const body = requestBody();
    body.requestData.composicaoVeicular = true;
    await rejectsBeforeJob(body, /Cavalo-trator precisa de ao menos um implemento para o CIOT/);
});

it('deriva composição falsa para Truck ignorando true enviado pelo cliente', async () => {
    const body = requestBody();
    body.requestData.composicaoVeicular = true;
    assert.equal((await request(body)).status, 418);
    assert.equal(createdJobs.length, 1);
    assert.equal(createdJobs[0].requestData.composicaoVeicular, false);
    assert.equal(createdJobs[0].requestData.fiscalEmitterId, 'emitter-id');
    assert.equal(updatedJobs.length, 0);
});

it('deriva composição verdadeira do cavalo e implemento ignorando false enviado pelo cliente', async () => {
    manifest.vehicleAssignments[0].vehicleUnit.wheelType = 'Cavalo';
    manifest.vehicleAssignments.push({ slot: 1, vehicleUnit: unit('TRAILER', 'DEF4G56') });
    assert.equal((await request(requestBody())).status, 418);
    assert.equal(createdJobs.length, 1);
    assert.equal(createdJobs[0].requestData.composicaoVeicular, true);
    assert.equal(updatedJobs.length, 0);
});

it('passa o preflight com credenciais do emitente e só grava seu ID no job', async () => {
    const keys = ['FISCAL_SECRET_KEY', 'EFRETE_USUARIO', 'EFRETE_SENHA', 'EFRETE_HOMOLOGACAO_USUARIO', 'EFRETE_HOMOLOGACAO_SENHA'] as const;
    const previous = keys.map((key) => [key, process.env[key]] as const);
    try {
        for (const key of keys) delete process.env[key];
        process.env.FISCAL_SECRET_KEY = 'manifest-ciot-test-fiscal-key';
        manifest.fiscalEmitter.efreteUser = 'emitente-local';
        manifest.fiscalEmitter.efretePasswordEncrypted = sealSecret('credencial-local');
        assert.equal((await request(requestBody())).status, 418);
        assert.equal(createdJobs[0].requestData.fiscalEmitterId, 'emitter-id');
        const storedJob = JSON.stringify(createdJobs[0]);
        assert.doesNotMatch(storedJob, /emitente-local|credencial-local|efretePassword/);
        assert.ok(!storedJob.includes(manifest.fiscalEmitter.efretePasswordEncrypted));
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
});

it('impede HUB de emitir com um emitente de outro hub atribuído à viagem', async () => {
    const original = prisma.user.findUnique;
    try {
        prisma.user.findUnique = (async () => ({ id: 'hub-user', active: true, roles: ['HUB'], hubId: manifest.hubId })) as unknown as typeof prisma.user.findUnique;
        manifest.fiscalEmitter.hubId = 'outro-hub';
        const response = await request(requestBody());
        assert.equal(response.status, 403);
        assert.deepEqual(createdJobs, []);
    } finally {
        prisma.user.findUnique = original;
    }
});

it('rejeita viagem sem NF-e numerada antes de enfileirar', async () => {
    manifest.legs = [{ order: { demand: { nfNumber: null } } }];
    const response = await request(requestBody());
    assert.equal(response.status, 400);
    const payload = await response.json() as any;
    assert.match(payload.error, /Nenhuma NF-e com número/);
    assert.equal(createdJobs.length, 0);
});

it('origem e destino no mesmo município sem CEP de destino falha antes de enfileirar', async () => {
    const body = requestBody();
    body.requestData.destinatario.endereco.codigoMunicipio = 3304557;
    const response = await request(body);
    assert.equal(response.status, 400);
    const payload = await response.json() as any;
    assert.match(payload.error, /mesmo município/);
    assert.equal(createdJobs.length, 0);
});
