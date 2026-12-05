import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseLegacyExport, redactLegacyCredentials } from '../legacyArchive.js';
import { creditStatus, customerActivity, paymentTerm, pixFields, registryDate, yesNo } from './registryAdapters.js';
import { cnpjFrom, cpfFrom } from './promotion.testkit.js';

describe('adaptadores de detalhe do Lonngren', () => {
    it('mapeia situação, atividade pelo catálogo e pagamento com fallback para a descrição', () => {
        assert.deepEqual(['0', '1', '2', '4', '5', '3', '9', ''].map((code) => creditStatus(code)), ['BLOCKED', 'OK', 'INACTIVE', 'DEBTOR', 'PROTECTED', 'REFUSED', undefined, undefined]);
        assert.equal(creditStatus('14', new Map([['14', 'Protegido']])), 'PROTECTED');
        const activity = new Map([
            ['1', 'COMÉRCIO'], ['2', 'INDÚSTRIA'], ['3', 'PESSOA FÍSICA / NÃO CONTRIBUINTE'],
            ['4', 'PRODUTOR RURAL'], ['5', 'TRANSPORTADORA'], ['6', 'DISTRIBUIDOR DE ENERGIA ELÉTRICA'],
            ['7', 'PRESTADOR DE SERVIÇO DE COMUNICAÇÃO'],
        ]);
        assert.deepEqual([...activity.keys()].map((code) => customerActivity(code.padStart(2, '0'), activity)), [
            'COMMERCE', 'INDUSTRY', 'NON_TAXPAYER', 'RURAL_PRODUCER', 'CARRIER', 'ENERGY_DISTRIBUTOR', 'TELECOM_PROVIDER',
        ]);
        assert.equal(customerActivity('8', activity), undefined);
        const payment = new Map([['3', 'A PRAZO 30 DIAS']]);
        assert.deepEqual(paymentTerm({ pagamento: '03', pagtoDescr: 'outro' }, payment), { paymentTermCode: '03', paymentTermLabel: 'A PRAZO 30 DIAS' });
        assert.deepEqual(paymentTerm({ pagamento: '9', pagtoDescr: 'BOLETO 21 DIAS' }, payment), { paymentTermCode: '9', paymentTermLabel: 'BOLETO 21 DIAS' });
    });

    it('lê indicadores, aceita ISO e BR e recusa datas vazias ou impossíveis', () => {
        assert.deepEqual([' S ', 'n', '0', '', 'SIM'].map(yesNo), [true, false, undefined, undefined, undefined]);
        for (const raw of ['2024-02-29', '29/02/2024']) assert.equal(registryDate(raw)?.toISOString(), '2024-02-29T00:00:00.000Z');
        for (const raw of ['2023-02-29', '31/04/2024', '0000-00-00', '00/00/0000', '0', '']) assert.equal(registryDate(raw), undefined);
    });

    it('infere o tipo de PIX esperado pelo cadastro de pagamentos', () => {
        for (const document of [cpfFrom('081234567'), cnpjFrom('010203040001')]) {
            assert.deepEqual(pixFields(document), { pixKeyType: 'CpfOuCnpj', pixKey: document });
        }
        assert.deepEqual(pixFields('PIX@exemplo.com'), { pixKeyType: 'Email', pixKey: 'pix@exemplo.com' });
        assert.deepEqual(pixFields('+55 (98) 99999-0000'), { pixKeyType: 'TelefoneCelular', pixKey: '+5598999990000' });
        const random = 'dcecd351-69a0-4cb2-9e52-e8c6d24ab096';
        assert.deepEqual(pixFields(random), { pixKeyType: 'ChaveAleatoria', pixKey: random });
        assert.deepEqual(pixFields('0'), {});
    });

    it('preserva o arquivo inteiro e expurga credenciais em objetos e listas aninhados', () => {
        const [list] = parseLegacyExport('[{"documento":"123","senha2":"inseguro","edi_ftp_pw":"inseguro","edi_ftp_user":"cliente","contatos":[{"Token":"inseguro"}]}]', { whole: true, wholeList: true });
        assert.deepEqual(redactLegacyCredentials(list), { items: [{ documento: '123', senha2: '[removido]', edi_ftp_pw: '[removido]', edi_ftp_user: 'cliente', contatos: [{ Token: '[removido]' }] }] });
        assert.deepEqual(parseLegacyExport('[]', { whole: true, wholeList: true }), [{ items: [] }]);
        assert.throws(() => parseLegacyExport('[]', { whole: true }), /objeto JSON/);
    });
});
