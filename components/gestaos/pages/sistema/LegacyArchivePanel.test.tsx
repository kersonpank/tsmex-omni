import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { api } from '../../../../lib/api';
import { clearResources } from '../../lib/resource';
import { ToastProvider } from '../../ui/overlay';
import { LegacyArchivePanel } from './LegacyArchivePanel';

const ok = (data: unknown) => ({ success: true, data });
const calls: Array<{ method: string; url: string; data: any; params: any }> = [];

describe('Histórico do legado', () => {
    let cutover: { at: string | null; by: string | null };
    const originalAdapter = api.defaults.adapter;
    beforeEach(() => {
        calls.length = 0;
        cutover = { at: null, by: null };
        clearResources();
        api.defaults.adapter = async (config) => {
            const url = String(config.url ?? '').split('?')[0];
            calls.push({ method: String(config.method), url, data: config.data ? JSON.parse(String(config.data)) : undefined, params: config.params });
            let data: unknown = ok([]);
            if (url === '/legacy-archive/summary') data = ok([{ entity: 'pedidos', count: 1200, lastImportAt: new Date().toISOString() }]);
            else if (url === '/legacy-archive/sync-runs') data = ok({
                scheduleActive: true,
                runs: [{
                    id: 'sync-1', tier: 'HOURLY', trigger: 'schedule', startedAt: '2026-12-04T18:07:00Z', finishedAt: '2026-12-04T18:08:00Z',
                    status: 'SUCCEEDED', requests: 40, filesChanged: 8, archive: {}, error: null,
                    promotion: { minutas: { created: 4, updated: 2, unchanged: 0, rejected: 1 } },
                }],
            });
            else if (url === '/legacy-archive/cutover') {
                if (config.method === 'put') cutover = { at: JSON.parse(String(config.data)).at, by: 'Operadora Teste' };
                if (config.method === 'delete') cutover = { at: null, by: null };
                data = ok(cutover);
            }
            else if (url === '/legacy-archive') data = ok({ total: 1, page: 1, pageSize: 30, rows: [{ id: 'r1', entity: 'pedidos', legacyKey: '5001', data: { codigo: '5001', remnom: 'TRANSPORTES SÃO JOÃO' }, revisions: 2, sourceFile: 'p.json', updatedAt: '' }] });
            else if (url === '/legacy-archive/import') data = ok({ entity: 'titulos', keyColumn: 'numero', created: 2, updated: 0, unchanged: 0, total: 2 });
            return { data, status: 200, statusText: 'OK', headers: {}, config } as never;
        };
    });
    afterEach(() => { api.defaults.adapter = originalAdapter; });

    it('mostra o resumo, busca e abre o registro', async () => {
        render(<MemoryRouter><ToastProvider><LegacyArchivePanel /></ToastProvider><div id="gx-layer" /></MemoryRouter>);
        await userEvent.click(await screen.findByText('pedidos · 1200'));
        expect(await screen.findByText(/TRANSPORTES SÃO JOÃO/)).toBeInTheDocument();
        expect(screen.getByText('2 alteração(ões)')).toBeInTheDocument();
        expect(calls.find((c) => c.url === '/legacy-archive')?.params).toMatchObject({ entity: 'pedidos' });
        await userEvent.click(screen.getByRole('button', { name: /pedidos 5001/ }));
        // detalhe legível: rótulo do campo em vez do JSON cru
        expect(screen.getByText('Remetente')).toBeInTheDocument();
        expect(screen.getAllByText(/TRANSPORTES SÃO JOÃO/).length).toBeGreaterThan(1);
        expect(screen.getByRole('button', { name: 'Abrir' })).toBeInTheDocument();
    });

    it('importa um arquivo com o tipo informado', async () => {
        render(<MemoryRouter><ToastProvider><LegacyArchivePanel /></ToastProvider><div id="gx-layer" /></MemoryRouter>);
        await userEvent.type(screen.getByPlaceholderText('ex.: titulos'), 'titulos');
        await userEvent.upload(screen.getByLabelText('Arquivo do legado'), new File(['numero;situacao\nT1;aberto\nT2;pago\n'], 't.csv', { type: 'text/csv' }));
        await waitFor(() => expect(calls.find((c) => c.url === '/legacy-archive/import')).toBeTruthy());
        expect(calls.find((c) => c.url === '/legacy-archive/import')?.data).toMatchObject({ entity: 'titulos', fileName: 't.csv' });
        expect(await screen.findByText(/2 novas/)).toBeInTheDocument();
    });
    it('mostra as minutas da rodada e confirma o registro e o desfazimento da virada', async () => {
        render(<MemoryRouter><ToastProvider><LegacyArchivePanel /></ToastProvider><div id="gx-layer" /></MemoryRouter>);
        expect(await screen.findByText('Agendamento ativo')).toBeInTheDocument();
        expect(screen.getByText('Minutas')).toBeInTheDocument();
        expect(screen.getByText('4 novos · 2 atualizados')).toBeInTheDocument();
        expect(screen.getByText('1 recusa')).toBeInTheDocument();
        await userEvent.click(await screen.findByRole('button', { name: 'Registrar virada' }));
        expect(screen.getByRole('button', { name: 'Confirmar' })).toBeDisabled();
        await userEvent.type(screen.getByLabelText('Confirmação da virada'), 'REGISTRAR VIRADA');
        await userEvent.click(screen.getByRole('button', { name: 'Confirmar' }));
        expect(await screen.findByText(/Virada em .+ por Operadora Teste/)).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Desfazer virada' }));
        await userEvent.type(screen.getByLabelText('Confirmação da virada'), 'DESFAZER VIRADA');
        await userEvent.click(screen.getByRole('button', { name: 'Confirmar' }));
        expect(await screen.findByText('Coexistência (Lonngren ainda emite)')).toBeInTheDocument();
        expect(calls.filter((call) => call.url === '/legacy-archive/cutover' && call.method !== 'get').map((call) => call.method)).toEqual(['put', 'delete']);
    });

});
