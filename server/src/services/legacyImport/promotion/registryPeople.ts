import { createHash } from 'node:crypto';
import prisma from '../../../lib/prisma.js';
import type { NotificationEvent, PersonAddressKind, Prisma } from '@prisma/client';
import { cleanContactName, extractEmails, normalizeLegacyPhone, type ResolvedDocument } from './documents.js';
import { addressFields, field, keyOf, object, objects, personFields, type RegistryData, yesNo } from './registryAdapters.js';
import { documentKey, promoteRegistryRow, promoteRegistryRows, registryDocument, RegistryRejection, type RegistryWrite } from './registryWrite.js';
import type { PromotionContext, PromotionHandler } from './types.js';

type PersonInput = Pick<Prisma.PersonUncheckedCreateInput, keyof ReturnType<typeof personFields> | 'foreign' | 'legacyRef' | 'rntrc'>;
type PersonIdentity = ResolvedDocument & { id: string; name: string; exists: boolean };

export async function ensureRegistryPerson(
    write: RegistryWrite,
    ctx: PromotionContext,
    doc: ResolvedDocument,
    name: string | undefined,
    fields: PersonInput = {},
): Promise<PersonIdentity> {
    const current = await write.tx.person.findUnique({ where: { document: doc.document } });
    const planned = ctx.dryRun && ctx.plannedPersons.has(doc.document);
    if (!current && !planned && !name) throw new RegistryRejection('pessoa sem nome no legado e sem cadastro no TSM');
    const data = { ...fields, legalName: current?.legalName || name || '', document: doc.document, documentType: doc.kind };
    // O campo nasceu no TSM com default false. A inscrição legado marca que a opção já foi importada.
    const overwrite = data.foreign === true && !current?.legacyRef ? ['foreign' as const] : [];
    const id = await write.save(current, data, (data) => write.tx.person.create({ data }),
        (id, data) => write.tx.person.update({ where: { id }, data }), overwrite);
    if (ctx.dryRun) ctx.plannedPersons.add(doc.document);
    return { ...doc, id, name: data.legalName, exists: !!current || planned };
}

interface ContactInput {
    name: string;
    email?: string;
    phone?: string;
    role?: string;
    relation?: string;
    legacyRef?: string;
    autoMail?: boolean;
}

function contactInput(data: RegistryData, fallback: string): ContactInput {
    const id = keyOf(data.cttid);
    return {
        name: cleanContactName(field(data, 'contato', 'nome', 'name')) || fallback,
        email: extractEmails(data.email)[0],
        phone: field(data, 'telefone', 'fone', 'fonem', 'phone'),
        role: field(data, 'cargo', 'role'),
        relation: field(data, 'relacao', 'relation'),
        legacyRef: id && `legado:contato:${id}`,
        autoMail: yesNo(data.auto_mail),
    };
}

const autoMailEvents: NotificationEvent[] = ['CTE_ISSUED', 'MINUTA_ISSUED', 'INVOICE_ISSUED'];
const contactSelect = { id: true, name: true, email: true, phone: true, role: true, relation: true, legacyRef: true } as const;
type KnownContact = Prisma.PersonContactGetPayload<{ select: typeof contactSelect }>;

export async function saveRegistryContacts(
    write: RegistryWrite,
    person: PersonIdentity,
    rows: RegistryData[],
    primary?: { email?: string; phone?: string; relation: string },
    importSubscriptions = false,
) {
    const inputs = rows.map((row) => contactInput(row, person.name));
    if (primary?.email || primary?.phone) inputs.push({ name: person.name, ...primary });
    if (!inputs.length) return;
    const known = await write.tx.personContact.findMany({ where: { personId: person.id }, orderBy: { createdAt: 'asc' }, select: contactSelect });
    for (const { autoMail, ...data } of inputs) {
        if (!data.name) continue;
        if (data.relation === 'principal' && known.some((contact) => contact.email?.toLowerCase() === data.email)) continue;
        const phone = normalizeLegacyPhone(data.phone) ?? data.phone;
        const current = (data.legacyRef ? known.find((contact) => contact.legacyRef === data.legacyRef) : undefined)
            ?? known.find((contact) => {
                if (data.legacyRef && contact.legacyRef) return false;
                if (data.email && contact.email) return data.email === contact.email.toLowerCase();
                if (phone && contact.phone) return phone === (normalizeLegacyPhone(contact.phone) ?? contact.phone);
                return !data.email && !data.phone && data.name.toLowerCase() === contact.name.toLowerCase() && (contact.role ?? undefined) === data.role;
            });
        const id = await write.save(current, data, (data) => write.tx.personContact.create({ data: { ...data, personId: person.id } }),
            (id, data) => write.tx.personContact.update({ where: { id }, data }));
        const contact: KnownContact = {
            id, name: current?.name || data.name, email: current?.email || data.email || null,
            phone: current?.phone || data.phone || null, role: current?.role || data.role || null,
            relation: current?.relation || data.relation || null, legacyRef: current?.legacyRef || data.legacyRef || null,
        };
        if (current) known[known.indexOf(current)] = contact;
        else known.push(contact);
        if (importSubscriptions && autoMail && data.email && contact.email?.toLowerCase() === data.email) {
            const scope = { personContactId: id, scopePersonId: person.id, channel: 'EMAIL' as const };
            const existing = await write.tx.notificationSubscription.findMany({ where: scope, select: { event: true } });
            const missing = autoMailEvents.filter((event) => !existing.some((subscription) => subscription.event === event));
            if (missing.length) {
                write.changed = true;
                if (!write.dryRun) {
                    await write.tx.notificationSubscription.createMany({ data: missing.map((event) => ({ ...scope, event, source: 'LEGADO' })), skipDuplicates: true });
                }
            }
        }
    }
}

export async function saveRegistryProfile(write: RegistryWrite, personId: string, data: Omit<Prisma.PersonIndividualProfileUncheckedCreateInput, 'personId'>) {
    if (!Object.values(data).some(Boolean)) return;
    const current = await write.tx.personIndividualProfile.findUnique({ where: { personId } });
    await write.save(current, data, (data) => write.tx.personIndividualProfile.create({ data: { ...data, personId } }),
        (id, data) => write.tx.personIndividualProfile.update({ where: { id }, data }));
}

function extraAddressKind(data: RegistryData): PersonAddressKind {
    const kind = field(data, 'tipo', 'kind', 'finalidade')?.toUpperCase();
    return yesNo(data.entrega) || kind === 'ENTREGA' || kind === 'DELIVERY' ? 'DELIVERY' : 'OTHER';
}

async function saveAddresses(write: RegistryWrite, person: PersonIdentity, personRef: string, cadastro: RegistryData) {
    const pickup = object(cadastro.fornecedor);
    const addressData = (data: RegistryData) => ({
        ...addressFields(data),
        contactName: field(data, 'contato', 'contactName'),
        phone: field(data, 'fone', 'telefone', 'phone'),
        hours: field(data, 'horcol', 'horario', 'hours'),
        notes: field(data, 'observacoes', 'obs', 'notes'),
    });
    const addresses = objects(cadastro.enderecos).map((row) => {
        const data = addressData(row);
        const addressId = field(row, 'enderecoid', 'endid', 'id') ?? createHash('sha256').update(JSON.stringify(data)).digest('hex');
        return { ...data, kind: extraAddressKind(row), legacyRef: `${personRef}:endereco:${addressId}` };
    });
    const data = addressData(pickup);
    if (data.address || data.contactName || data.phone || data.hours) {
        addresses.push({ ...data, kind: 'PICKUP', legacyRef: `${personRef}:coleta` });
    }
    const refs = new Set<string>();
    for (const data of addresses) {
        const { kind, legacyRef, ...fields } = data;
        if (refs.has(legacyRef) || !Object.values(fields).some(Boolean)) continue;
        refs.add(legacyRef);
        const current = await write.tx.personAddress.findUnique({ where: { legacyRef } })
            ?? await write.tx.personAddress.findFirst({ where: { personId: person.id, kind, legacyRef: null, ...fields } });
        if (current && current.personId !== person.id) throw new RegistryRejection('endereço legado já associado a outra pessoa');
        await write.save(current, data, (data) => write.tx.personAddress.create({ data: { ...data, personId: person.id } }),
            (id, data) => write.tx.personAddress.update({ where: { id }, data }));
    }
}

async function saveCnaes(write: RegistryWrite, personId: string, rows: RegistryData[]) {
    const codes = new Set<string>();
    for (const row of rows) {
        const code = field(row, 'codigo');
        const description = field(row, 'descricao');
        if (!code || !description || codes.has(code)) continue;
        codes.add(code);
        const current = await write.tx.personCnae.findUnique({ where: { personId_code: { personId, code } } });
        const data = { code, description, isPrimary: yesNo(row.principal) ?? false };
        await write.save(current, data, (data) => write.tx.personCnae.create({ data: { ...data, personId } }),
            (id, data) => write.tx.personCnae.update({ where: { id }, data }));
    }
}

export const promotePersonDetails: PromotionHandler = (ctx) => promoteRegistryRows(ctx, 'pessoa_detalhe', 'pessoas_detalhe', ({ data, legacyKey }) => {
    const cadastro = object(data.cadastro);
    const key = documentKey(cadastro.documento, cadastro.tipodoc);
    return promoteRegistryRow(ctx, 'pessoas_detalhe', legacyKey, key, async (write) => {
        const doc = registryDocument(cadastro.documento, cadastro.tipodoc);
        const ref = `legado:pessoa:${keyOf(cadastro.pessoaid) ?? keyOf(legacyKey) ?? legacyKey}`;
        const fields = personFields(cadastro);
        const person = await ensureRegistryPerson(write, ctx, doc, field(cadastro, 'nome'), {
            ...fields, foreign: yesNo(cadastro.internacional), legacyRef: ref,
        });
        await saveCnaes(write, person.id, objects(data.cnaes));
        await saveAddresses(write, person, ref, cadastro);
        if (doc.kind === 'CPF') await saveRegistryProfile(write, person.id, { identityNumber: field(cadastro, 'identidade') });
        await saveRegistryContacts(write, person, objects(cadastro.contatos), { email: fields.email, relation: 'principal' }, true);
        return { key: doc.document, exists: person.exists };
    });
});

/** A lista de usuários do Lonngren traz só o `pessoa` (pessoaid), sem documento: o CPF/CNPJ vem da listagem de pessoas. */
async function legacyPersonDocument(pessoaid: string | undefined): Promise<{ documento?: unknown; tipodoc?: unknown }> {
    if (!pessoaid) return {};
    const row = await prisma.legacyRecord.findFirst({ where: { entity: 'pessoas', data: { path: ['pessoaid'], equals: pessoaid } }, select: { data: true } });
    const data = object(row?.data);
    return { documento: data.documento, tipodoc: data.tipodoc };
}

export const promoteLegacyUsers: PromotionHandler = (ctx) => promoteRegistryRows(ctx, 'usuarios', 'usuarios', async ({ data, legacyKey }) => {
    const own = field(data, 'documento', 'cpf', 'cnpj', 'cpf_cnpj');
    const linked = own ? {} : await legacyPersonDocument(keyOf(data.pessoa));
    const raw = own ?? linked.documento;
    const type = own ? data.tipodoc : linked.tipodoc;
    return promoteRegistryRow(ctx, 'usuarios', legacyKey, documentKey(raw, type), async (write) => {
        const doc = registryDocument(raw, type);
        const person = await ensureRegistryPerson(write, ctx, doc, field(data, 'nome', 'name'));
        await saveRegistryContacts(write, person, [], { email: extractEmails(data.email)[0], relation: 'Usuário (legado)' });
        return { key: doc.document, exists: person.exists };
    });
});
