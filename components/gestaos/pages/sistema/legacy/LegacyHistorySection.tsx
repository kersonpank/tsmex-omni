import React, { useState } from 'react';
import { legacyArchiveApi, type LegacyArchiveRow } from '../../../../../lib/api';
import { useResource } from '../../../lib/resource';
import { Button, Chip, EmptyState, Loadable, Skeleton } from '../../../ui/kit';
import { LegacyDossierDrawer, type DossierTarget } from './LegacyDossierDrawer';
import { DOSSIER_ENTITIES, entityLabel, summarizeLegacy } from './legacyLabels';

const PAGE = 30;

/** Lista de registros de um tipo, com o resumo legível e "Abrir" para pedido, viagem e CT-e. */
const Records: React.FC<{ q: string; entity: string; onOpen: (t: DossierTarget) => void }> = ({ q, entity, onOpen }) => {
    const state = useResource(
        `legacy:history:rows:${q}:${entity}`,
        async () => (await legacyArchiveApi.search({ q, entity, pageSize: PAGE })).data,
        { staleMs: 30_000 },
    );
    return (
        <Loadable state={state} skeleton={<Skeleton rows={3} />} isEmpty={(d) => d.rows.length === 0} empty={<EmptyState title="Nenhum registro." />}>
            {(d) => (
                <>
                    <p className="gx-muted mb-1 text-[12.5px]">{d.total} registro(s){d.total > d.rows.length ? `, mostrando ${d.rows.length}` : ''}.</p>
                    <ul>
                        {d.rows.map((r: LegacyArchiveRow) => {
                            const kind = DOSSIER_ENTITIES[r.entity];
                            return (
                                <li key={r.id} className="gx-hair-b flex items-start gap-3 py-2.5 last:border-b-0">
                                    <div className="min-w-0 flex-1">
                                        <span className="font-semibold">{entityLabel(r.entity)} {r.legacyKey.startsWith('h:') ? '' : r.legacyKey}</span>
                                        <span className="gx-muted block text-[12.5px]">{summarizeLegacy(r.data)}</span>
                                    </div>
                                    {kind ? <Button size="sm" onClick={() => onOpen({ kind, key: r.legacyKey })}>Abrir</Button> : null}
                                </li>
                            );
                        })}
                    </ul>
                </>
            )}
        </Loadable>
    );
};

/**
 * "Histórico no Lonngren" da ficha de cliente ou pessoa: recolhido, só consulta o legado ao abrir.
 * Conta registros por tipo pelo documento (só dígitos) e lista o tipo escolhido.
 */
export const LegacyHistorySection: React.FC<{ document: string | null | undefined }> = ({ document: doc }) => {
    const digits = (doc ?? '').replace(/\D/g, '');
    const [opened, setOpened] = useState(false);
    const [entity, setEntity] = useState<string | null>(null);
    const [dossier, setDossier] = useState<DossierTarget | null>(null);
    const facets = useResource(
        opened && digits.length >= 2 ? `legacy:history:facets:${digits}` : null,
        async () => (await legacyArchiveApi.facets(digits)).data ?? [],
        { staleMs: 60_000 },
    );
    if (digits.length < 2) return null;
    return (
        <section>
            <details onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open) setOpened(true); }}>
                <summary className="gx-h2 cursor-pointer">Histórico no Lonngren</summary>
                <div className="mt-3 flex flex-col gap-3">
                    {opened ? (
                        <Loadable state={facets} skeleton={<Skeleton rows={2} />} isEmpty={(d) => d.length === 0} empty={<EmptyState title="Nada no histórico do Lonngren." hint="Nenhum registro importado cita este documento." />}>
                            {(list) => (
                                <>
                                    <div className="flex flex-wrap gap-2">
                                        {list.map((f) => (
                                            <Chip key={f.entity} active={entity === f.entity} count={f.count} onClick={() => setEntity(entity === f.entity ? null : f.entity)}>{entityLabel(f.entity)}</Chip>
                                        ))}
                                    </div>
                                    {entity ? <Records q={digits} entity={entity} onOpen={setDossier} /> : <p className="gx-muted text-[13px]">Escolha um tipo para listar os registros.</p>}
                                </>
                            )}
                        </Loadable>
                    ) : null}
                </div>
            </details>
            {dossier ? <LegacyDossierDrawer target={dossier} onClose={() => setDossier(null)} /> : null}
        </section>
    );
};
