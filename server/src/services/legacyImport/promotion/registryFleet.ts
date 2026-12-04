import { isValidPlate, normalizePlate } from '../../vehicleUnitRules.js';
import { registryCatalogs } from './registryCatalogs.js';
import { digitsOf, field, keyOf, object, objects, personFields, pixFields, positiveInteger, registryDate, stateOf, type RegistryData, yesNo } from './registryAdapters.js';
import { ensureRegistryPerson, saveRegistryContacts, saveRegistryProfile } from './registryPeople.js';
import { documentKey, promoteRegistryRow, promoteRegistryRows, registryDocument, RegistryRejection, type RegistryWrite } from './registryWrite.js';
import type { PromotionHandler } from './types.js';

async function saveRegistryBank(
    write: RegistryWrite,
    person: Awaited<ReturnType<typeof ensureRegistryPerson>>,
    row: RegistryData,
    withPix = false,
) {
    const bankCode = digitsOf(row.banco);
    const agency = field(row, 'agencia');
    const account = field(row, 'conta');
    const type = field(row, 'tpconta')?.toUpperCase();
    const accountType = type === 'C' ? 'ContaCorrente' : type === 'P' ? 'ContaPoupanca' : undefined;
    const pix = withPix ? pixFields(row.chave_pix) : {};
    if (!(bankCode || agency || account || pix.pixKey)) return;
    const known = await write.tx.personPaymentAccount.findMany({ where: { personId: person.id }, orderBy: { createdAt: 'asc' } });
    const equalNumber = (left: string | null, right?: string) => digitsOf(left) === digitsOf(right);
    const sameBank = (item: typeof known[number]) =>
        (!!account && equalNumber(item.account, account) && equalNumber(item.agency, agency) && equalNumber(item.bankCode, bankCode)) ||
        (!account && !item.account && equalNumber(item.agency, agency) && equalNumber(item.bankCode, bankCode) && !!(agency || bankCode));
    const current = known.find((item) => pix.pixKey && item.pixKey?.toLowerCase() === pix.pixKey.toLowerCase())
        ?? known.find((item) => sameBank(item) && !(pix.pixKey && item.pixKey && item.pixKey.toLowerCase() !== pix.pixKey.toLowerCase()));
    const data = { bankCode, agency, account, accountType, ...pix, holderName: person.name, holderDocument: person.document };
    await write.save(current, data, (data) => write.tx.personPaymentAccount.create({ data: { ...data, personId: person.id, isPrimary: !known.length } }),
        (id, data) => write.tx.personPaymentAccount.update({ where: { id }, data }));
}

export const promoteDriverDetails: PromotionHandler = (ctx) => promoteRegistryRows(ctx, 'motorista_detalhe', 'motoristas_detalhe', ({ data, legacyKey }) =>
    promoteRegistryRow(ctx, 'motoristas_detalhe', legacyKey, documentKey(data.cpf, '2'), async (write) => {
        const doc = registryDocument(data.cpf, '2');
        const current = await write.tx.driver.findUnique({ where: { document: doc.document } });
        const planned = ctx.dryRun && ctx.plannedDrivers.has(doc.document);
        const phone = digitsOf(data.fonem);
        if (!current && !planned && !phone) throw new RegistryRejection('motorista novo sem telefone no legado');
        const person = await ensureRegistryPerson(write, ctx, doc, field(data, 'nome'), { mobilePhone: field(data, 'fonem') });
        if (current?.personId && current.personId !== person.id && !ctx.dryRun) throw new RegistryRejection('motorista está ligado a outra pessoa');
        const fields = {
            personId: person.id,
            name: person.name,
            phone: phone ?? current?.phone ?? '',
            cnhNumber: digitsOf(data.cnh_nr),
            cnhRegistry: digitsOf(data.cnh_reg),
            cnhState: stateOf(data.cnh_uf),
            cnhIssuedAt: registryDate(data.cnh_data),
            cnhExpiry: registryDate(data.cnh_vencto),
            cnhFirstIssuedAt: registryDate(data.cnh_prihab),
            cnhCategory: field(data, 'cnh_categ')?.toUpperCase(),
            toxicologyExpiry: registryDate(data.dttoxico),
            birthDate: registryDate(data.dt_nascimento),
            blockedReason: yesNo(data.bloqueado) ? field(data, 'motivo_bloq') ?? 'Bloqueado no sistema anterior' : undefined,
        };
        await write.save(current, fields, (data) => write.tx.driver.create({ data: { ...data, document: doc.document } }),
            (id, data) => write.tx.driver.update({ where: { id }, data }));
        await saveRegistryProfile(write, person.id, {
            birthCity: field(data, 'cid_natural'), birthState: stateOf(data.uf_natural),
            identityNumber: field(data, 'identidade'), maritalStatus: field(data, 'estado_civil'),
            pis: digitsOf(data.pis), notes: field(data, 'observacoes'),
        });
        await saveRegistryBank(write, person, data);
        await saveRegistryContacts(write, person, objects(data.contatos));
        return { key: doc.document, exists: !!current || planned, detail: fields.phone ? undefined : 'motorista sem telefone no legado' };
    }));

function rntrcOf(raw: unknown) {
    const digits = digitsOf(raw);
    return digits && /^\d{8,9}$/.test(digits) ? digits : undefined;
}

export const promoteVehicleDetails: PromotionHandler = async (ctx) => {
    const { vehicleTypes } = await registryCatalogs(ctx);
    return promoteRegistryRows(ctx, 'veiculo_detalhe', 'veiculos_detalhe', ({ data, legacyKey }) => {
        const plate = normalizePlate(field(data, 'placa') ?? legacyKey);
        return promoteRegistryRow(ctx, 'veiculos_detalhe', legacyKey, plate, async (write) => {
            if (!isValidPlate(plate)) throw new RegistryRejection('placa ausente ou inválida');
            const current = await write.tx.vehicleUnit.findUnique({ where: { plate }, include: { ownerPerson: true, rntrcHolderPerson: true } });
            const ownerData = { ...data, ...object(data.proprietario) };
            const legacyDocument = field(ownerData, 'documento', 'proprietario') ?? current?.ownerPerson?.document ?? current?.ownerDocument;
            const type = field(ownerData, 'tipodoc');
            const doc = legacyDocument ? registryDocument(legacyDocument, type) : undefined;
            const conflictingOwner = !!(doc && (
                (current?.ownerPerson && current.ownerPerson.document !== doc.document)
                || (current?.ownerDocument && digitsOf(current.ownerDocument) !== doc.document)
            ));
            const owner = doc && !conflictingOwner
                ? await ensureRegistryPerson(write, ctx, doc, field(ownerData, 'nome') ?? current?.ownerName ?? undefined, personFields(ownerData))
                : undefined;
            if (owner) {
                await saveRegistryBank(write, owner, ownerData, true);
                await saveRegistryContacts(write, owner, objects(ownerData.contatos));
            }

            const warnings: string[] = [];
            if (conflictingOwner) warnings.push('proprietário do legado diverge do cadastro no TSM');
            const aggregateRntrc = rntrcOf(data.antt_agregada);
            const directRntrc = rntrcOf(data.rntrc);
            let holderId = current?.rntrcHolderPersonId ?? undefined;
            if (!holderId && !conflictingOwner) {
                if (aggregateRntrc) {
                    const matches = await write.tx.person.findMany({ where: { rntrc: aggregateRntrc }, take: 2, select: { id: true } });
                    if (matches.length === 1) holderId = matches[0].id;
                    else warnings.push('titular do RNTRC agregado não identificado');
                } else holderId = owner?.id;
            }
            const rntrc = aggregateRntrc ?? directRntrc;
            if (holderId && rntrc && !conflictingOwner) {
                const holder = await write.tx.person.findUnique({ where: { id: holderId } });
                if (holder && !holder.rntrc) {
                    write.changed = true;
                    if (!write.dryRun) await write.tx.person.update({ where: { id: holder.id }, data: { rntrc } });
                } else if (holder?.rntrc && digitsOf(holder.rntrc) !== rntrc) warnings.push('RNTRC do legado diverge do cadastro no TSM');
            } else if (!holderId && directRntrc && !aggregateRntrc) warnings.push('titular do RNTRC não identificado');
            const legacyTypeCode = field(data, 'tipo_veiculo');
            const typeRow = vehicleTypes.get(keyOf(legacyTypeCode));
            const traction = (field(data, 'tracao_reboq') ?? field(typeRow ?? {}, 'tracao_reboq'))?.toUpperCase();
            if (!current && traction !== 'T' && traction !== 'R') throw new RegistryRejection('tipo de unidade ausente no detalhe e no catálogo');
            const capacityM3 = positiveInteger(data.m3);
            if (field(data, 'm3') && capacityM3 === undefined && !current?.capacityM3) warnings.push('capacidade em m³ fora do formato inteiro do TSM');
            const fields = {
                chassi: field(data, 'chassi')?.replace(/[^a-z0-9]/gi, '').toUpperCase(),
                renavam: digitsOf(data.renavam),
                axles: positiveInteger(data.eixos),
                tareKg: positiveInteger(data.tara),
                capacityKg: positiveInteger(data.capacidade_kgs),
                capacityM3,
                brand: field(data, 'marca'),
                model: field(data, 'modelo'),
                year: positiveInteger(data.anomod, 1951, 2099) ?? positiveInteger(data.anofab, 1951, 2099),
                color: field(data, 'cor'),
                fuelType: field(data, 'combustivel'),
                registrationCity: field(data, 'cidade_reg'),
                licensedState: stateOf(data.uf_reg),
                legacyTypeCode,
                ownerPersonId: owner?.id,
                ownerDocument: owner?.document,
                ownerName: owner?.name,
                ownerState: owner ? stateOf(ownerData.uf) : undefined,
                rntrcHolderPersonId: holderId,
            };
            await write.save(current, fields, (data) => write.tx.vehicleUnit.create({ data: { ...data, plate, role: traction === 'R' ? 'TRAILER' : 'TRACTION' } }),
                (id, data) => write.tx.vehicleUnit.update({ where: { id }, data }));
            return { key: plate, exists: !!current, detail: warnings.join(' | ') || undefined };
        });
    });
};
