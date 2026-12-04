import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../../../../lib/api';
import { clearResources } from '../../../lib/resource';
import { ToastProvider } from '../../../ui/overlay';
import { LegacyDossierDrawer } from './LegacyDossierDrawer';

const ok = (data: unknown) => ({ success: true, data });
const calls: Array<{ url: string }> = [];
const KEY = '35200111222333000181570010000012341000012340';

const rec = (entity: string, legacyKey: string, data: Record<string, unknown>) => ({ id: `${entity}-${legacyKey}`, entity, legacyKey, data, updatedAt: '' });

const PEDIDO = {
    kind: 'pedido', key: '5001',
    base: rec('pedidos', '5001', { codigo: '5001', status: 'Entregue', dtsolic: '03/05/2019', remnom: 'ACME LTDA', rota: 'SP-BA' }),
    sections: [
        { entity: 'ctes', records: [rec('ctes', '77', { numero: '1234', frete_valor: '1500.00' })] },
        { entity: 'pedido_pessoas', records: [rec('pedido_pessoas', '5001', { remnom: 'ACME LTDA' })] },
    ],
    fiscal: [
        { ref: 'cte:77', accessKey: KEY, model: 'CTE', number: '1234', status: 'Autorizado', issuedAt: null, hasPdf: true, pdfFileId: 'f-pdf', minuta: false },
        { ref: 'cte:78', accessKey: null, model: null, number: null, status: null, issuedAt: null, hasPdf: false, pdfFileId: null, minuta: false },
        { ref: 'cte:79', accessKey: null, model: null, number: null, status: null, issuedAt: null, hasPdf: true, pdfFileId: 'f-min', minuta: true },
    ],
    files: [{ id: 'img1', entity: 'pedido_imagens', legacyKey: 'a', ref: 'pedido:5001', kind: 'image', fileName: 'canhoto.jpg', mimeType: 'image/jpeg', size: 10 }],
    links: [{ kind: 'cte', key: '77', label: 'CT-e 1234' }],
};
const CTE = { kind: 'cte', key: '77', base: rec('ctes', '77', { numero: '1234' }), sections: [], fiscal: [], files: [], links: [{ kind: 'pedido', key: '5001', label: 'Pedido 5001' }] };

function mount() {
    return render(<MemoryRouter><ToastProvider><LegacyDossierDrawer target={{ kind: 'pedido', key: '5001' }} onClose={() => undefined} /></ToastProvider><div id="gx-layer" /></MemoryRouter>);
}

describe('Dossiê do legado', () => {
    const originalAdapter = api.defaults.adapter;
    beforeEach(() => {
        calls.length = 0;
        clearResources();
        api.defaults.adapter = async (config) => {
            const url = String(config.url ?? '').split('?')[0];
            calls.push({ url });
            if (url === '/legacy-archive/dossier/pedido/5001') return { data: ok(PEDIDO), status: 200, statusText: 'OK', headers: {}, config } as never;
            if (url === '/legacy-archive/dossier/cte/77') return { data: ok(CTE), status: 200, statusText: 'OK', headers: {}, config } as never;
            if (url.startsWith('/legacy-archive/dossier/')) return Promise.reject(Object.assign(new Error('nf'), { isAxiosError: true, response: { status: 404, data: { error: 'x' } } }));
            if (url === '/legacy-archive/files/img1/download') return { data: ok({ downloadUrl: 'https://s3/img1', expiresInSeconds: 60 }), status: 200, statusText: 'OK', headers: {}, config } as never;
            if (url.endsWith('/pdf')) return { data: ok({ downloadUrl: 'https://s3/pdf', expiresInSeconds: 60 }), status: 200, statusText: 'OK', headers: {}, config } as never;
            return { data: ok([]), status: 200, statusText: 'OK', headers: {}, config } as never;
        };
    });
    afterEach(() => { api.defaults.adapter = originalAdapter; vi.restoreAllMocks(); });

    it('mostra resumo, seções na ordem, fiscal com XML/PDF e "XML ainda não carregado"', async () => {
        mount();
        expect(await screen.findByText('Pedido 5001')).toBeInTheDocument();
        expect(screen.getAllByText('Entregue').length).toBeGreaterThan(0);
        const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
        expect(headings.indexOf('Partes do pedido')).toBeLessThan(headings.indexOf('CT-e'));
        expect(headings).toContain('Documentos fiscais');
        expect(screen.getByRole('button', { name: 'XML' })).toBeInTheDocument();
        // CT-e autorizado e minuta têm PDF
        expect(screen.getAllByRole('button', { name: 'PDF' })).toHaveLength(2);
        expect(screen.getByText('XML ainda não carregado')).toBeInTheDocument();
        expect(screen.getByText('Minuta — documento interno, sem XML fiscal')).toBeInTheDocument();
        expect(screen.getByText('Minuta 79')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Ver canhoto.jpg/ })).toBeInTheDocument();
    });

    it('PDF abre a URL assinada em nova aba', async () => {
        const tab = { location: { href: '' }, close: vi.fn() };
        vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
        mount();
        await userEvent.click((await screen.findAllByRole('button', { name: 'PDF' }))[0]);
        await waitFor(() => expect(tab.location.href).toBe('https://s3/pdf'));
        expect(calls.some((c) => c.url === `/fiscal/external-documents/${KEY}/pdf`)).toBe(true);
    });

    it('miniatura só carrega ao clicar', async () => {
        mount();
        await screen.findByText('Pedido 5001');
        expect(calls.some((c) => c.url.includes('/download'))).toBe(false);
        await userEvent.click(screen.getByRole('button', { name: /Ver canhoto.jpg/ }));
        expect(await screen.findByAltText('canhoto.jpg')).toHaveAttribute('src', 'https://s3/img1');
    });

    it('link troca o dossiê e Voltar retorna', async () => {
        mount();
        await userEvent.click(await screen.findByRole('button', { name: 'CT-e 1234' }));
        expect(await screen.findByRole('button', { name: 'Pedido 5001' })).toBeInTheDocument();
        expect(screen.getByRole('heading', { level: 2, name: /CT-e 77/ })).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Voltar' }));
        expect(await screen.findByRole('heading', { level: 2, name: /Pedido 5001/ })).toBeInTheDocument();
    });

    it('404 mostra "Não encontrado no histórico"', async () => {
        render(<MemoryRouter><ToastProvider><LegacyDossierDrawer target={{ kind: 'viagem', key: '999' }} onClose={() => undefined} /></ToastProvider><div id="gx-layer" /></MemoryRouter>);
        expect(await screen.findByText('Não encontrado no histórico')).toBeInTheDocument();
    });
});
