import type { CustomerActivity, CustomerCreditStatus } from '@prisma/client';
import { isValidCnpj, isValidCpf } from '../../documentValidation.js';
import { extractEmails, normalizeLegacyPhone } from './documents.js';

export type RegistryData = Record<string, unknown>;

export function object(value: unknown): RegistryData {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as RegistryData : {};
}

export function objects(value: unknown): RegistryData[] {
    return Array.isArray(value) ? value.map(object).filter((row) => Object.keys(row).length > 0) : [];
}

export function value(raw: unknown): string | undefined {
    if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
    const clean = String(raw).trim();
    return /^(?:0|0000-00-00|00\/00\/0000)?$/.test(clean) ? undefined : clean;
}

export function field(data: RegistryData, ...keys: string[]): string | undefined {
    return keys.map((key) => value(data[key])).find((item) => item !== undefined);
}

export function keyOf(raw: unknown): string | undefined {
    const key = value(raw);
    return key && /^\d+$/.test(key) ? key.replace(/^0+(?=\d)/, '') : key;
}

export function yesNo(raw: unknown): boolean | undefined {
    const flag = value(raw)?.toUpperCase();
    return flag === 'S' ? true : flag === 'N' ? false : undefined;
}

export function registryDate(raw: unknown): Date | undefined {
    const input = value(raw);
    if (!input) return undefined;
    const br = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(input);
    const iso = br ? `${br[3]}-${br[2]}-${br[1]}` : input;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || iso.startsWith('0000')) return undefined;
    const parsed = new Date(`${iso}T00:00:00.000Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso ? parsed : undefined;
}

const statuses: Readonly<Record<string, CustomerCreditStatus>> = {
    '0': 'BLOCKED', '1': 'OK', '2': 'INACTIVE', '3': 'REFUSED', '4': 'DEBTOR', '5': 'PROTECTED',
    BLOQUEADO: 'BLOCKED', OK: 'OK', INATIVO: 'INACTIVE', RECUSADO: 'REFUSED', DEVEDOR: 'DEBTOR', PROTEGIDO: 'PROTECTED',
};

export function creditStatus(raw: unknown, catalog?: ReadonlyMap<string, string>): CustomerCreditStatus | undefined {
    const code = String(raw ?? '').trim().replace(/^0+(?=\d)/, '');
    if (Object.hasOwn(statuses, code)) return statuses[code];
    const label = catalog?.get(code)?.toUpperCase() ?? '';
    return Object.hasOwn(statuses, label) ? statuses[label] : undefined;
}

const activityLabels: Readonly<Record<string, CustomerActivity>> = {
    COMERCIO: 'COMMERCE',
    INDUSTRIA: 'INDUSTRY',
    'PESSOA FISICA / NAO CONTRIBUINTE': 'NON_TAXPAYER',
    'PESSOA FISICA/NAO CONTRIBUINTE': 'NON_TAXPAYER',
    'NAO CONTRIBUINTE': 'NON_TAXPAYER',
    'PRODUTOR RURAL': 'RURAL_PRODUCER',
    TRANSPORTADORA: 'CARRIER',
    'DISTRIBUIDOR DE ENERGIA ELETRICA': 'ENERGY_DISTRIBUTOR',
    'PRESTADOR DE SERVICO DE COMUNICACAO': 'TELECOM_PROVIDER',
};

export function customerActivity(raw: unknown, catalog: ReadonlyMap<string, string>): CustomerActivity | undefined {
    const code = keyOf(raw);
    if (!code) return undefined;
    const label = (catalog.get(code) ?? code).normalize('NFD').replace(/\p{Diacritic}/gu, '').toUpperCase().replace(/\s+/g, ' ');
    return Object.hasOwn(activityLabels, label) ? activityLabels[label] : undefined;
}

export function paymentTerm(data: RegistryData, catalog: ReadonlyMap<string, string>) {
    const paymentTermCode = field(data, 'pagamento');
    return { paymentTermCode, paymentTermLabel: catalog.get(keyOf(paymentTermCode) ?? '') ?? field(data, 'pagtoDescr', 'pagtodescr') };
}

export function registryNumber(raw: unknown): number | undefined {
    const input = value(raw);
    if (!input || !/^[+-]?(?:\d+(?:[.,]\d+)?|\d{1,3}(?:\.\d{3})+,\d+)$/.test(input)) return undefined;
    const parsed = Number(input.includes(',') ? input.replace(/\./g, '').replace(',', '.') : input);
    return Number.isFinite(parsed) ? parsed : undefined;
}

export function decimal(raw: unknown, max: number): number | undefined {
    const number = registryNumber(raw);
    return number !== undefined && number >= 0 && number <= max ? number : undefined;
}

export function positiveInteger(raw: unknown, min = 1, max = 2_147_483_647): number | undefined {
    const number = registryNumber(raw);
    return number !== undefined && Number.isInteger(number) && number >= min && number <= max ? number : undefined;
}

export function stateOf(raw: unknown): string | undefined {
    const state = value(raw)?.toUpperCase();
    return state && /^[A-Z]{2}$/.test(state) ? state : undefined;
}

export function emailOf(raw: unknown): string | undefined {
    const email = value(raw)?.toLowerCase();
    return email && extractEmails(email)[0] === email ? email : undefined;
}

export function digitsOf(raw: unknown): string | undefined {
    return value(raw)?.replace(/\D/g, '') || undefined;
}

export function addressFields(data: RegistryData) {
    return {
        cep: digitsOf(field(data, 'cdpostal', 'cep')),
        address: field(data, 'endereco', 'logradouro', 'address'),
        number: field(data, 'numero', 'nro', 'number'),
        complement: field(data, 'complemento', 'complement'),
        neighborhood: field(data, 'endereco2', 'bairro', 'neighborhood'),
        city: field(data, 'cidade', 'city'),
        state: stateOf(field(data, 'uf', 'state')),
        cityIbgeCode: digitsOf(field(data, 'ibge', 'cityIbgeCode')),
    };
}

export function personFields(data: RegistryData) {
    return {
        ...addressFields(data),
        tradeName: field(data, 'fantasia'),
        stateRegistration: field(data, 'iestadual'),
        email: extractEmails(data.email)[0],
        phone: field(data, 'fonec', 'fonet'),
        mobilePhone: field(data, 'fonem', 'celular'),
        website: field(data, 'website'),
    };
}

export function pixFields(raw: unknown) {
    const input = value(raw);
    if (!input) return {};
    const digits = digitsOf(input) ?? '';
    const email = emailOf(input);
    if (email) return { pixKeyType: 'Email', pixKey: email };
    if (/^[\d./-]+$/.test(input) && (isValidCpf(digits) || isValidCnpj(digits))) {
        return { pixKeyType: 'CpfOuCnpj', pixKey: digits };
    }
    const phone = /^[+\d()\s.-]+$/.test(input) ? normalizeLegacyPhone(input) : null;
    if (phone?.length === 11) return { pixKeyType: 'TelefoneCelular', pixKey: `+55${phone}` };
    return { pixKeyType: 'ChaveAleatoria', pixKey: input };
}
