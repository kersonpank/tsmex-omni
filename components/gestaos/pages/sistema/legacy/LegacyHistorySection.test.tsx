import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { api } from '../../../../../lib/api';
import { clearResources } from '../../../lib/resource';
import { ToastProvider } from '../../../ui/overlay';
import { LegacyHistorySection } from './LegacyHistorySection';

const ok = (data: unknown) => ({ success: true, data });
const calls: Array<{ url: string; params: any }> = [];

describe('Histórico no Lonngren (ficha)', () => {
    const originalAdapter = api.defaults.adapter;
    beforeEach(() => {
        calls.length = 0;
        clearResources();
        api.defaults.adapter = async (config) => {
            const url = String(config.url ?? '').split('?')[0];
            calls.push({ url, params: config.params });
            let data: unknown = ok([]);
            if (url === '/legacy-archive/facets') data = ok([{ entity: 'pedidos', count: 12 }, { entity: 'ctes', count: 3 }]);
            else if (url === '/legacy-archive') data = ok({ total: 12, page: 1, pageSize: 30, rows: [{ id: 'r1', entity: 'pedidos', legacyKey: '5001', data: { codigo: '5001', remnom: 'ACME LTDA' }, revisions: 0, sourceFile: null, updatedAt: '' }] });
            return { data, status: 200, statusText: 'OK', headers: {}, config } as never;
        };
    });
    afterEach(() => { api.defaults.adapter = originalAdapter; });

    it('só consulta ao abrir; conta por tipo e lista o tipo escolhido com "Abrir"', async () => {
        render(<MemoryRouter><ToastProvider><LegacyHistorySection document="11.222.333/0001-81" /></ToastProvider><div id="gx-layer" /></MemoryRouter>);
        expect(calls).toHaveLength(0);
        await userEvent.click(screen.getByText('Histórico no Lonngren'));
        await userEvent.click(await screen.findByRole('button', { name: /Pedido\s*12/ }));
        expect(calls.find((c) => c.url === '/legacy-archive/facets')?.params).toEqual({ q: '11222333000181' });
        expect(await screen.findByText(/ACME LTDA/)).toBeInTheDocument();
        expect(calls.find((c) => c.url === '/legacy-archive')?.params).toMatchObject({ q: '11222333000181', entity: 'pedidos', pageSize: 30 });
        expect(screen.getByRole('button', { name: 'Abrir' })).toBeInTheDocument();
    });

    it('sem documento não mostra nada', () => {
        const { container } = render(<MemoryRouter><ToastProvider><LegacyHistorySection document={null} /></ToastProvider></MemoryRouter>);
        expect(container).toBeEmptyDOMElement();
    });
});
