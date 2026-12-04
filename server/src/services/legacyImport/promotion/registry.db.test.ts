import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../../../lib/prisma.js';
import { errorHandler } from '../../../middleware/errorHandler.js';
import { personsRouter } from '../../../routes/persons.js';
import { archiveLegacyRows } from '../legacyArchive.js';
import { legacyArchiveTestLock } from '../legacyArchiveTestLock.js';
import { cnpjFrom, cpfFrom } from './promotion.testkit.js';
import { formatSummary, summarize, toCsv } from './report.js';
import { promoteLegacyArchive } from './run.js';

const company = cnpjFrom('083917450001');
const branch = cnpjFrom('083917450002');
const owner = cnpjFrom('024861350001');
const driver = cpfFrom('014259870');
const seller = cpfFrom('036182749');
const operator = cpfFrom('069374815');
const linkedUser = cpfFrom('047152936');
const documents = [company, branch, owner, driver, seller, operator, linkedUser];
const plate = 'FLR1G22';
const prefix = 'tst-full-';
const companyCode = `${prefix}empresa`;
const occurrence = `${prefix}entregue`;
const credential = 'SEGREDO-SINTETICO-NUNCA-GRAVAR';
const withoutLeadingZeros = (document: string) => document.replace(/^0+/, '');
const source: Array<[string, string, Record<string, unknown>]> = [
    ['clientes', companyCode, { codigo: companyCode, documento: company, tipodoc: '1', nome: 'Empresa de teste' }],
    ['cat_situacoes', 'status', { items: [{ codigo: '4', descricao: 'DEVEDOR', liberado: 'N' }] }],
    ['cat_pagamentos', 'pagto', { items: [{ codpag: '30', pagamento: 'A PRAZO 30 DIAS' }] }],
    ['cat_atividades', 'atividade', { items: [{ codigo: '7', descricao: 'COMÉRCIO' }] }],
    ['cat_ocorrencias', 'ocorrencia', { items: [{ codigo: occurrence, descricao: 'Entregue', entregue: 'S', entrega: 'S', coleta: 'N', transito: 'N', justifica: 'N', isenta_atraso: 'S' }] }],
    ['cat_relacoes', 'autores', { autores: [{ tipo: 'CTE', nome: 'Fiscal', email: 'fiscal@fixture.example' }, { tipo: 'COB', nome: 'Financeiro', email: 'invalido' }] }],
    ['cat_tipos_veiculo', 'veiculos', { items: [{ codigo: '91', veiculo: 'Carreta', tracao_reboq: 'R' }] }],
    ['pessoa_detalhe', companyCode, {
        cadastro: {
            pessoaid: companyCode, documento: withoutLeadingZeros(company), tipodoc: '1', nome: 'Nome no legado', fantasia: 'Fantasia',
            endereco: 'Rua um', numero: '5', complemento: 'Pavilhão', endereco2: 'Centro', cidade: 'Cidade no legado', ibge: '3518800', uf: 'SP',
            cdpostal: '07100000', fonec: '1133221100', fonem: '11999887766', email: 'geral@fixture.example', website: 'https://fixture.example',
            iestadual: '123.456.789', internacional: 'S',
            contatos: [
                { cttid: `${prefix}ctt-1`, contato: 'Ana no legado', cargo: 'Comercial', telefone: '11988776655', email: 'ana@fixture.example', auto_mail: 'S' },
                { cttid: `${prefix}ctt-2`, contato: 'Sem email válido', cargo: 'Operações', email: 'invalido', auto_mail: 'S' },
            ],
            fornecedor: { contato: 'Portaria', fone: '1133221100', horcol: '08:00–16:00', endereco: 'Rua da coleta', nro: '5', cidade: 'Guarulhos', uf: 'SP' },
            enderecos: [{ id: '6', endereco: 'Rua da entrega', numero: '6', tipo: 'ENTREGA' }],
        },
        cnaes: [{ codigo: '4930202', descricao: 'Transporte rodoviário', principal: 'S' }],
    }],
    ['pessoa_detalhe', `${prefix}invalida`, { cadastro: { documento: '00000000000', tipodoc: '2', nome: 'Inválida' } }],
    ['cliente_detalhe', companyCode, {
        codigo: companyCode, pessoa: companyCode, situacao: '4', data_situacao: '05/02/2025', pagamento: '30',
        limite_cred: '1.500,50', atividade: '7', icms: 'S', averba: 'S', frete_info: 'N', regime_trib: 'SN',
        fatura_auto: 'S', agrupar_ctes_dup: 'S', coletar: 'N', obs_cte: 'Nota comercial', primov: '2015-11-01', ultmov: '2026-04-02',
        vendedor: `${prefix}vend`, comissaoCorr: '3.15', edi_ftp_servidor: 'server.fixture.example', edi_ftp_senha: credential,
    }],
    ['cliente_vinculos', companyCode, { items: [
        { documento: withoutLeadingZeros(branch), tipodoc: '1', nome: 'Filial de teste', cobranca: 'S',
            contatos: [{ contato: 'Financeiro filial', email: 'filial@fixture.example', telefone: '1122112211' }] },
        { documento: '00000000000000', tipodoc: '1', nome: 'Filial inválida' },
    ] }],
    ['motorista_detalhe', 'motorista', {
        cpf: withoutLeadingZeros(driver), nome: 'Motorista Teste', bloqueado: 'S', cid_natural: 'São Luís', uf_natural: 'MA',
        identidade: '123-4', estado_civil: 'Casado', pis: '00123456789', dt_nascimento: '29/02/1988', fonem: '98912345678',
        cnh_nr: '12345678901', cnh_reg: '910111213', cnh_uf: 'MA', cnh_data: '10/12/2024', cnh_vencto: '2029-12-10',
        cnh_prihab: '2006-12-10', cnh_categ: 'AE', dttoxico: '2027-07-01', observacoes: 'Motorista teste',
        banco: '001', tpconta: 'C', agencia: '0001', conta: '065432-1',
    }],
    ['veiculo_detalhe', plate, {
        placa: plate, tipo_veiculo: '91', marca: 'Marca', modelo: 'Modelo', cor: 'Prata', combustivel: 'Diesel',
        cidade_reg: 'São Luís', uf_reg: 'MA', anofab: '2008', anomod: '2009', chassi: 'ABCD1234567890001', renavam: '00123456789',
        eixos: '3', tara: '5000', capacidade_kgs: '12000', m3: '42', rntrc: '87654321',
        documento: withoutLeadingZeros(owner), tipodoc: '1', nome: 'Dono do Veículo', celular: '98987654321', endereco: 'Rua do dono',
        chave_pix: 'pix@fixture.example', contatos: [{ contato: 'Dona do veículo', telefone: '98987654321' }],
    }],
    ['vendedor_detalhe', `${prefix}vend`, {
        codven: `${prefix}vend`, nome: 'Vendedor Teste', documento: withoutLeadingZeros(seller), tipodoc: '2', apelido: 'Vendas',
        comissao: '4.50', ativo: 'N', email: 'vendedor@fixture.example', fonem: '11999123456',
    }],
    ['usuarios', 'operador', { documento: operator, tipodoc: '2', nome: 'Operador do Legado', email: 'operador@fixture.example', senha: credential }],
    // Como no Lonngren real: a lista de usuários traz só `pessoa` (pessoaid); o CPF vem da listagem de pessoas.
    ['pessoas', 'usuario-pessoa', { pessoaid: `${prefix}9001`, documento: withoutLeadingZeros(linkedUser), tipodoc: '2', nome: 'Usuária vinculada' }],
    ['usuarios', 'so-pessoa', { codigo: '7', pessoa: `${prefix}9001`, nome: 'Usuária vinculada', email: 'usuaria@fixture.example', senha: credential }],
    ['usuarios', 'inválido', { documento: '99999999999', tipodoc: '2', nome: 'Inválido' }],
];
const only = ['clientes', 'catalogos', 'pessoas_detalhe', 'vendedores', 'clientes_detalhe', 'motoristas_detalhe', 'veiculos_detalhe', 'usuarios'];
const personFilter = { document: { in: documents } };

async function counts() {
    return Promise.all([
        prisma.person.count({ where: personFilter }),
        prisma.personContact.count({ where: { person: personFilter } }),
        prisma.personCnae.count({ where: { person: personFilter } }),
        prisma.personAddress.count({ where: { person: personFilter } }),
        prisma.personPaymentAccount.count({ where: { person: personFilter } }),
        prisma.personIndividualProfile.count({ where: { person: personFilter } }),
        prisma.notificationSubscription.count({ where: { scopePerson: personFilter } }),
        prisma.notificationSender.count({ where: { email: 'fiscal@fixture.example' } }),
        prisma.seller.count({ where: { person: personFilter } }),
        prisma.customerTerms.count({ where: { person: personFilter } }),
        prisma.customerLinkedPerson.count({ where: { customerPerson: personFilter } }),
        prisma.driver.count({ where: { document: driver } }),
        prisma.vehicleUnit.count({ where: { plate } }),
        prisma.accountCompany.count({ where: { cnpj: company } }),
        prisma.occurrenceType.count({ where: { code: occurrence } }),
        prisma.user.count({ where: { person: personFilter } }),
    ]);
}

describe('promoção dos detalhes do cadastro Lonngren', () => {
    const lock = legacyArchiveTestLock();
    let seeded = false;
    before(async () => {
        await lock.acquire();
        const entities = [...new Set(['pessoas', 'vendedores', ...source.map(([entity]) => entity)])];
        assert.equal(await prisma.legacyRecord.count({ where: { entity: { in: entities } } }), 0, 'Use um banco de teste sem arquivo legado.');
        assert.equal(await prisma.person.count({ where: personFilter }), 0);
        assert.equal(await prisma.notificationSender.count({ where: { kind: { in: ['DOCUMENTO_FISCAL', 'COBRANCA'] } } }), 0);
        seeded = true;
        await prisma.person.create({ data: {
            document: company, documentType: 'CNPJ', legalName: 'Empresa revisada no TSM', city: 'Cidade escolhida no TSM',
            contacts: { create: { name: 'Ana cadastrada no TSM', email: 'ana@fixture.example', role: 'Financeiro' } },
        } });
        for (const [entity, id, data] of source) {
            const legacyKey = id.startsWith(prefix) ? id : `${prefix}${id}`;
            const stored = await archiveLegacyRows(entity, [data], { legacyKey });
            assert.equal(stored.created, 1);
        }
    });

    after(async () => {
        try {
            if (!seeded) return;
            await prisma.vehicleUnit.deleteMany({ where: { plate } });
            await prisma.driver.deleteMany({ where: { document: driver } });
            await prisma.account.deleteMany({ where: { companies: { some: { cnpj: company } } } });
            await prisma.person.deleteMany({ where: personFilter });
            await prisma.legacyRecord.deleteMany({ where: { legacyKey: { startsWith: prefix } } });
            await prisma.notificationSender.deleteMany({ where: { email: 'fiscal@fixture.example' } });
            await prisma.occurrenceType.deleteMany({ where: { code: occurrence } });
        } finally { await lock.release(); }
    });

    it('simula com as dependências, recusa DV inválido e não grava', async () => {
        const before = await counts();
        const { outcomes } = await promoteLegacyArchive({ only, dryRun: true });
        assert.deepEqual(await counts(), before);
        assert.ok(outcomes.some((row) => row.entity === 'clientes_detalhe' && row.result === 'created' && row.key === company && !row.detail));
        assert.equal(outcomes.filter((row) => /dígito verificador/.test(row.detail ?? '')).length, 3);
        assert.match(formatSummary(summarize(outcomes)), /edi_configurado: 1/);
        assert.doesNotMatch(toCsv(outcomes), /SEGREDO-SINTETICO|server\.fixture\.example/);
    });

    it('promove os detalhes pela Pessoa e preserva dados manuais na reexecução', async () => {
        const first = await promoteLegacyArchive({ only, dryRun: false });
        assert.equal(first.outcomes.filter((row) => row.result === 'rejected').length, 4, JSON.stringify(first.outcomes));
        const person = await prisma.person.findUniqueOrThrow({ where: { document: company }, include: {
            contacts: { include: { subscriptions: true } }, cnaes: true, addresses: true, linkedPersons: { include: { linkedPerson: { include: { contacts: true } } } },
            customerTerms: { include: { account: true, seller: { include: { person: true } } } },
        } });
        assert.deepEqual([person.legalName, person.city, person.address, person.neighborhood, person.cityIbgeCode, person.email, person.foreign, person.legacyRef], [
            'Empresa revisada no TSM', 'Cidade escolhida no TSM', 'Rua um', 'Centro', '3518800', 'geral@fixture.example', true, `legado:pessoa:${companyCode}`,
        ]);
        assert.deepEqual(person.cnaes.map((row) => [row.code, row.isPrimary]), [['4930202', true]]);
        assert.ok(person.addresses.some((row) => row.kind === 'PICKUP' && row.hours === '08:00–16:00'));
        assert.ok(person.addresses.some((row) => row.kind === 'DELIVERY' && row.address === 'Rua da entrega'));
        const contact = person.contacts.find((row) => row.email === 'ana@fixture.example')!;
        assert.deepEqual([contact.name, contact.role, contact.legacyRef], ['Ana cadastrada no TSM', 'Financeiro', `legado:contato:${prefix}ctt-1`]);
        assert.deepEqual(new Set(contact.subscriptions.map((row) => row.event)), new Set(['CTE_ISSUED', 'MINUTA_ISSUED', 'INVOICE_ISSUED']));
        assert.ok(contact.subscriptions.every((row) => row.source === 'LEGADO' && row.channel === 'EMAIL' && row.scopePersonId === person.id));
        assert.ok(person.contacts.some((row) => row.relation === 'principal' && row.email === person.email));
        assert.equal(person.contacts.flatMap((row) => row.subscriptions).length, 3);
        assert.deepEqual(person.linkedPersons.map((row) => [row.receivesBilling, row.linkedPerson.document, row.linkedPerson.contacts[0].email]), [[true, branch, 'filial@fixture.example']]);
        const terms = person.customerTerms!;
        assert.deepEqual([terms.creditStatus, terms.activity, terms.paymentTermLabel, terms.creditLimit?.toString(), terms.pickupEnabled, terms.firstMovementAt?.toISOString().slice(0, 10)], [
            'DEBTOR', 'COMMERCE', 'A PRAZO 30 DIAS', '1500.5', false, '2015-11-01',
        ]);
        assert.ok(terms.accountId);
        assert.deepEqual([terms.seller?.person.document, terms.seller?.active, terms.seller?.defaultCommissionPercent?.toString(), terms.sellerCommissionPercent?.toString()], [seller, false, '4.5', '3.15']);
        const motorist = await prisma.driver.findUniqueOrThrow({ where: { document: driver }, include: {
            person: { include: { individualProfile: true, paymentAccounts: true } },
        } });
        assert.deepEqual([motorist.cnhNumber, motorist.cnhRegistry, motorist.cnhCategory, motorist.cnhExpiry?.toISOString().slice(0, 10), motorist.blockedReason, motorist.active], [
            '12345678901', '910111213', 'AE', '2029-12-10', 'Bloqueado no sistema anterior', true,
        ]);
        assert.deepEqual([motorist.person?.individualProfile?.identityNumber, motorist.person?.individualProfile?.birthCity, motorist.person?.paymentAccounts[0].accountType],
            ['123-4', 'São Luís', 'ContaCorrente']);
        const vehicle = await prisma.vehicleUnit.findUniqueOrThrow({ where: { plate }, include: { ownerPerson: { include: { paymentAccounts: true } }, rntrcHolderPerson: true } });
        assert.deepEqual([vehicle.role, vehicle.color, vehicle.capacityM3, vehicle.legacyTypeCode, vehicle.ownerPerson?.document, vehicle.rntrcHolderPerson?.rntrc], [
            'TRAILER', 'Prata', 42, '91', owner, '87654321',
        ]);
        assert.deepEqual(vehicle.ownerPerson?.paymentAccounts.map((row) => [row.pixKeyType, row.pixKey, row.holderDocument]), [['Email', 'pix@fixture.example', owner]]);
        assert.equal(await prisma.user.count({ where: { person: personFilter } }), 0);
        assert.equal(await prisma.personContact.count({ where: { person: { document: operator }, email: 'operador@fixture.example' } }), 1);
        assert.equal(await prisma.personContact.count({ where: { person: { document: linkedUser }, email: 'usuaria@fixture.example' } }), 1);
        assert.equal((await prisma.occurrenceType.findUniqueOrThrow({ where: { code: occurrence } })).meansDelivered, true);
        assert.equal((await prisma.notificationSender.findUniqueOrThrow({ where: { kind: 'DOCUMENTO_FISCAL' } })).email, 'fiscal@fixture.example');
        assert.equal(await prisma.notificationSender.count({ where: { kind: 'COBRANCA' } }), 0);
        const archived = await prisma.legacyRecord.findMany({ where: { legacyKey: { startsWith: prefix } } });
        assert.doesNotMatch(JSON.stringify(archived), new RegExp(credential, 'i'));
        assert.match(JSON.stringify(archived), /"edi_ftp_senha":"\[removido\]"/);
        assert.match(JSON.stringify(archived), /"senha":"\[removido\]"/);

        await prisma.notificationSubscription.update({ where: { id: contact.subscriptions[0].id }, data: { active: false } });
        await prisma.customerTerms.update({ where: { id: terms.id }, data: { creditStatus: 'PROTECTED', autoInvoice: false } });
        const before = await counts();
        const second = await promoteLegacyArchive({ only, dryRun: false });
        assert.deepEqual(second.outcomes.filter((row) => row.result === 'created' || row.result === 'updated'), []);
        assert.deepEqual(await counts(), before);
        assert.equal((await prisma.notificationSubscription.findUniqueOrThrow({ where: { id: contact.subscriptions[0].id } })).active, false);
        const current = await prisma.customerTerms.findUniqueOrThrow({ where: { id: terms.id } });
        assert.deepEqual([current.creditStatus, current.autoInvoice], ['PROTECTED', false]);
    });

    it('expõe o cadastro ao ADMIN e valida a criação e a edição de inscrições manuais', async (t) => {
        const emails = ['registry-admin@fixture.example', 'registry-hub@fixture.example'];
        const users = await prisma.user.createManyAndReturn({ data: [
            { email: emails[0], password: 'unused', roles: ['ADMIN'] },
            { email: emails[1], password: 'unused', roles: ['HUB'] },
        ], select: { id: true, email: true } });
        const admin = users.find((user) => user.email === emails[0])!;
        const hub = users.find((user) => user.email === emails[1])!;
        t.after(async () => { await prisma.user.deleteMany({ where: { email: { in: emails } } }); });
        const jwtSecret = 'registry-test-secret';
        const previous = process.env.JWT_SECRET;
        process.env.JWT_SECRET = jwtSecret;
        t.after(() => {
            if (previous === undefined) delete process.env.JWT_SECRET;
            else process.env.JWT_SECRET = previous;
        });
        const app = express();
        app.use(express.json());
        app.use('/persons', personsRouter);
        app.use(errorHandler);
        const server = app.listen(0, '127.0.0.1');
        t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
        await new Promise<void>((resolve) => server.once('listening', resolve));
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const baseUrl = `http://127.0.0.1:${address.port}/persons`;
        const person = await prisma.person.findUniqueOrThrow({ where: { document: company }, include: { contacts: true } });
        const contact = person.contacts.find((item) => item.email === 'ana@fixture.example')!;
        const invalidContact = person.contacts.find((item) => !item.email)!;

        const request = (path: string, user = admin, method = 'GET', payload?: unknown) => fetch(`${baseUrl}/${path}`, {
            method,
            headers: { authorization: `Bearer ${jwt.sign({ userId: user.id }, jwtSecret)}`, 'content-type': 'application/json' },
            body: payload === undefined ? undefined : JSON.stringify(payload),
        });
        const detail = await request(person.id);
        assert.equal(detail.status, 200);
        const { data: registry } = await detail.json() as { data: {
            email: string;
            cnaes: Array<{ code: string }>;
            linkedPersons: unknown[];
            customerTerms: { creditStatus: string };
            contacts: Array<{ id: string; subscriptions: unknown[] }>;
        } };
        assert.deepEqual([registry.email, registry.cnaes[0].code, registry.linkedPersons.length, registry.customerTerms.creditStatus],
            ['geral@fixture.example', '4930202', 1, 'PROTECTED']);
        assert.equal(registry.contacts.find((item) => item.id === contact.id)?.subscriptions.length, 3);
        const hubDetail = await request(person.id, hub);
        assert.equal(hubDetail.status, 200);
        const { data: basic } = await hubDetail.json() as { data: { email?: unknown; customerTerms?: unknown; contacts: Array<{ subscriptions?: unknown }> } };
        assert.equal(basic.email, undefined);
        assert.equal(basic.customerTerms, undefined);
        assert.equal(basic.contacts[0].subscriptions, undefined);

        const path = `${person.id}/notification-subscriptions`;
        const payload = { personContactId: contact.id, event: 'ORDER_DELIVERED', channel: 'EMAIL' };
        assert.equal((await request(path, hub, 'POST', payload)).status, 403);
        assert.equal((await request(path, admin, 'POST', { ...payload, personContactId: invalidContact.id })).status, 400);
        const created = await request(path, admin, 'POST', payload);
        assert.equal(created.status, 201);
        const { data: subscription } = await created.json() as { data: { id: string; active: boolean; source: string; scopePersonId: string } };
        assert.deepEqual([subscription.active, subscription.source, subscription.scopePersonId], [true, 'MANUAL', person.id]);
        assert.equal((await request(path, admin, 'POST', payload)).status, 409);
        assert.equal((await request(`${path}/${subscription.id}`, hub, 'PATCH', { active: false })).status, 403);
        const disabled = await request(`${path}/${subscription.id}`, admin, 'PATCH', { active: false });
        assert.equal(disabled.status, 200);
        assert.equal((await disabled.json() as { data: { active: boolean } }).data.active, false);
    });
});
