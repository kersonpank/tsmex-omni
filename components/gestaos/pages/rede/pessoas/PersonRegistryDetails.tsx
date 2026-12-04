import React from 'react';
import { Link } from 'react-router-dom';
import type { CustomerTerms, Person } from '../../../../../types/index';
import { money, pct } from '../../../lib/format';
import { formatPhone } from '../../../lib/redeCadastro';
import { formatCep, formatCnpjCpf } from '../../../ui/form';
import { Kv, Pill } from '../../../ui/kit';

const creditLabels: Record<CustomerTerms['creditStatus'], string> = {
    OK: 'OK', BLOCKED: 'Bloqueado', DEBTOR: 'Devedor', INACTIVE: 'Inativo', PROTECTED: 'Protegido',
};
const activities: Record<NonNullable<CustomerTerms['activity']>, string> = {
    COMMERCE: 'Comércio', INDUSTRY: 'Indústria', NON_TAXPAYER: 'Pessoa física / não contribuinte',
    RURAL_PRODUCER: 'Produtor rural', CARRIER: 'Transportadora', ENERGY_DISTRIBUTOR: 'Distribuidor de energia elétrica',
    TELECOM_PROVIDER: 'Prestador de serviço de comunicação',
};
const addressTitles = {
    PICKUP: 'Endereço de coleta', DELIVERY: 'Endereço de entrega', BILLING: 'Endereço de cobrança', OTHER: 'Endereço adicional',
};
const bankTypes: Record<string, string> = { ContaCorrente: 'Corrente', ContaPoupanca: 'Poupança', ContaPagamento: 'Pagamento' };
const formatDate = new Intl.DateTimeFormat('pt-BR', { timeZone: 'UTC' });
const day = (value?: string | null) => value ? formatDate.format(new Date(value)) : null;
const yesNo = (value?: boolean | null) => value == null ? null : value ? 'Sim' : 'Não';

const RegistrySection: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => {
    return (
        <section className="flex flex-col gap-2">
            <h3 className="gx-h2">{title}</h3>
            <div className="gx-inset flex flex-col gap-2 p-4">{children}</div>
        </section>
    );
};

function RegistryValues({ values }: { values: Array<[string, string | null | undefined]> }) {
    return <>{values.map(([label, value]) => value ? <Kv key={label} label={label} value={value} /> : null)}</>;
}

export function PersonRegistryDetails({ person }: { person: Person }) {
    const terms = person.customerTerms;
    const seller = person.seller;
    return (
        <>
            {person.cnaes?.length ? (
                <RegistrySection title="CNAE">
                    <ul className="flex flex-col gap-2">
                        {person.cnaes.map((cnae) => (
                            <li key={cnae.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                                <span className="font-mono font-semibold">{cnae.code}</span>
                                <span>{cnae.description}</span>
                                {cnae.isPrimary ? <Pill>Principal</Pill> : null}
                            </li>
                        ))}
                    </ul>
                </RegistrySection>
            ) : null}
            {person.addresses?.map((address) => (
                <RegistrySection key={address.id} title={addressTitles[address.kind]}>
                    <RegistryValues values={[
                        ['Contato', address.contactName], ['Telefone', address.phone ? formatPhone(address.phone) || address.phone : null],
                        ['Horário', address.hours], ['Endereço', [address.address, address.number, address.complement].filter(Boolean).join(', ')],
                        ['Bairro', address.neighborhood], ['Cidade', [address.city, address.state].filter(Boolean).join('/')],
                        ['CEP', address.cep ? formatCep(address.cep) : null], ['Observações', address.notes],
                    ]} />
                </RegistrySection>
            ))}
            {terms ? (
                <RegistrySection title="Condições comerciais">
                    <Kv label="Situação de crédito" value={creditLabels[terms.creditStatus]} />
                    <RegistryValues values={[
                        ['Situação desde', day(terms.creditStatusSince)],
                        ['Pagamento', terms.paymentTermLabel || terms.paymentTermCode],
                        ['Limite de crédito', terms.creditLimit == null ? null : money(terms.creditLimit)],
                        ['Atividade', terms.activity ? activities[terms.activity] : null], ['Regime tributário', terms.taxRegime],
                        ['Vendedor', terms.seller?.person.legalName],
                        ['Comissão neste cliente', terms.sellerCommissionPercent == null ? null : pct(terms.sellerCommissionPercent, 2)],
                        ['Contribuinte de ICMS', yesNo(terms.icmsTaxpayer)], ['Fatura automática', yesNo(terms.autoInvoice)],
                        ['Agrupa documentos por fatura', yesNo(terms.groupDocsPerInvoice)], ['Exige averbação', yesNo(terms.cargoInsuranceRequired)],
                        ['Informa frete no CT-e', yesNo(terms.freightInfoOnCte)], ['Coleta habilitada', yesNo(terms.pickupEnabled)],
                        ['Primeiro movimento', day(terms.firstMovementAt)], ['Último movimento', day(terms.lastMovementAt)],
                        ['Observações do CT-e', terms.cteNotes],
                    ]} />
                </RegistrySection>
            ) : null}
            {person.linkedPersons?.length ? (
                <RegistrySection title="Pessoas vinculadas">
                    <ul className="flex flex-col gap-2">
                        {person.linkedPersons.map(({ id, linkedPerson, receivesBilling }) => (
                            <li key={id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                                <Link className="gx-royal-text underline" to={`/gestaos/rede?aba=pessoas&pessoa=${linkedPerson.id}`}>{linkedPerson.legalName}</Link>
                                <span className="gx-muted">{formatCnpjCpf(linkedPerson.document)}</span>
                                {receivesBilling ? <Pill>Recebe cobrança</Pill> : null}
                            </li>
                        ))}
                    </ul>
                </RegistrySection>
            ) : null}
            {seller ? (
                <RegistrySection title="Vendedor">
                    <Kv label="Situação" value={seller.active ? 'Ativo' : 'Inativo'} />
                    <RegistryValues values={[
                        ['Apelido', seller.nickname],
                        ['Comissão padrão', seller.defaultCommissionPercent == null ? null : pct(seller.defaultCommissionPercent, 2)],
                    ]} />
                </RegistrySection>
            ) : null}
            {person.paymentAccounts?.length ? (
                <RegistrySection title="Contas bancárias">
                    {person.paymentAccounts.map((account, index) => (
                        <div key={account.id ?? index} className="gx-hair-b flex flex-col gap-2 pb-3 last:border-b-0 last:pb-0">
                            <RegistryValues values={[
                                ['Titular', account.holderName], ['Banco', account.bankCode],
                                ['Tipo', account.accountType ? bankTypes[account.accountType] || account.accountType : null],
                                ['Agência', account.agency], ['Conta', account.account], ['Chave PIX', account.pixKey],
                            ]} />
                        </div>
                    ))}
                </RegistrySection>
            ) : null}
        </>
    );
}
