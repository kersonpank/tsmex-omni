import prisma from '../../../lib/prisma.js';
import type { PromotionContext, PromotionHandler, PromotionOutcome } from './types.js';
import { ensureRegistryPerson, saveRegistryContacts } from './registryPeople.js';
import { creditStatus, customerActivity, decimal, field, keyOf, object, objects, paymentTerm, personFields, registryDate, value, yesNo } from './registryAdapters.js';
import { registryCatalogs } from './registryCatalogs.js';
import { documentKey, promoteRegistryRow, promoteRegistryRows, registryDocument, RegistryRejection, type RegistryWrite } from './registryWrite.js';
import { loadLegacyRows } from './source.js';
import { extractEmails, resolveLegacyDocument, type ResolvedDocument } from './documents.js';

const sellerIds = new WeakMap<PromotionContext, Map<string, string>>();

export const promoteSellerDetails: PromotionHandler = (ctx) => promoteRegistryRows(ctx, 'vendedor_detalhe', 'vendedores_detalhe', ({ data, legacyKey }) => {
    const code = field(data, 'codven') ?? legacyKey;
    return promoteRegistryRow(ctx, 'vendedores_detalhe', legacyKey, documentKey(data.documento, data.tipodoc), async (write) => {
        const doc = registryDocument(data.documento, data.tipodoc);
        const person = await ensureRegistryPerson(write, ctx, doc, field(data, 'nome'), personFields(data));
        const current = await write.tx.seller.findUnique({ where: { personId: person.id } });
        const legacyCode = current?.legacyCode || code;
        const fields = { nickname: field(data, 'apelido'), defaultCommissionPercent: decimal(data.comissao, 999.99), active: yesNo(data.ativo) ?? true, legacyCode };
        const sellerId = await write.save(current, fields, (data) => write.tx.seller.create({ data: { ...data, personId: person.id } }),
            (id, data) => write.tx.seller.update({ where: { id }, data }));
        await saveRegistryContacts(write, person, [], { email: extractEmails(data.email)[0], phone: field(data, 'fonem'), relation: 'Vendedor (legado)' });
        if (ctx.dryRun) {
            const planned = sellerIds.get(ctx) ?? new Map<string, string>();
            planned.set(legacyCode, sellerId);
            sellerIds.set(ctx, planned);
        }
        return { key: doc.document, exists: !!current, detail: legacyCode !== code ? 'pessoa já possui outro código de vendedor legado' : undefined };
    });
});

interface CustomerIdentity { doc: ResolvedDocument; name?: string }
type CustomerIndex = ReadonlyMap<string, CustomerIdentity>;

async function customerIndex(ctx: PromotionContext): Promise<CustomerIndex> {
    const index = new Map<string, CustomerIdentity>();
    const aliases = new Map<string, CustomerIdentity | null>();
    // Clientes trazem código e documento. Pessoas fornecem pessoaid para os casos em que
    // o detalhe aponta diretamente para a pessoa. Só a simulação precisa antecipar legacyRefs.
    const sources = ctx.dryRun ? ['pessoas', 'pessoa_detalhe', 'clientes'] : ['pessoas', 'clientes'];
    for (const entity of sources) {
        for (const row of await loadLegacyRows(entity)) {
            const data = entity === 'pessoa_detalhe' ? object(row.data.cadastro) : row.data;
            const personId = keyOf(data.pessoaid);
            const key = personId ?? keyOf(field(data, 'codigo') ?? row.legacyKey);
            const doc = resolveLegacyDocument(data.documento, data.tipodoc);
            if (!key || !doc) continue;
            const identity = { doc, name: field(data, 'nome') };
            if (entity !== 'clientes' || personId) {
                if (!index.has(key)) index.set(key, identity);
            } else {
                const previous = aliases.get(key);
                aliases.set(key, previous === undefined || previous?.doc.document === doc.document ? identity : null);
            }
        }
    }
    for (const [code, identity] of aliases) {
        if (identity && !index.has(code)) index.set(code, identity);
    }
    return index;
}

async function customerIdentity(write: RegistryWrite, index: CustomerIndex, keys: Array<string | undefined>): Promise<CustomerIdentity> {
    for (const key of new Set(keys)) {
        if (!key) continue;
        const match = index.get(key);
        if (match) return match;
        const person = await write.tx.person.findUnique({ where: { legacyRef: `legado:pessoa:${key}` } });
        if (person) return { doc: registryDocument(person.document, person.documentType === 'CPF' ? '2' : '1'), name: person.legalName };
    }
    throw new RegistryRejection('cliente sem CPF/CNPJ válido nas listagens de origem');
}

export const promoteCustomerDetails: PromotionHandler = async (ctx) => {
    const hasSource = await prisma.legacyRecord.findFirst({
        where: { entity: { in: ['cliente_detalhe', 'cliente_vinculos'] } }, select: { id: true },
    });
    if (!hasSource) return [];
    const [index, catalog] = await Promise.all([customerIndex(ctx), registryCatalogs(ctx)]);
    const details = await promoteRegistryRows(ctx, 'cliente_detalhe', 'clientes_detalhe', async ({ data, legacyKey }) => {
        const code = keyOf(data.codigo) ?? keyOf(legacyKey);
        const ediConfigured = Object.entries(data).some(([name, raw]) => /^(?:edi_.*(?:servidor|host)|ftp_(?:servidor|host)|servidor)$/i.test(name) && Boolean(value(raw)));
        const outcome = await promoteRegistryRow(ctx, 'clientes_detalhe', legacyKey, code ?? legacyKey, async (write) => {
            const identity = data.documento !== undefined
                ? { doc: registryDocument(data.documento, data.tipodoc), name: field(data, 'nome') }
                : await customerIdentity(write, index, [keyOf(data.pessoa), code, keyOf(legacyKey)]);
            const person = await ensureRegistryPerson(write, ctx, identity.doc, field(data, 'nome') ?? identity.name);
            const current = await write.tx.customerTerms.findUnique({ where: { personId: person.id } });
            const company = await write.tx.accountCompany.findUnique({ where: { cnpj: person.document }, select: { accountId: true } });
            const sellerCode = field(data, 'vendedor');
            const seller = sellerCode && await write.tx.seller.findUnique({ where: { legacyCode: sellerCode }, select: { id: true } });
            const sellerId = seller ? seller.id : sellerCode ? sellerIds.get(ctx)?.get(sellerCode) : undefined;
            const status = creditStatus(data.situacao, catalog.status);
            const activity = customerActivity(data.atividade, catalog.activity);
            const warnings: string[] = [];
            if (!status && String(data.situacao ?? '').trim()) warnings.push('situação de crédito sem correspondência');
            if (!activity && field(data, 'atividade')) warnings.push('atividade sem correspondência no catálogo');
            if (sellerCode && !sellerId && !current?.sellerId) warnings.push('vendedor legado ainda sem correspondência');
            const fields = {
                accountId: company?.accountId ?? ctx.plannedAccountCompanies.get(person.document)?.accountId,
                sellerId,
                sellerCommissionPercent: decimal(data.comissaoCorr ?? data.comissaocorr, 999.99),
                ...paymentTerm(data, catalog.payment),
                creditLimit: decimal(data.limite_cred, 999_999_999_999.99),
                creditStatus: status,
                creditStatusSince: registryDate(data.data_situacao),
                creditStatusReason: status && status !== 'OK' && status !== 'PROTECTED' ? 'Situação trazida do sistema anterior (Lonngren)' : undefined,
                activity,
                taxRegime: field(data, 'regime_trib'),
                icmsTaxpayer: yesNo(data.icms),
                autoInvoice: yesNo(data.fatura_auto),
                groupDocsPerInvoice: yesNo(data.agrupar_ctes_dup),
                cargoInsuranceRequired: yesNo(data.averba),
                freightInfoOnCte: yesNo(data.frete_info),
                pickupEnabled: yesNo(data.coletar),
                cteNotes: field(data, 'obs_cte'),
                firstMovementAt: registryDate(data.primov),
                lastMovementAt: registryDate(data.ultmov),
                legacyRef: `legado:cliente:${code ?? legacyKey}`,
            };
            await write.save(current, fields, (data) => write.tx.customerTerms.create({ data: { ...data, personId: person.id } }),
                (id, data) => write.tx.customerTerms.update({ where: { id }, data }));
            return { key: person.document, exists: !!current, detail: warnings.join(' | ') || undefined };
        });
        return { ...outcome, ediConfigured };
    });

    const links: PromotionOutcome[] = [];
    for (const { data, legacyKey } of await loadLegacyRows('cliente_vinculos', ctx.incremental?.changedSince)) {
        const items = objects(data.items);
        if (!items.length && Array.isArray(data.items)) {
            links.push({ entity: 'clientes_detalhe', legacyKey: `vinculos:${legacyKey}`, key: legacyKey, result: 'unchanged', detail: 'nenhuma pessoa vinculada' });
            continue;
        }
        for (const [position, row] of (items.length ? items : [data]).entries()) {
            links.push(await promoteRegistryRow(ctx, 'clientes_detalhe', `vinculos:${legacyKey}:${position + 1}`, documentKey(row.documento, row.tipodoc), async (write) => {
                const linkedDocument = registryDocument(row.documento, row.tipodoc);
                const identity = await customerIdentity(write, index, [keyOf(legacyKey)]);
                if (linkedDocument.document === identity.doc.document) throw new RegistryRejection('vínculo aponta para o próprio cliente');
                const customer = await ensureRegistryPerson(write, ctx, identity.doc, identity.name);
                const linked = await ensureRegistryPerson(write, ctx, linkedDocument, field(row, 'nome'), personFields(row));
                const pair = { customerPersonId: customer.id, linkedPersonId: linked.id };
                const current = await write.tx.customerLinkedPerson.findUnique({ where: { customerPersonId_linkedPersonId: pair } });
                const data = { receivesBilling: yesNo(row.cobranca) ?? false };
                await write.save(current, data, (data) => write.tx.customerLinkedPerson.create({ data: { ...pair, ...data } }),
                    (id, data) => write.tx.customerLinkedPerson.update({ where: { id }, data }));
                await saveRegistryContacts(write, linked, objects(row.contatos));
                return { key: linked.document, exists: !!current };
            }));
        }
    }
    return [...details, ...links];
};
