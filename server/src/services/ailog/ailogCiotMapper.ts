import { AppError } from '../../middleware/errorHandler.js';
import type { CiotMapperInput, CiotPagamentoInfo } from '../efrete/efreteCiotMapper.js';
import { digits, normalizeEfreteRntrc } from '../efrete/efreteUtil.js';
import type { VehicleUnitLike } from '../vehicleUnitRules.js';

export interface AilogCiotDetails {
    nomeContratado?: string | null;
    nomeMotorista?: string | null;
    veiculos: VehicleUnitLike[];
    origem: Cidade;
    destino: Cidade;
    inicioPrevisto?: Date | string | null;
}

type Cidade = { city?: string | null; state?: string | null };

const tiposOperacao = {
    Padrao: 'CARGA_LOTACAO',
    Fracionado: 'CARGA_FRACIONADA',
    TAC_Agregado: 'TAC_AGREGADO',
} as const;
const tiposCarga = [
    'GRANEL_SOLIDO', 'GRANEL_LIQUIDO', 'FRIGORIFICADA_OU_AQUECIDA', 'CONTEINERIZADA',
    'CARGA_GERAL', 'NEOGRANEL', 'PERIGOSA_GRANEL_SOLIDO', 'PERIGOSA_GRANEL_LIQUIDO',
    'PERIGOSA_FRIGORIFICADA_OU_AQUECIDA', 'PERIGOSA_CONTEINERIZADA', 'PERIGOSA_CARGA_GERAL',
    'CARGA_GRANEL_PRESSURIZADA',
] as const;
const tiposConta = {
    ContaCorrente: 'CONTA_CORRENTE',
    ContaPoupanca: 'CONTA_POUPANCA',
    ContaPagamento: 'CONTA_DE_PAGAMENTO',
} as const;
const formatoData = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
});

function dataAilog(value: Date | string | null | undefined, label: string) {
    const date = value && new Date(value);
    if (!date || !Number.isFinite(date.getTime())) throw new AppError(`Informe ${label} para o CIOT AILOG.`, 400);
    return formatoData.format(date);
}

export function mapAilogPayment(payment: CiotPagamentoInfo) {
    if (payment.tipoPagamento === 'eFRETE') {
        throw new AppError('CIOT AILOG exige pagamento por PIX ou conta bancária. Revise o tipo de pagamento na Carta Frete.', 400);
    }
    const common = {
        documentoCreditado: digits(payment.cpfCnpjCreditado),
        formaPagamento: payment.indicadorPagamento === 'Avista' ? 'A_VISTA' : 'PARCELADO',
        numeroParcela: payment.numeroParcela,
        dataVencimentoParcela: dataAilog(payment.dataLiberacao, 'o vencimento da parcela'),
        valorParcela: payment.valor,
    };
    if (payment.pix?.valorChave) {
        return { ...common, tipoPagamento: 'PIX', chavePix: payment.pix.valorChave, identificadorPix: payment.pix.identificadorPix };
    }
    const bank = payment.informacoesBancarias;
    const tipoPagamento = bank && tiposConta[bank.tipoConta as keyof typeof tiposConta];
    if (!bank?.instituicaoBancaria || !bank.agencia || !bank.conta || !tipoPagamento) {
        throw new AppError('Informe banco, tipo de conta, agência e conta ou uma chave PIX para o CIOT AILOG.', 400);
    }
    return {
        ...common, tipoPagamento, codigoInstituicaoFinanceira: bank.instituicaoBancaria,
        numeroAgencia: bank.agencia, numeroConta: bank.conta,
    };
}

function ponto(ibge: number, cidade: Cidade, cep?: string) {
    return { cep, cidade: { codigoIbge: String(ibge), cidade: cidade.city || undefined, uf: cidade.state || undefined } };
}

export function buildAilogCiotPayload(input: CiotMapperInput, details: AilogCiotDetails) {
    const rd = input.requestData;
    const tac = input.tipoViagem === 'TAC_Agregado';
    const inicio = rd.dataInicioViagem ?? (tac ? details.inicioPrevisto : undefined);
    const dataInicio = dataAilog(inicio, 'a data de início da viagem');
    const dataFim = dataAilog(rd.dataFimViagem, 'a data de fim da viagem');
    if (new Date(rd.dataFimViagem).getTime() < new Date(inicio!).getTime()) {
        throw new AppError('A data de fim do CIOT AILOG deve ser igual ou posterior ao início da viagem.', 400);
    }
    const codigoTipoCarga = rd.codigoTipoCarga && tiposCarga[rd.codigoTipoCarga - 1];
    if (!tac && !codigoTipoCarga) throw new AppError('Informe o tipo de carga para o CIOT AILOG.', 400);
    if (!details.veiculos.length) throw new AppError('Informe a composição veicular para o CIOT AILOG.', 400);
    return {
        idViagemCliente: input.idOperacaoCliente,
        tipoOperacao: tiposOperacao[input.tipoViagem],
        dataInicio,
        dataFim,
        contratado: { documento: input.contratado.cpfOuCnpj, rntrc: input.contratado.rntrc, nome: details.nomeContratado || undefined },
        contratante: { documento: input.contratante.cpfOuCnpj, rntrc: input.contratante.rntrc, nome: input.contratante.nomeOuRazaoSocial },
        destinatario: { documento: rd.destinatario.cpfOuCnpj, nome: rd.destinatario.nomeOuRazaoSocial },
        motorista: { documento: input.motorista.cpfOuCnpj, nome: details.nomeMotorista || undefined },
        veiculos: details.veiculos.map((unit) => {
            if (typeof unit.axles !== 'number' || !Number.isInteger(unit.axles) || unit.axles < 1) {
                throw new AppError(`Informe o número de eixos da placa ${unit.plate} para o CIOT AILOG.`, 400);
            }
            const rntrc = unit.rntrcHolder?.rntrc ?? unit.rntrc;
            return { placa: unit.plate, numeroEixos: unit.axles, rntrc: rntrc ? normalizeEfreteRntrc(rntrc) : undefined };
        }),
        valorFrete: rd.valores.totalViagem,
        parcelasPagamento: rd.pagamentos.map(mapAilogPayment),
        ...(!tac ? {
            carga: {
                codigoNatureza: rd.codigoNcmNaturezaCarga,
                codigoTipoCarga,
                peso: rd.pesoCarga,
                ...(input.tipoViagem === 'Fracionado' ? {
                    contratantesCargaFracionada: input.contratantesCargaFracionada?.map((documento) => ({ documento })),
                } : {}),
            },
            indicadorOperacional: {
                composicaoVeicular: rd.composicaoVeicular,
                retornoVazio: rd.retornoVazio,
                veiculoAltoDesempenho: rd.altoDesempenho,
            },
            viagens: [{
                origem: ponto(input.codigoMunicipioOrigem, details.origem, input.cepOrigem),
                destino: ponto(input.codigoMunicipioDestino, details.destino, input.cepDestino),
                distanciaPercorrida: Math.round(rd.distanciaPercorrida),
                quantidade: 1,
            }],
        } : {}),
    };
}
