import React, { useEffect, useState } from 'react';
import { externalFiscalApi, legacyArchiveApi, type LegacyDossier, type LegacyDossierKind, type LegacyFileLite, type LegacyFiscalLink } from '../../../../../lib/api';
import { useResource } from '../../../lib/resource';
import { Button, EmptyState, Loadable, Pill, Skeleton } from '../../../ui/kit';
import { Drawer, useAction } from '../../../ui/overlay';
import { LegacyRecordView } from './LegacyRecordView';
import { entityLabel } from './legacyLabels';

export interface DossierTarget {
    kind: LegacyDossierKind;
    key: string;
}

const KIND_LABEL: Record<LegacyDossierKind, string> = { pedido: 'Pedido', viagem: 'Viagem', cte: 'CT-e' };
const MODEL_LABEL: Record<string, string> = { CTE: 'CT-e', MDFE: 'MDF-e' };

/** Ordem lógica das seções em cada tipo de dossiê; o que não está na lista vai ao fim. */
const SECTION_ORDER: Record<LegacyDossierKind, string[]> = {
    pedido: ['pedido_pessoas', 'pedido_coleta', 'pedido_evolucao', 'notas', 'notas_canceladas', 'ctes', 'pedido_imagens'],
    viagem: ['viagem_capa', 'viagem_itens', 'viagem_mdfes', 'viagem_ciot', 'viagem_financas'],
    cte: ['ctes'],
};

const isNotFound = (error: unknown) => (error as { response?: { status?: number } })?.response?.status === 404;

/** Abre a URL assinada numa nova aba (a aba é aberta antes da espera, para o navegador não bloquear). */
async function openSigned(load: () => Promise<{ data: { downloadUrl: string } }>) {
    const tab = window.open('', '_blank');
    try {
        const url = (await load()).data.downloadUrl;
        if (tab) tab.location.href = url;
        else window.open(url, '_blank');
    } catch (error) {
        tab?.close();
        throw error;
    }
}

const FiscalRow: React.FC<{ doc: LegacyFiscalLink }> = ({ doc }) => {
    const { busy, run } = useAction();
    const label = doc.minuta ? `Minuta ${doc.ref.replace(/^cte:/, '')}` : (doc.model && MODEL_LABEL[doc.model]) || doc.ref;
    const downloadXml = () =>
        run('xml', async () => {
            const blob = await externalFiscalApi.downloadXml(doc.accessKey!);
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `${doc.accessKey}.xml`;
            a.click();
            URL.revokeObjectURL(url);
        }, { success: 'XML baixado.', error: 'O XML não foi baixado.' });
    const openPdf = () =>
        run('pdf', () => openSigned(() => (doc.accessKey ? externalFiscalApi.pdfUrl(doc.accessKey) : legacyArchiveApi.fileUrl(doc.pdfFileId!))), {
            success: 'PDF aberto.',
            error: 'O PDF não foi aberto.',
        });
    return (
        <li className="gx-hair-b flex flex-col gap-1.5 py-2.5 last:border-b-0">
            <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{label}{doc.number ? ` nº ${doc.number}` : ''}</span>
                {doc.status ? <Pill tone={/cancel/i.test(doc.status) ? 'red' : 'neutral'}>{doc.status}</Pill> : null}
                {doc.issuedAt ? <span className="gx-muted text-[12.5px]">{new Date(doc.issuedAt).toLocaleDateString('pt-BR')}</span> : null}
                <span className="ml-auto flex gap-2">
                    {doc.accessKey ? <Button size="sm" loading={busy === 'xml'} onClick={() => void downloadXml()}>XML</Button> : null}
                    {doc.hasPdf && (doc.accessKey || doc.pdfFileId) ? <Button size="sm" loading={busy === 'pdf'} onClick={() => void openPdf()}>PDF</Button> : null}
                </span>
            </div>
            {doc.accessKey ? (
                <span className="gx-mono gx-muted break-all text-[12px]">{doc.accessKey}</span>
            ) : doc.minuta ? (
                <span className="gx-muted text-[12.5px]">Minuta — documento interno, sem XML fiscal</span>
            ) : (
                <span className="gx-muted text-[12.5px]">XML ainda não carregado</span>
            )}
        </li>
    );
};

/** Miniatura sob demanda: só pede a URL assinada quando o operador clica. */
const FileThumb: React.FC<{ file: LegacyFileLite }> = ({ file }) => {
    const [url, setUrl] = useState<string | null>(null);
    const { busy, run } = useAction();
    const isImage = file.mimeType.startsWith('image/') || file.kind === 'image';
    const load = async () => {
        let loaded: string | null = null;
        const ok = await run('thumb', async () => { loaded = (await legacyArchiveApi.fileUrl(file.id)).data.downloadUrl; }, { success: isImage ? 'Imagem carregada.' : 'Arquivo aberto.', error: 'O arquivo não foi carregado.' });
        if (!ok || !loaded) return;
        if (isImage) setUrl(loaded);
        else window.open(loaded, '_blank');
    };
    return (
        <li className="gx-inset flex w-40 flex-col gap-1.5 p-2">
            {url ? (
                <a href={url} target="_blank" rel="noreferrer" aria-label={`Abrir ${file.fileName} em nova aba`}>
                    <img src={url} alt={file.fileName} className="h-28 w-full rounded object-cover" />
                </a>
            ) : (
                <Button size="sm" loading={busy === 'thumb'} onClick={() => void load()} aria-label={`${isImage ? 'Ver' : 'Abrir'} ${file.fileName}`}>{isImage ? 'Ver imagem' : 'Abrir'}</Button>
            )}
            <span className="gx-muted truncate text-[11.5px]" title={file.fileName}>{file.fileName}</span>
        </li>
    );
};

const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
    <section className="flex flex-col gap-2.5">
        <h3 className="gx-h2">{title}</h3>
        {children}
    </section>
);

const recordTitle = (data: Record<string, unknown>, fallback: string) => {
    const pick = ['numero', 'codigo', 'codigo_auto', 'nfiscalid', 'manifid'].map((k) => data[k]).find((v) => v != null && v !== '');
    return pick != null ? `${fallback} ${String(pick)}` : fallback;
};

const DossierBody: React.FC<{ dossier: LegacyDossier; onOpen: (t: DossierTarget) => void }> = ({ dossier, onOpen }) => {
    const order = SECTION_ORDER[dossier.kind];
    const sections = [...dossier.sections].sort((a, b) => {
        const ia = order.indexOf(a.entity);
        const ib = order.indexOf(b.entity);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    const images = dossier.files.filter((f) => f.kind === 'image' || f.mimeType.startsWith('image/'));
    const others = dossier.files.filter((f) => !images.includes(f) && f.kind !== 'pdf');
    return (
        <div className="flex flex-col gap-6">
            {dossier.links.length > 0 ? (
                <Section title="Ligações">
                    <div className="flex flex-wrap gap-2">
                        {dossier.links.map((l) => (
                            <Button key={`${l.kind}:${l.key}`} size="sm" variant="soft" onClick={() => onOpen({ kind: l.kind, key: l.key })}>{l.label}</Button>
                        ))}
                    </div>
                </Section>
            ) : null}

            {dossier.base ? <Section title="Resumo"><LegacyRecordView data={dossier.base.data} /></Section> : null}

            {sections.filter((s) => s.entity !== 'pedido_imagens').map((s) => (
                <Section key={s.entity} title={`${entityLabel(s.entity)}${s.records.length > 1 ? ` (${s.records.length})` : ''}`}>
                    {s.records.length === 1
                        ? <LegacyRecordView data={s.records[0].data} />
                        : s.records.map((r) => (
                            <details key={r.id} className="gx-inset p-3">
                                <summary className="cursor-pointer text-[13.5px] font-semibold">{recordTitle(r.data, entityLabel(s.entity))}</summary>
                                <div className="mt-2"><LegacyRecordView data={r.data} /></div>
                            </details>
                        ))}
                </Section>
            ))}

            <Section title="Documentos fiscais">
                {dossier.fiscal.length === 0
                    ? <p className="gx-muted text-[13.5px]">Nenhum CT-e ou MDF-e ligado.</p>
                    : <ul>{dossier.fiscal.map((d) => <FiscalRow key={d.ref} doc={d} />)}</ul>}
            </Section>

            <Section title="Comprovantes">
                {images.length === 0 && others.length === 0
                    ? <p className="gx-muted text-[13.5px]">Nenhum comprovante guardado.</p>
                    : <ul className="flex flex-wrap gap-2">{[...images, ...others].map((f) => <FileThumb key={f.id} file={f} />)}</ul>}
            </Section>
        </div>
    );
};

/** Dossiê: tudo que o legado guardou sobre um pedido, viagem ou CT-e, já ligado. Os links trocam o dossiê aberto. */
export const LegacyDossierDrawer: React.FC<{ target: DossierTarget; onClose: () => void }> = ({ target, onClose }) => {
    const [stack, setStack] = useState<DossierTarget[]>([target]);
    useEffect(() => { setStack([target]); }, [target.kind, target.key]); // eslint-disable-line react-hooks/exhaustive-deps
    const current = stack[stack.length - 1] ?? target;
    const state = useResource<{ dossier: LegacyDossier | null }>(
        `legacy:dossier:${current.kind}:${current.key}`,
        async () => {
            try {
                return { dossier: (await legacyArchiveApi.dossier(current.kind, current.key)).data };
            } catch (error) {
                if (isNotFound(error)) return { dossier: null };
                throw error;
            }
        },
        { staleMs: 60_000 },
    );
    const base = state.data?.dossier?.base?.data;
    const status = base ? String(base.statuscan ?? base.status ?? '') : '';
    const date = base ? String(base.dtsolic ?? base.dt_emissao ?? base.dtsaida ?? '') : '';
    const subtitle = [date && `Data: ${date}`, base?.rota && `Rota: ${String(base.rota)}`].filter(Boolean).join(' · ') || undefined;

    return (
        <Drawer
            open
            onClose={onClose}
            width={720}
            title={`${KIND_LABEL[current.kind]} ${current.key}`}
            subtitle={subtitle}
            badge={status ? <Pill>{status}</Pill> : <Pill tone="neutral">Histórico do Lonngren</Pill>}
            footer={stack.length > 1 ? <Button onClick={() => setStack((s) => s.slice(0, -1))}>Voltar</Button> : undefined}
        >
            <Loadable
                state={state}
                skeleton={<Skeleton rows={5} />}
                isEmpty={(d) => d.dossier == null}
                empty={<EmptyState title="Não encontrado no histórico" hint="Nada do legado liga a este número." />}
            >
                {(d) => (d.dossier ? <DossierBody dossier={d.dossier} onOpen={(t) => setStack((s) => [...s, t])} /> : null)}
            </Loadable>
        </Drawer>
    );
};
