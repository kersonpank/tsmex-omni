import React from 'react';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import type { Person, PersonContact } from '../../../../../types/index';
import { ContactDetails } from './PersonContacts';
import { PersonRegistryDetails } from './PersonRegistryDetails';

describe('Cadastro completo da pessoa na Rede', () => {
    it('mostra cargo e somente eventos ativos por e-mail', () => {
        const contact: PersonContact = {
            id: 'contato', personId: 'pessoa', name: 'Ana', role: 'Financeiro', email: 'ana@example.com',
            subscriptions: [
                { id: '1', scopePersonId: 'pessoa', event: 'CTE_ISSUED', channel: 'EMAIL', active: true, source: 'LEGADO' },
                { id: '2', scopePersonId: 'pessoa', event: 'INVOICE_ISSUED', channel: 'EMAIL', active: false, source: 'MANUAL' },
                { id: '3', scopePersonId: 'pessoa', event: 'ORDER_DELIVERED', channel: 'SMS', active: true, source: 'MANUAL' },
            ],
        };
        render(<ContactDetails contact={contact} />);
        expect(screen.getByText(/Financeiro/)).toBeInTheDocument();
        expect(screen.getByText('Recebe por e-mail: CT-e')).toBeInTheDocument();
        expect(screen.queryByText(/fatura|entrega/)).not.toBeInTheDocument();
    });

    it('mostra CNAE, coleta, condições, vendedor, vínculo e banco usando a ficha da pessoa', () => {
        const person: Person = {
            id: 'pessoa', documentType: 'CNPJ', document: '12345678000100', legalName: 'Empresa teste', createdAt: '', updatedAt: '',
            cnaes: [{ id: 'cnae', code: '4930202', description: 'Transporte rodoviário', isPrimary: true }],
            addresses: [{ id: 'endereco', kind: 'PICKUP', address: 'Rua da coleta', hours: '08h às 12h' }],
            seller: { id: 'vendedor', nickname: 'Vendas', active: true, defaultCommissionPercent: '4.5' },
            customerTerms: { creditStatus: 'DEBTOR', paymentTermLabel: 'A PRAZO 30 DIAS', autoInvoice: true, groupDocsPerInvoice: false },
            linkedPersons: [{ id: 'vinculo', receivesBilling: true, linkedPerson: { id: 'filial', document: '12345678000200', legalName: 'Filial teste' } }],
            paymentAccounts: [{ id: 'conta', bankCode: '001', accountType: 'ContaPoupanca', pixKey: 'pix@example.com' }],
        };
        render(<MemoryRouter><PersonRegistryDetails person={person} /></MemoryRouter>);
        for (const heading of ['CNAE', 'Endereço de coleta', 'Condições comerciais', 'Vendedor', 'Pessoas vinculadas', 'Contas bancárias']) {
            expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument();
        }
        expect(screen.getByText('08h às 12h')).toBeInTheDocument();
        expect(screen.getByText('A PRAZO 30 DIAS')).toBeInTheDocument();
        expect(screen.getByText('Devedor')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Filial teste' })).toHaveAttribute('href', '/gestaos/rede?aba=pessoas&pessoa=filial');
        expect(screen.getByText('Poupança')).toBeInTheDocument();
        expect(screen.getByText('pix@example.com')).toBeInTheDocument();
    });
});
