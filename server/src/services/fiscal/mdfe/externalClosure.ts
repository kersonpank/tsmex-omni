import { createHash, createSign } from 'node:crypto';
import { request } from 'node:https';
import type { ManifestFiscalDocument } from '@prisma/client';
import { XMLParser } from 'fast-xml-parser';
import forge from 'node-forge';
import { getObjectAsBase64 } from '../../../lib/objectStorage.js';
import prisma from '../../../lib/prisma.js';
import { normalizeCityName } from '../../selectedCity.js';
import { decryptCertificatePassword } from '../../fiscalEmitterService.js';
import { isValidAccessKey } from '../external/parseFiscalXml.js';

const MDFE = 'http://www.portalfiscal.inf.br/mdfe';
const SOAP = 'http://www.w3.org/2003/05/soap-envelope';
const WSDL = `${MDFE}/wsdl/MDFeRecepcaoEvento`;
const DS = 'http://www.w3.org/2000/09/xmldsig#';
const C14N = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315';
const SERVICE_PATH = '/ws/MDFeRecepcaoEvento/MDFeRecepcaoEvento.asmx';
const parser = new XMLParser({ removeNSPrefix: true, parseTagValue: false, processEntities: false });

type CloseInput = { key: string; protocol: string; environment: 'PRODUCAO' | 'HOMOLOGACAO'; municipality: string; now: Date };
type CloseResult = { ok: true; protocol: string; closedAt: Date } | { ok: false; error: string };

export function buildClosingEnvelope(input: CloseInput, certificateDer: string, privateKeyPem: string) {
    const { key, protocol, municipality, environment, now } = input;
    if (!isValidAccessKey(key) || key.slice(20, 22) !== '58' || !/^\d{15}$/.test(protocol) || !/^\d{7}$/.test(municipality)) {
        throw new Error('Chave, protocolo de autorização ou município inválido para o encerramento do MDF-e.');
    }
    const local = new Date(+now - 3 * 3600_000).toISOString().slice(0, 19);
    const id = `ID110112${key}01`;
    const uf = key.slice(0, 2);
    const data = [
        `<cOrgao>${uf}</cOrgao><tpAmb>${environment === 'PRODUCAO' ? 1 : 2}</tpAmb>`,
        `<CNPJ>${key.slice(6, 20)}</CNPJ><chMDFe>${key}</chMDFe><dhEvento>${local}-03:00</dhEvento>`,
        '<tpEvento>110112</tpEvento><nSeqEvento>1</nSeqEvento>',
        '<detEvento versaoEvento="3.00"><evEncMDFe><descEvento>Encerramento</descEvento>',
        `<nProt>${protocol}</nProt><dtEnc>${local.slice(0, 10)}</dtEnc><cUF>${municipality.slice(0, 2)}</cUF><cMUn>${municipality}</cMUn>`,
        '</evEncMDFe></detEvento>',
    ].join('');
    // Estrutura fixa: campos numéricos, namespaces padrão, sem atributos herdados ou tags vazias.
    // A forma canônica do subelemento inclui seu namespace em escopo.
    const canonicalEvent = `<infEvento xmlns="${MDFE}" Id="${id}">${data}</infEvento>`;
    const digest = createHash('sha1').update(canonicalEvent).digest('base64');
    const signedBody = [
        `<CanonicalizationMethod Algorithm="${C14N}"></CanonicalizationMethod>`,
        `<SignatureMethod Algorithm="${DS}rsa-sha1"></SignatureMethod><Reference URI="#${id}"><Transforms>`,
        `<Transform Algorithm="${DS}enveloped-signature"></Transform><Transform Algorithm="${C14N}"></Transform>`,
        `</Transforms><DigestMethod Algorithm="${DS}sha1"></DigestMethod><DigestValue>${digest}</DigestValue></Reference>`,
    ].join('');
    const signature = createSign('RSA-SHA1').update(`<SignedInfo xmlns="${DS}">${signedBody}</SignedInfo>`).sign(privateKeyPem, 'base64');
    const xml = `<eventoMDFe xmlns="${MDFE}" versao="3.00"><infEvento Id="${id}">${data}</infEvento>`
        + `<Signature xmlns="${DS}"><SignedInfo>${signedBody}</SignedInfo><SignatureValue>${signature}</SignatureValue>`
        + `<KeyInfo><X509Data><X509Certificate>${certificateDer}</X509Certificate></X509Data></KeyInfo></Signature></eventoMDFe>`;
    return `<Envelope xmlns="${SOAP}"><Header><mdfeCabecMsg xmlns="${WSDL}"><cUF>${uf}</cUF><versaoDados>3.00</versaoDados></mdfeCabecMsg></Header>`
        + `<Body><mdfeDadosMsg xmlns="${WSDL}">${xml}</mdfeDadosMsg></Body></Envelope>`;
}

export function readClosingResponse(xml: string, input: CloseInput): CloseResult {
    const invalid = { ok: false as const, error: 'A SEFAZ não confirmou o encerramento deste MDF-e.' };
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return invalid;
    const body = parser.parse(xml)?.Envelope?.Body;
    const response = body?.mdfeRecepcaoEventoResponse?.mdfeRecepcaoEventoResult ?? body?.mdfeRecepcaoEventoResult ?? body;
    const event = response?.retEventoMDFe?.infEvento;
    if (!event || event.chMDFe !== input.key || event.tpEvento !== '110112' || event.tpAmb !== (input.environment === 'PRODUCAO' ? '1' : '2')) return invalid;
    const closedAt = new Date(event.dhRegEvento);
    if (event.cStat === '135' && /^\d{15}$/.test(event.nProt ?? '') && Number.isFinite(+closedAt)) {
        return { ok: true, protocol: event.nProt, closedAt };
    }
    return /^\d{3}$/.test(event.cStat ?? '') ? { ok: false, error: `Encerramento do MDF-e não confirmado pela SEFAZ (cStat ${event.cStat}).` } : invalid;
}

async function postEvent(environment: CloseInput['environment'], xml: string, pfx: Buffer, passphrase: string): Promise<string> {
    const host = environment === 'PRODUCAO' ? 'mdfe.svrs.rs.gov.br' : 'mdfe-homologacao.svrs.rs.gov.br';
    return new Promise((resolve, reject) => {
        const req = request({
            host, path: SERVICE_PATH, method: 'POST', pfx, passphrase, minVersion: 'TLSv1.2', timeout: 25_000,
            headers: {
                'Content-Type': `application/soap+xml; charset=utf-8; action="${WSDL}/mdfeRecepcaoEvento"`,
                'Content-Length': Buffer.byteLength(xml),
            },
        }, (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > 512_000) req.destroy(new Error('Resposta da SEFAZ acima do limite.'));
                else chunks.push(chunk);
            });
            res.on('error', reject);
            res.on('end', () => {
                if (res.statusCode !== 200) reject(new Error('Resposta HTTP inválida da SEFAZ.'));
                else resolve(Buffer.concat(chunks).toString('utf8'));
            });
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('Tempo limite de comunicação com a SEFAZ.')));
        req.end(xml);
    });
}

export function xmlUnloadingMunicipality(xml: string, city?: string | null): string | null {
    const locations = parser.parse(xml)?.mdfeProc?.MDFe?.infMDFe?.infDoc?.infMunDescarga;
    const candidates: Array<{ cMunDescarga?: string; xMunDescarga?: string }> = Array.isArray(locations) ? locations : locations ? [locations] : [];
    const matching = city ? candidates.filter((item) => item.xMunDescarga && normalizeCityName(item.xMunDescarga) === normalizeCityName(city)) : candidates;
    const codes = [...new Set((matching.length ? matching : candidates.length === 1 ? candidates : []).map((item) => item.cMunDescarga)
        .filter((code): code is string => typeof code === 'string' && /^\d{7}$/.test(code)))];
    return codes.length === 1 ? codes[0] : null;
}

export async function closeExternalMdfe(doc: ManifestFiscalDocument, location: { municipality: string | null; city?: string | null }, now = new Date()): Promise<CloseResult> {
    const [settings, external] = await Promise.all([
        prisma.operationSettings.findUnique({ where: { id: 'global' }, select: { legacyCutoverAt: true } }),
        doc.accessKey ? prisma.externalFiscalDocument.findUnique({ where: { accessKey: doc.accessKey } }) : null,
    ]);
    if (!settings?.legacyCutoverAt || settings.legacyCutoverAt > now) {
        return { ok: false, error: 'Aguarde a virada para encerrar pelo TSM um MDF-e autorizado no Lonngren.' };
    }
    if (external?.model !== 'MDFE' || external.status !== 'AUTHORIZED' || !external.protocol || !external.authorizedAt || !external.xml) {
        return { ok: false, error: 'MDF-e sem autorização aberta no arquivo fiscal externo.' };
    }
    const municipality = location.municipality ?? xmlUnloadingMunicipality(external.xml, location.city);
    if (!municipality) return { ok: false, error: 'Confirme o município de encerramento deste MDF-e no cadastro da viagem.' };
    const emitters = await prisma.fiscalEmitter.findMany({
        where: {
            ...(doc.fiscalEmitterId ? { id: doc.fiscalEmitterId } : {}),
            active: true, environment: external.environment,
            person: { document: external.emitterCnpj, documentType: 'CNPJ' },
            certificateStorageKey: { not: null }, certificatePasswordEncrypted: { not: null },
        },
        select: { certificateStorageKey: true, certificatePasswordEncrypted: true },
        take: 2,
    });
    const emitter = emitters.length === 1 ? emitters[0] : undefined;
    if (!emitter?.certificateStorageKey || !emitter.certificatePasswordEncrypted) {
        return { ok: false, error: 'Configure um emitente ativo com certificado A1 para o CNPJ e ambiente deste MDF-e.' };
    }
    try {
        const passphrase = decryptCertificatePassword(emitter.certificatePasswordEncrypted);
        const pfx = Buffer.from(await getObjectAsBase64(emitter.certificateStorageKey), 'base64');
        const pkcs12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(pfx.toString('binary')), false, passphrase);
        const bags = pkcs12.safeContents.flatMap((content) => content.safeBags);
        const key = bags.find((bag) => bag.key && 'n' in bag.key)?.key as forge.pki.rsa.PrivateKey | undefined;
        const cert = key && bags.find((bag) => {
            const publicKey = bag.cert?.publicKey;
            return publicKey && 'n' in publicKey && publicKey.n.compareTo(key.n) === 0;
        })?.cert;
        if (!key || !cert || cert.validity.notBefore > now || cert.validity.notAfter < now) {
            return { ok: false, error: 'Certificado A1 inválido para assinar o encerramento do MDF-e.' };
        }
        const input = { key: external.accessKey, protocol: external.protocol, environment: external.environment, municipality, now };
        const der = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes();
        const envelope = buildClosingEnvelope(input, Buffer.from(der, 'binary').toString('base64'), forge.pki.privateKeyToPem(key));
        return readClosingResponse(await postEvent(external.environment, envelope, pfx, passphrase), input);
    } catch {
        return { ok: false, error: 'Falha na assinatura ou na comunicação com a SEFAZ. Confira o MDF-e antes de repetir o encerramento.' };
    }
}
