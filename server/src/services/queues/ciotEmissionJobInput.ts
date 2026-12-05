import { ensureEfreteIntegratorPerson } from '../efrete/ensureEfreteIntegratorPerson.js';
import { linkVehicleInclude, manifestVehicleAssignmentsInclude } from '../vehicleUnitService.js';
import { resolveManifestComposition, tractionRntrc } from '../vehicleUnitRules.js';
import prisma from '../../lib/prisma.js';
import { AppError } from '../../middleware/errorHandler.js';
import { requireSelectedIbge } from '../selectedCity.js';
import { manifestRouteCities } from '../manifestAnttSuggestion.js';
import { normalizeEfreteEnvironment, resolveCiotContratante, resolveMatrizCnpj, type EfreteEnvironment } from '../efrete/efreteConfig.js';
import { getCiotJobEmitterId, resolveCiotFiscalEmitter } from '../efrete/ciotFiscalEmitter.js';
import { resolveCiotRouteCeps } from '../efrete/ciotRouteCeps.js';
import { digits, normalizeEfreteRntrc, normalizeEfreteAddressNumber, normalizeEfreteCep, splitPhone } from '../efrete/efreteUtil.js';
import type { CiotMapperInput, CiotRequestData, CiotTipoViagemApi } from '../efrete/efreteCiotMapper.js';
import { ciotOperationEnvironment, type CiotEmitter, type CiotProviderInput } from '../ciotProvider.js';

/** Formato persistido em `CiotEmissionJob.requestData` — Carta Frete + campos que só existem no Fracionado. */
export type StoredCiotRequestData = CiotRequestData & {
    contratantesCargaFracionada?: string[];
    fiscalEmitterId?: string;
    ailogContratanteDocument?: string;
};

/** Mesma extração no preflight da rota e no worker. */
export function ciotNotasFiscaisFromLegs(legs: Array<{ order?: { demand?: {
    nfNumber?: string | null; nfValue?: number | null; weight?: number | null; rawInputData?: unknown;
} } }> = [], tacAgregado = false): CiotMapperInput['notasFiscais'] {
    if (tacAgregado) return [];
    const notas = legs.flatMap(({ order }) => {
        const demand = order?.demand;
        if (!demand?.nfNumber?.trim()) return [];
        const raw = demand.rawInputData as { nfeXmlData?: { chave?: string; serie?: string | number; emitente?: { cnpj?: string }; produtos?: Array<{ ncm?: string }> } } | null;
        const xml = raw?.nfeXmlData;
        const chave = digits(xml?.chave);
        const validKey = chave.length === 44;
        return [{
            numero: demand.nfNumber,
            valorTotal: Number(demand.nfValue ?? 0),
            pesoKg: Number(demand.weight ?? 0),
            cnpjEmissor: validKey ? chave.slice(6, 20) : digits(xml?.emitente?.cnpj) || undefined,
            serie: validKey ? String(Number(chave.slice(22, 25))) : String(xml?.serie || '1'),
            ncm: digits(xml?.produtos?.[0]?.ncm).slice(0, 4) || undefined,
        }];
    });
    if (!notas.length) throw new AppError('Nenhuma NF-e com número na viagem para informar ao CIOT.', 400);
    return notas;
}

const tipoViagemToApi: Record<string, CiotTipoViagemApi> = {
    PADRAO: 'Padrao',
    FRACIONADO: 'Fracionado',
    TAC_AGREGADO: 'TAC_Agregado',
};

export interface BuildCiotEmissionInputDeps {
    prisma?: {
        ciotEmissionJob: { findUniqueOrThrow: (...args: any[]) => Promise<any> };
        manifest: { findUniqueOrThrow: (...args: any[]) => Promise<any> };
        fiscalEmitter: Pick<typeof prisma.fiscalEmitter, 'findUnique' | 'findFirst'>;
        person?: { findFirst: (...args: any[]) => Promise<any> };
    };
    ensureIntegratorPerson?: typeof ensureEfreteIntegratorPerson;
    resolveIbgeMunicipio?: typeof requireSelectedIbge;
}

export async function buildCiotEmissionInputForJob(
    ciotEmissionJobId: string,
    deps: BuildCiotEmissionInputDeps = {},
): Promise<{
    mapperInput: CiotProviderInput;
    environment: EfreteEnvironment;
    emitter: CiotEmitter;
}> {
    const db = deps.prisma ?? prisma;
    const resolveIbge = deps.resolveIbgeMunicipio ?? requireSelectedIbge;

    const job = await db.ciotEmissionJob.findUniqueOrThrow({ where: { id: ciotEmissionJobId } });
    const manifest = await db.manifest.findUniqueOrThrow({
        where: { id: job.manifestId },
        include: {
            vehicleAssignments: manifestVehicleAssignmentsInclude,
            legs: { include: { order: { include: { demand: true, destinatarioPerson: true } } } },
            hub: { include: { person: true } },
            destHub: { include: { person: true } },
            link: { include: { person: true, ...linkVehicleInclude } },
            driver: { include: { person: true } },
            tripStops: { orderBy: { sequence: 'asc' }, include: { destHub: true } },
        },
    });

    // O contratante do CIOT é o emitente fiscal da viagem (resolvido abaixo), não a pessoa do hub:
    // um hub parceiro ou ponto de coleta sem CNPJ próprio opera viagens do emitente da transportadora.
    if (!manifest.link) throw new AppError('Manifesto sem Link (transportador) atribuído.', 400);
    const composition = resolveManifestComposition(manifest);
    const contratadoRntrc = tractionRntrc(composition, manifest.link.rntrc);
    if (!contratadoRntrc || !manifest.link.carrierType) throw new AppError('Cavalo sem RNTRC (ou Link sem tipo de transportador) — obrigatório para CIOT.', 400);
    if (!manifest.driver) throw new AppError('Manifesto sem motorista definido ("Definir Motorista") — obrigatório para CIOT.', 400);
    if (manifest.driver.active === false) throw new AppError('Motorista inativo. Selecione um motorista ativo.', 400);
    if (!manifest.driver.cnhNumber) throw new AppError('Motorista sem número de CNH cadastrado.', 400);

    const jobEmitterId = getCiotJobEmitterId(job.requestData);
    const fiscalEmitter = await resolveCiotFiscalEmitter(manifest, jobEmitterId, db.fiscalEmitter);
    if (!fiscalEmitter?.person) {
        const message = jobEmitterId || manifest.fiscalEmitterId
            ? 'FiscalEmitter selecionado no manifesto não encontrado ou sem pessoa (CNPJ).'
            : 'Hub sem FiscalEmitter ativo — obrigatório como Contratante do CIOT.';
        throw new AppError(message, 400);
    }

    const ailog = job.provider === 'AILOG';
    const efreteEnvironment = ciotOperationEnvironment(job.provider ?? 'EFRETE', fiscalEmitter, job.environment);
    const environment = normalizeEfreteEnvironment(efreteEnvironment);
    const contratanteDoc = digits(fiscalEmitter.person.document).padStart(14, '0').slice(0, 14);
    const matrizCnpj = ailog ? contratanteDoc : resolveMatrizCnpj(contratanteDoc, environment);
    const integradorPerson = matrizCnpj === contratanteDoc ? null : await (deps.ensureIntegratorPerson ?? ensureEfreteIntegratorPerson)(environment);
    const contratantePerson = ailog ? fiscalEmitter.person : resolveCiotContratante(fiscalEmitter.person, integradorPerson, environment);

    const { origin, destination } = manifestRouteCities(manifest);
    const origemMunicipio = await resolveIbge(origin.city, origin.state, origin.ibge);
    const contratanteMunicipio = await resolveIbge(contratantePerson.city, contratantePerson.state, contratantePerson.cityIbgeCode);
    if (!destination.city || !destination.state) throw new AppError('CIOT sem destino canônico: informe cidade e UF no manifesto ou em uma parada.', 400);
    const destinoMunicipio = await resolveIbge(destination.city, destination.state, destination.ibge);

    const routeCeps = resolveCiotRouteCeps({
        manifest, emitterPerson: fiscalEmitter.person, destinatario: (job.requestData as StoredCiotRequestData | null)?.destinatario,
    }, ailog);

    const linkDoc = digits(manifest.link.document);
    const driverDoc = digits(manifest.driver.document);
    const driverPhone = splitPhone(manifest.driver.phone);
    if (!driverPhone) throw new AppError('Motorista sem celular válido (DDD + número) cadastrado.', 400);

    const veiculos = composition.units.map((unit) => unit.plate);

    const tipoViagem = tipoViagemToApi[job.tipoViagem];
    const requestData = job.requestData as unknown as StoredCiotRequestData;
    if (ailog && requestData.ailogContratanteDocument !== contratanteDoc) {
        throw new AppError('O CNPJ do emitente mudou desde o enfileiramento do CIOT AILOG. Confira o emitente fiscal e tente de novo.', 400);
    }

    const mapperInput: CiotProviderInput = {
        tipoViagem,
        idOperacaoCliente: job.idOperacaoCliente,
        matrizCnpj,
        notasFiscais: ciotNotasFiscaisFromLegs(manifest.legs, tipoViagem === 'TAC_Agregado'),
        contratante: {
            nomeOuRazaoSocial: contratantePerson.legalName,
            cpfOuCnpj: digits(contratantePerson.document),
            endereco: {
                bairro: contratantePerson.neighborhood || 'Centro',
                cep: normalizeEfreteCep(contratantePerson.cep, 'Contratante do CIOT'),
                codigoMunicipio: Number(contratanteMunicipio),
                rua: contratantePerson.address || 'S/N',
                numero: normalizeEfreteAddressNumber(contratantePerson.number),
                ...(contratantePerson.complement ? { complemento: contratantePerson.complement } : {}),
            },
            ...(tipoViagem === 'TAC_Agregado' ? { rntrc: normalizeEfreteRntrc(contratantePerson === fiscalEmitter.person ? fiscalEmitter.rntrc : contratantePerson.rntrc) } : {}),
        },
        contratado: { cpfOuCnpj: linkDoc, rntrc: normalizeEfreteRntrc(contratadoRntrc) },
        motorista: { cpfOuCnpj: driverDoc, cnh: manifest.driver.cnhNumber, celular: { ddd: driverPhone.ddd, numero: driverPhone.numero } },
        codigoMunicipioOrigem: Number(origemMunicipio),
        codigoMunicipioDestino: Number(destinoMunicipio),
        ...routeCeps,
        veiculos,
        ...(tipoViagem === 'Fracionado' ? { contratantesCargaFracionada: requestData.contratantesCargaFracionada ?? [] } : {}),
        requestData: { ...requestData, composicaoVeicular: composition.traction?.wheelType === 'Cavalo' && composition.trailers.length > 0 },
        ...(ailog ? { ailog: {
            nomeContratado: manifest.link.person?.legalName ?? manifest.link.name,
            nomeMotorista: manifest.driver.person?.legalName ?? manifest.driver.name,
            veiculos: composition.units,
            origem: origin,
            destino: destination,
            inicioPrevisto: manifest.plannedDepartureAt,
        } } : {}),
    };

    const { id, efreteUser, efretePasswordEncrypted } = fiscalEmitter;
    return { mapperInput, environment, emitter: {
        id, efreteEnvironment, efreteUser, efretePasswordEncrypted,
        ...(ailog ? { ailogEnvironment: efreteEnvironment, ailogAccessKeyEncrypted: fiscalEmitter.ailogAccessKeyEncrypted } : {}),
    } };
}
