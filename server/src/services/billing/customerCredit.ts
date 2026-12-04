import type { CustomerCreditStatus } from '@prisma/client';
import prisma from '../../lib/prisma.js';
import { AppError } from '../../middleware/errorHandler.js';
import { payerPersonIdOfOrder } from './invoiceableOrders.js';

/**
 * Situação de crédito do cliente, como no sistema anterior (Lonngren): quatro situações travam a emissão de
 * documento de transporte (CT-e, minuta, DC-e) para o tomador; OK e PROTEGIDO liberam. A situação é manual:
 * o Lonngren não muda sozinho para DEVEDOR, e o TSM também não.
 */
export const CREDIT_STATUS_INFO: Record<CustomerCreditStatus, { label: string; description: string; allowsEmission: boolean }> = {
    OK: { label: 'OK', description: 'Cliente liberado para transportar.', allowsEmission: true },
    PROTECTED: { label: 'Protegido', description: 'Cliente liberado para transportar mesmo que esteja devendo.', allowsEmission: true },
    BLOCKED: { label: 'Bloqueado', description: 'Emissão bloqueada por outros motivos.', allowsEmission: false },
    DEBTOR: { label: 'Devedor', description: 'Emissão bloqueada por falta de pagamento de títulos em aberto.', allowsEmission: false },
    INACTIVE: { label: 'Inativo', description: 'Emissão bloqueada por muito tempo sem transportar; precisa de nova negociação.', allowsEmission: false },
    REFUSED: { label: 'Recusado', description: 'Emissão bloqueada por falta de crédito na praça (ex.: CNPJ negativado).', allowsEmission: false },
};

interface PayerOrder {
    freightTerm: string | null;
    remetentePersonId: string | null;
    destinatarioPersonId: string | null;
    consignatarioPersonId: string | null;
}

type CreditDb = Pick<typeof prisma, 'customerTerms'>;

/** Mensagem de bloqueio para o tomador do pedido, ou `null` quando a emissão está liberada. */
export async function payerCreditBlock(order: PayerOrder, db: CreditDb = prisma): Promise<string | null> {
    const payerId = payerPersonIdOfOrder(order);
    if (!payerId) return null;
    const terms = await db.customerTerms.findUnique({
        where: { personId: payerId },
        select: { creditStatus: true, creditStatusReason: true, person: { select: { legalName: true } } },
    });
    if (!terms) return null;
    const info = CREDIT_STATUS_INFO[terms.creditStatus];
    if (info.allowsEmission) return null;
    const reason = terms.creditStatusReason?.trim();
    return `Emissão bloqueada: o tomador ${terms.person.legalName} está com situação de crédito "${info.label}". ${info.description}`
        + `${reason ? ` Motivo: ${reason}.` : ''} Para liberar, altere a situação na ficha da pessoa (Rede → Pessoas).`;
}

/** Trava a emissão (CT-e, minuta, DC-e) quando o tomador está com situação de crédito que não libera transporte. */
export async function assertPayerCreditAllowsEmission(order: PayerOrder, db: CreditDb = prisma): Promise<void> {
    const block = await payerCreditBlock(order, db);
    if (block) throw new AppError(block, 422);
}
