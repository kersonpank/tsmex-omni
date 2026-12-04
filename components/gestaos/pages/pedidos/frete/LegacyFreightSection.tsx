import React from 'react';
import { externalFiscalApi, legacyArchiveApi, ordersFreightApi } from '../../../../../lib/api';
import type { OrderFreightCalculation } from '../../../../../types/index';
import { documentStatusView } from '../../../../os/lib/freight';
import { money } from '../../../lib/format';
import { documentTone } from '../../../lib/freteDoc';
import { useResource } from '../../../lib/resource';
import { Button, ErrorState, Pill, Skeleton } from '../../../ui/kit';
import { useAction } from '../../../ui/overlay';

const LegacyDocument: React.FC<{ calc: OrderFreightCalculation }> = ({ calc }) => {
    const { busy, run } = useAction();
    const number = calc.cteNumber ?? calc.minutaNumber ?? null;
    const view = calc.status === 'CALCULATED'
        ? { tone: 'none' as const, label: `CT-e${number ? ` nº ${number}` : ''} histórico` }
        : documentStatusView({ ...calc, number, statusReason: calc.cteStatusReason ?? null });
    const accessKey = calc.cteAccessKey;
    const pdfFileId = calc.legacyPdfFileId;

    const downloadXml = (key: string) => run('xml', async () => {
        const url = URL.createObjectURL(await externalFiscalApi.downloadXml(key));
        const link = document.createElement('a');
        link.href = url;
        link.download = `${key}.xml`;
        link.click();
        URL.revokeObjectURL(url);
    }, { success: 'XML baixado.', error: 'O XML não foi baixado.' });

    const openPdf = (id: string) => run('pdf', async () => {
        const tab = window.open('', '_blank');
        if (tab) tab.opener = null;
        try {
            const response = accessKey ? await externalFiscalApi.pdfUrl(accessKey) : await legacyArchiveApi.fileUrl(id);
            if (tab) tab.location.href = response.data.downloadUrl;
            else window.open(response.data.downloadUrl, '_blank', 'noopener');
        } catch (error) {
            tab?.close();
            throw error;
        }
    }, { success: 'PDF aberto.', error: 'O PDF não foi aberto.' });

    return (
        <article className="gx-inset px-4 py-3.5" aria-label={view.label}>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <Pill tone={documentTone(view.tone)} dot>{view.label}</Pill>
                <span className="gx-num text-[15px]">{money(calc.freightTotal)}</span>
            </div>
            {calc.cteStatusReason ? <p className="gx-muted mt-1 text-[13px]">{calc.cteStatusReason}</p> : null}
            {accessKey || pdfFileId ? (
                <div className="mt-2 flex flex-wrap gap-2">
                    {accessKey ? <Button size="sm" loading={busy === 'xml'} disabled={busy !== null} onClick={() => void downloadXml(accessKey)}>XML</Button> : null}
                    {pdfFileId ? <Button size="sm" loading={busy === 'pdf'} disabled={busy !== null} onClick={() => void openPdf(pdfFileId)}>PDF</Button> : null}
                </div>
            ) : null}
        </article>
    );
};

export const LegacyFreightSection = ({ orderId }: { orderId: string }) => {
    const archive = useResource(`frete:legado:${orderId}`, async () => {
        const { data } = await ordersFreightApi.list(orderId);
        return data.filter((calc) => calc.legacyRef);
    });
    return (
        <section className="flex flex-col gap-3" aria-label="Documento do frete">
            <h3 className="gx-h2">Documento do frete</h3>
            {archive.loading ? <Skeleton rows={2} /> : archive.error ? (
                <ErrorState message={archive.error} onRetry={() => void archive.reload()} />
            ) : archive.data?.length ? (
                archive.data.map((calc) => <LegacyDocument key={calc.id} calc={calc} />)
            ) : <p className="gx-muted text-[13px]">Sem documento de frete no histórico.</p>}
        </section>
    );
};
