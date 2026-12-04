import React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { LegacyRecordView } from './LegacyRecordView';
import { formatLegacyValue, visibleEntries } from './legacyLabels';

describe('LegacyRecordView', () => {
    it('mostra rótulos legíveis, esconde vazios e prefere o *edt', () => {
        render(<LegacyRecordView data={{ remnom: 'ACME LTDA', desnom: '', peso_real: '12.5', valor: '1234.5', valoredt: '1.234,50', dtsolic: '03/05/2019', campo_novo: 'x' }} />);
        expect(screen.getByText('Remetente')).toBeInTheDocument();
        expect(screen.getByText('ACME LTDA')).toBeInTheDocument();
        expect(screen.queryByText('Destinatário')).not.toBeInTheDocument();
        expect(screen.getByText('Peso real (kg)')).toBeInTheDocument();
        expect(screen.getByText('Valor')).toBeInTheDocument();
        expect(screen.getByText('1.234,50')).toBeInTheDocument();
        expect(screen.queryByText('valoredt')).not.toBeInTheDocument();
        expect(screen.getByText('03/05/2019')).toBeInTheDocument();
        expect(screen.getByText('campo_novo')).toBeInTheDocument();
    });

    it('formata dinheiro só nos campos de valor e deixa datas como estão', () => {
        expect(formatLegacyValue('frete_valor', '1500.00')).toMatch(/R\$\s?1\.500,00/);
        expect(formatLegacyValue('frete_valor', '1.500,00')).toMatch(/R\$\s?1\.500,00/);
        expect(formatLegacyValue('numero', '1500')).toBe('1500');
        expect(formatLegacyValue('dt_emissao', '2019-05-03')).toBe('2019-05-03');
        expect(visibleEntries({ valor: '1', valoredt: '', x: null })).toEqual([{ key: 'valor', value: '1', formatted: false }]);
    });

    it('array de objetos vira tabela e objeto aninhado é recursivo; dados brutos em JSON', async () => {
        render(<LegacyRecordView data={{ notas: [{ pedido: '10', nomerem: 'A', ocorrencia: '' }, { pedido: '11', nomerem: 'B', ocorrencia: '' }], emissora: { nome: 'TRANSMESQUITA' } }} />);
        const table = screen.getByRole('table');
        expect(within(table).getByText('Remetente')).toBeInTheDocument();
        expect(within(table).queryByText('Ocorrência')).not.toBeInTheDocument();
        expect(within(table).getAllByRole('row')).toHaveLength(3);
        expect(screen.getByText('TRANSMESQUITA')).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Ver dados brutos' }));
        expect(screen.getByText(/"nomerem": "A"/)).toBeInTheDocument();
    });
});
