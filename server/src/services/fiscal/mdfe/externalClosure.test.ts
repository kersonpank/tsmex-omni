import assert from 'node:assert/strict';
import { createHash, createVerify, generateKeyPairSync } from 'node:crypto';
import { it } from 'node:test';
import { calculateMdfeCheckDigit } from '../../acbr/mdfeNumbering.js';
import { buildClosingEnvelope, readClosingResponse } from './externalClosure.js';

const now = new Date('2026-12-04T18:00:00Z');
const cnpj = '12345678000195';
const dv = calculateMdfeCheckDigit({ cUF: 35, cnpj, series: 1, number: 42, cMDF: '12345678', issuedAt: now });
const key = `352612${cnpj}58001000000042112345678${dv}`;
const input = { key, protocol: '135260000000001', environment: 'HOMOLOGACAO' as const, municipality: '2111300', now };

it('assina o evento 110112 com o protocolo original e o município de encerramento', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const xml = buildClosingEnvelope(input, 'dGVzdGU=', privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    assert.match(xml, /<tpAmb>2<\/tpAmb>/);
    assert.match(xml, /<cUF>21<\/cUF><cMUn>2111300<\/cMUn>/);
    assert.match(xml, new RegExp(`<nProt>${input.protocol}</nProt>`));
    const info = xml.match(/<infEvento .+?<\/infEvento>/)![0].replace('<infEvento ', '<infEvento xmlns="http://www.portalfiscal.inf.br/mdfe" ');
    const digest = createHash('sha1').update(info).digest('base64');
    assert.equal(xml.match(/<DigestValue>(.+?)<\/DigestValue>/)?.[1], digest);
    const signed = xml.match(/<SignedInfo>(.+?)<\/SignedInfo>/)![1];
    const signature = xml.match(/<SignatureValue>(.+?)<\/SignatureValue>/)![1];
    assert.ok(createVerify('RSA-SHA1').update(`<SignedInfo xmlns="http://www.w3.org/2000/09/xmldsig#">${signed}</SignedInfo>`).verify(publicKey, signature, 'base64'));
});

it('reconhece somente o encerramento confirmado para o mesmo MDF-e e ambiente', () => {
    const response = `<Envelope><Body><mdfeRecepcaoEventoResult><retEventoMDFe><infEvento><tpAmb>2</tpAmb><cStat>135</cStat>`
        + `<chMDFe>${key}</chMDFe><tpEvento>110112</tpEvento><dhRegEvento>2026-12-04T15:00:00-03:00</dhRegEvento>`
        + '<nProt>135260000000002</nProt></infEvento></retEventoMDFe></mdfeRecepcaoEventoResult></Body></Envelope>';
    assert.deepEqual(readClosingResponse(response, input), { ok: true, protocol: '135260000000002', closedAt: now });
    assert.equal(readClosingResponse(response.replace('135</cStat>', '631</cStat>'), input).ok, false);
    assert.equal(readClosingResponse(response.replace('<tpAmb>2', '<tpAmb>1'), input).ok, false);
    assert.equal(readClosingResponse(response.replace(key, '3'.repeat(44)), input).ok, false);
});
