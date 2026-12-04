import { randomUUID } from 'node:crypto';
import { Prisma, type InvoiceStatus } from '@prisma/client';
import prisma from '../../../lib/prisma.js';
import { updateHistoryRows } from './bulkHistory.js';
import { resolveLegacyDocument } from './documents.js';
import { legacyDate, legacyNumber, loadPromotedOrders } from './historySource.js';
import { orderCode } from './orderSource.js';
import { chunk, loadLegacyRows, movementFrom, text } from './source.js';
import type { LegacySourceRow, PromotionHandler, PromotionOutcome } from './types.js';

const BATCH_SIZE = 500;
const MAX_MONEY = new Prisma.Decimal('999999999999.99');

function referenceNumber(value: string): string {
    return /^\d+$/.test(value) ? value.replace(/^0+(?=\d)/, '') : value.toUpperCase();
}

function documentNumber(data: LegacySourceRow['data'], field: string): string {
    const value = text(data, field);
    return /^0+$/.test(value) ? '' : value;
}

function legacyMoney(value: unknown): Prisma.Decimal | null {
    const number = legacyNumber(value);
    if (number == null) return null;
    const amount = new Prisma.Decimal(number).toDecimalPlaces(2);
    return amount.abs().lessThanOrEqualTo(MAX_MONEY) ? amount : null;
}

export function invoiceHistoryReferences(history: string): string[] {
    const sections = history.matchAll(/\bCTRC(?:\(s\)|s)?\s*:\s*((?:[A-Z][A-Z0-9]*\s*-\s*\d+\s*[,;/]?\s*)+)/gi);
    const references = [...sections].flatMap(([, entries]) => [...entries.matchAll(/([A-Z][A-Z0-9]*)\s*-\s*(\d+)/gi)]
        .map(([, company, number]) => `${company.toUpperCase()}-${referenceNumber(number)}`));
    return [...new Set(references)];
}

interface FreightDocument {
    orderCode: string;
    amount: Prisma.Decimal | null;
}

function addDocument(index: Map<string, FreightDocument[]>, key: string, document: FreightDocument) {
    if (!key) return;
    const existing = index.get(key);
    if (existing) existing.push(document);
    else index.set(key, [document]);
}

const invoiceColumns = ['invoiceNumber', 'accountId', 'subtotal', 'total', 'status', 'issuedAt', 'dueDate', 'paidAt', 'notes', 'createdAt'] as const;
type InvoiceData = Pick<Prisma.InvoiceCreateManyInput, 'invoiceNumber' | 'accountId' | 'status' | 'notes'> & {
    subtotal: Prisma.Decimal;
    total: Prisma.Decimal;
    issuedAt: Date;
    dueDate: Date | null;
    paidAt: Date | null;
    createdAt: Date;
};

function sameInvoiceValue(a: unknown, b: unknown): boolean {
    if (a instanceof Prisma.Decimal && b instanceof Prisma.Decimal) return a.equals(b);
    if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
    return a === b;
}

interface Title {
    row: LegacySourceRow;
    legacyRef: string;
    numberOptions: string[];
    invoice: Omit<InvoiceData, 'invoiceNumber'>;
    items: Array<Omit<Prisma.InvoiceItemCreateManyInput, 'invoiceId'> & { amount: Prisma.Decimal }>;
    detail?: string;
}

export const promoteInvoices: PromotionHandler = async (ctx) => {
    const [rawTitles, documents, people] = await Promise.all([
        loadLegacyRows('financeiro_receitas'), loadLegacyRows('ctes'), loadLegacyRows('pessoas'),
    ]);
    const outcomes: PromotionOutcome[] = [];
    const report = (row: LegacySourceRow, key: string, result: PromotionOutcome['result'], detail?: string) => {
        outcomes.push({ entity: 'faturas', legacyKey: row.legacyKey, key, result, detail });
    };
    const byDocument = new Map<string, FreightDocument[]>();
    const byReference = new Map<string, FreightDocument[]>();
    const orderCodes = new Set<string>();
    for (const { data } of documents) {
        const code = orderCode(data.pedido);
        if (!code) continue;
        orderCodes.add(code);
        const document: FreightDocument = { orderCode: code, amount: legacyMoney(data.total) };
        addDocument(byDocument, referenceNumber(documentNumber(data, 'duplicata')), document);
        const company = text(data, 'empresa').toUpperCase();
        const number = referenceNumber(text(data, 'numero'));
        if (company && number) addDocument(byReference, `${company}-${number}`, document);
    }
    const promotedOrders = await loadPromotedOrders(ctx, [...orderCodes]);

    // `pessoa` pode ser o identificador de `pessoas` ou o CPF/CNPJ da própria listagem.
    const personDocuments = new Map<string, string>();
    for (const { legacyKey, data } of people) {
        const document = resolveLegacyDocument(data.documento, data.tipodoc)?.document;
        if (document) personDocuments.set(referenceNumber(text(data, 'pessoaid') || legacyKey), document);
    }
    const getPayerDocument = (row: LegacySourceRow) => {
        const payer = text(row.data, 'pessoa');
        return personDocuments.get(referenceNumber(payer)) ?? resolveLegacyDocument(payer)?.document;
    };
    const payerDocuments = [...new Set(rawTitles.map(getPayerDocument).filter((document): document is string => Boolean(document)))];
    const companiesByDocument = new Map<string, string>();
    for (const batch of chunk(payerDocuments, BATCH_SIZE)) {
        const companies = await prisma.accountCompany.findMany({ where: { cnpj: { in: batch } }, select: { cnpj: true, accountId: true } });
        for (const company of companies) companiesByDocument.set(company.cnpj, company.accountId);
    }

    const titleCounts = new Map<string, number>();
    const inPeriod = rawTitles.flatMap((row) => {
        const ref = `legado:fatura:${row.legacyKey}`;
        const issuedAt = legacyDate(row.data.dtemis) ?? legacyDate(row.data.emissao);
        if (!issuedAt) { report(row, ref, 'rejected', 'emissão da fatura ausente ou inválida'); return []; }
        if (issuedAt < movementFrom(ctx, 'financeiro_receitas') || issuedAt >= ctx.until) { if (!ctx.incremental) report(row, ref, 'rejected', 'fatura fora do período'); return []; }
        const document = referenceNumber(documentNumber(row.data, 'documento'));
        if (document) titleCounts.set(document, (titleCounts.get(document) ?? 0) + 1);
        return [{ row, ref, issuedAt, document }];
    });

    const titles: Title[] = [];
    for (const { row, ref, issuedAt, document } of inPeriod) {
        const { data } = row;
        const history = text(data, 'historico');
        const direct = byDocument.get(document) ?? [];
        const payerDocument = getPayerDocument(row);
        const titleAccount = payerDocument ? companiesByDocument.get(payerDocument) ?? ctx.plannedAccountCompanies.get(payerDocument)?.accountId : undefined;
        const duplicatedDocument = (titleCounts.get(document) ?? 0) > 1;
        // CTRCs do histórico identificam os documentos quando a duplicata está ausente ou se repete entre títulos.
        const references = !direct.length || duplicatedDocument ? invoiceHistoryReferences(history) : [];
        const referenced = references.flatMap((reference) => byReference.get(reference) ?? []);
        const samePayer = duplicatedDocument && titleAccount ? direct.filter((cte) => promotedOrders.get(cte.orderCode)?.accountId === titleAccount) : [];
        const linked = referenced.length ? referenced : samePayer.length ? samePayer : direct;
        const itemsByOrder = new Map<string, { code: string; amount: Prisma.Decimal }>();
        const orderAccounts = new Set<string>();
        const missingOrders = new Set<string>();
        let missingAmounts = 0;
        for (const cte of new Set(linked)) {
            const order = promotedOrders.get(cte.orderCode);
            if (!order) { missingOrders.add(cte.orderCode); continue; }
            if (order.accountId) orderAccounts.add(order.accountId);
            const amount = itemsByOrder.get(order.orderId)?.amount ?? new Prisma.Decimal(0);
            itemsByOrder.set(order.orderId, { code: cte.orderCode, amount: cte.amount ? amount.plus(cte.amount) : amount });
            if (!cte.amount) missingAmounts++;
        }
        if (!itemsByOrder.size) { report(row, ref, 'rejected', 'fatura sem pedidos promovidos vinculados à duplicata ou aos CTRCs'); continue; }
        const accountId = titleAccount ?? (orderAccounts.size === 1 ? orderAccounts.values().next().value : undefined);
        if (!accountId) { report(row, ref, 'rejected', 'pagador da fatura sem conta única no TSM'); continue; }
        const total = legacyMoney(data.valor);
        if (!total || [...itemsByOrder.values()].some(({ amount }) => amount.abs().greaterThan(MAX_MONEY))) {
            report(row, ref, 'rejected', 'valor da fatura ou dos itens inválido');
            continue;
        }
        // No Lonngren `pago` repete o valor do título mesmo em aberto ou cancelado: só a data de pagamento prova a baixa.
        const settlementDate = legacyDate(data.dtpago) ?? legacyDate(data.pagamento);
        const dueDate = legacyDate(data.dtvencto) ?? legacyDate(data.vencimento);
        const cancelled = text(data, 'status').toUpperCase() === 'C' || Boolean(legacyDate(data.cancelado));
        const status: InvoiceStatus = cancelled ? 'CANCELLED'
            : settlementDate ? 'PAID'
                : dueDate && dueDate < ctx.now ? 'OVERDUE' : 'PENDING';
        const numberOptions = [...new Set([documentNumber(data, 'documento'), text(data, 'codigo') || row.legacyKey].filter(Boolean))].map((value) => `LEG-${value}`);
        const warnings = [
            missingOrders.size ? `${missingOrders.size} pedido(s) sem vínculo no recorte` : '',
            missingAmounts ? `${missingAmounts} documento(s) sem valor de frete válido` : '',
        ].filter(Boolean);
        titles.push({
            row, legacyRef: ref, numberOptions,
            invoice: {
                accountId, subtotal: total, total, status, issuedAt, createdAt: issuedAt,
                dueDate,
                paidAt: status === 'PAID' ? settlementDate : null,
                notes: history || null,
            },
            items: [...itemsByOrder].map(([orderId, { code, amount }]) => ({ orderId, amount, description: `Frete do pedido ${code}` })),
            detail: warnings.join(' | ') || undefined,
        });
    }

    const plannedNumbers = new Map<string, string>();
    for (const batch of chunk(titles.sort((a, b) => a.legacyRef.localeCompare(b.legacyRef)), BATCH_SIZE)) {
        const apply = async (tx: Prisma.TransactionClient) => {
            const batchRefs = batch.map((title) => title.legacyRef);
            // Serializa a escolha de `LEG-<documento>` ou `LEG-<código>` entre promoções concorrentes.
            if (!ctx.dryRun) {
                await tx.$queryRaw`SELECT pg_advisory_xact_lock(742302)::text AS locked`;
                // Usa o mesmo lock de linha da baixa/estorno no Financeiro ao reconciliar títulos existentes.
                await tx.$queryRaw`SELECT id FROM "Invoice" WHERE "legacyRef" IN (${Prisma.join(batchRefs)}) ORDER BY id FOR UPDATE`;
            }
            const existing = await tx.invoice.findMany({
                where: { OR: [
                    { legacyRef: { in: batchRefs } },
                    { invoiceNumber: { in: batch.flatMap((title) => title.numberOptions) } },
                ] },
                include: {
                    items: { select: { id: true, orderId: true, amount: true, description: true } },
                    receipts: { where: { reversedAt: null }, take: 1, select: { id: true } },
                },
            });
            const byRef = new Map(existing.map((invoice) => [invoice.legacyRef, invoice]));
            const numberOwners = new Map(existing.map((invoice) => [invoice.invoiceNumber, invoice.legacyRef]));
            const newInvoices: Prisma.InvoiceCreateManyInput[] = [];
            const changedInvoices: Array<InvoiceData & { id: string }> = [];
            const newItems: Prisma.InvoiceItemCreateManyInput[] = [];
            const changedItems: Array<{ id: string; amount: Prisma.Decimal; description: string }> = [];
            const removedItems: string[] = [];

            for (const title of batch) {
                const current = byRef.get(title.legacyRef);
                const settled = current && current.receipts.length > 0 ? current : null;
                if (settled && (title.invoice.accountId !== settled.accountId || !title.invoice.total.equals(settled.total) || title.invoice.status === 'CANCELLED')) {
                    report(title.row, title.legacyRef, 'rejected', 'alteração do pagador, valor ou cancelamento com recebimento ativo no TSM');
                    continue;
                }
                const available = (number: string) => {
                    const owner = plannedNumbers.get(number) ?? numberOwners.get(number);
                    return owner === undefined || owner === title.legacyRef;
                };
                const number = current && title.numberOptions.includes(current.invoiceNumber) ? current.invoiceNumber : title.numberOptions.find(available);
                if (!number) { report(title.row, title.legacyRef, 'rejected', 'numeração LEG já usada por outra fatura'); continue; }
                if (ctx.dryRun) plannedNumbers.set(number, title.legacyRef);
                numberOwners.set(number, title.legacyRef);

                const id = current?.id ?? randomUUID();
                const next = { ...title.invoice, invoiceNumber: number, ...(settled ? { status: settled.status, paidAt: settled.paidAt } : {}) };
                const invoiceChanged = current && invoiceColumns.some((column) => !sameInvoiceValue(current[column], next[column]));
                if (!current) newInvoices.push({ ...next, id, legacyRef: title.legacyRef });
                else if (invoiceChanged) changedInvoices.push({ ...next, id });

                const currentItems = new Map(current?.items.map((item) => [item.orderId, item]));
                let itemsChanged = false;
                for (const item of title.items) {
                    const old = currentItems.get(item.orderId);
                    if (!old) {
                        newItems.push({ ...item, invoiceId: id });
                        itemsChanged = true;
                    } else if (!old.amount.equals(item.amount) || old.description !== item.description) {
                        changedItems.push({ id: old.id, amount: item.amount, description: item.description });
                        itemsChanged = true;
                    }
                    currentItems.delete(item.orderId);
                }
                removedItems.push(...[...currentItems.values()].map((item) => item.id));
                const keptSettlement = settled && (settled.status !== title.invoice.status || !sameInvoiceValue(settled.paidAt, title.invoice.paidAt));
                const detail = [keptSettlement ? 'mantida a baixa registrada no TSM' : '', title.detail].filter(Boolean).join(' | ');
                report(title.row, title.legacyRef, !current ? 'created' : invoiceChanged || itemsChanged || currentItems.size ? 'updated' : 'unchanged', detail || undefined);
            }
            if (ctx.dryRun) return;
            if (newInvoices.length) await tx.invoice.createMany({ data: newInvoices });
            await updateHistoryRows(tx, 'Invoice', invoiceColumns, changedInvoices);
            for (const batch of chunk(removedItems, BATCH_SIZE)) await tx.invoiceItem.deleteMany({ where: { id: { in: batch } } });
            for (const batch of chunk(newItems, BATCH_SIZE)) await tx.invoiceItem.createMany({ data: batch });
            for (const batch of chunk(changedItems, BATCH_SIZE)) await updateHistoryRows(tx, 'InvoiceItem', ['amount', 'description'], batch);
        };
        if (ctx.dryRun) await apply(prisma);
        else await prisma.$transaction(apply, { timeout: 30_000 });
        ctx.log(`faturas: ${outcomes.length} linhas`);
    }
    return outcomes;
};
