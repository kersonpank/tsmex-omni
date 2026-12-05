import React, { useState } from 'react';
import { legacyArchiveApi, type LegacySyncRun } from '../../../../../lib/api';
import { invalidate, useResource } from '../../../lib/resource';
import { Button, EmptyState, Field, Loadable, Panel, Pill, Skeleton, TextInput } from '../../../ui/kit';
import { useAction } from '../../../ui/overlay';

const clock = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo' });
const statusLabels = { RUNNING: 'Em andamento', SUCCEEDED: 'Concluída', FAILED: 'Falhou', SKIPPED: 'Adiada' };
const groups = [
    { label: 'Pedidos', entities: ['pedidos'] },
    { label: 'CT-e', entities: ['ctes'] },
    { label: 'Minutas', entities: ['minutas'] },
    { label: 'Viagens', entities: ['viagens'] },
    { label: 'Títulos', entities: ['faturas'] },
    { label: 'Cadastros', entities: ['pessoas', 'clientes', 'motoristas', 'veiculos', 'rotas', 'tarifas', 'tabelas_clientes', 'contatos',
        'vendedores', 'catalogos', 'pessoas_detalhe', 'vendedores_detalhe', 'clientes_detalhe', 'motoristas_detalhe',
        'veiculos_detalhe', 'usuarios', 'clientes_tsm'] },
];

const SyncRun: React.FC<{ run: LegacySyncRun }> = ({ run }: { run: LegacySyncRun }) => {
    const rejected = Object.values(run.promotion).reduce((count, entity) => count + entity.rejected, 0);
    return (
        <li className="gx-hair-b py-3 last:border-b-0">
            <div className="flex flex-wrap items-center gap-2">
                <time className="font-semibold" dateTime={run.startedAt}>{clock.format(new Date(run.startedAt))}</time>
                <span className="gx-muted">{run.tier === 'HOURLY' ? 'Horária' : 'Diária'}</span>
                <Pill tone={run.status === 'FAILED' ? 'red' : run.status === 'SKIPPED' ? 'yellow' : 'neutral'}>{statusLabels[run.status]}</Pill>
                {rejected > 0 ? <span className="gx-red-text">{rejected} {rejected === 1 ? 'recusa' : 'recusas'}</span> : null}
            </div>
            {run.error ? <p role={run.status === 'FAILED' ? 'alert' : undefined} className="gx-muted mt-1">{run.error}</p> : null}
            {Object.keys(run.promotion).length ? (
                <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5 text-[13px] sm:grid-cols-3 xl:grid-cols-6">
                    {groups.map(({ label, entities }) => {
                        const counts = entities.flatMap((entity) => run.promotion[entity] ?? []);
                        return (
                            <div key={label}>
                                <dt className="font-semibold">{label}</dt>
                                <dd className="gx-muted">
                                    {counts.length ? `${counts.reduce((sum, row) => sum + row.created, 0)} novos · ${counts.reduce((sum, row) => sum + row.updated, 0)} atualizados` : '—'}
                                </dd>
                            </div>
                        );
                    })}
                </dl>
            ) : null}
        </li>
    );
};

export function LegacySyncPanel() {
    const sync = useResource('system:legacy-sync', async () => (await legacyArchiveApi.syncRuns()).data, { staleMs: 30_000 });
    const cutover = useResource('system:legacy-cutover', async () => (await legacyArchiveApi.cutover()).data, { staleMs: 15_000 });
    const [confirming, setConfirming] = useState(false);
    const [confirmation, setConfirmation] = useState('');
    const { busy, run } = useAction();
    const active = Boolean(cutover.data?.at);
    const phrase = active ? 'DESFAZER VIRADA' : 'REGISTRAR VIRADA';

    async function save() {
        if (confirmation.trim() !== phrase) return;
        const ok = await run('legacy-cutover', () => active ? legacyArchiveApi.undoCutover() : legacyArchiveApi.recordCutover(new Date().toISOString()), {
            success: active ? 'Coexistência retomada.' : 'Virada registrada.',
            error: 'Não foi possível atualizar a virada.',
        });
        if (ok) {
            setConfirming(false);
            setConfirmation('');
            invalidate('system:legacy-cutover');
            invalidate('system:fiscal-numbering');
        }
    }

    return (
        <>
            <Panel title="Sincronização com o Lonngren">
                <Loadable state={sync} skeleton={<Skeleton rows={2} />}>
                    {({ runs, scheduleActive }) => (
                        <>
                            <div className="mb-1 flex flex-wrap items-center gap-2">
                                <Pill tone={scheduleActive ? 'solid' : 'neutral'}>
                                    {scheduleActive === null ? 'Agendamento ainda não informado' : scheduleActive ? 'Agendamento ativo' : 'Agendamento inativo'}
                                </Pill>
                                <Button size="sm" onClick={() => invalidate('system:legacy-sync')}>Atualizar rodadas</Button>
                            </div>
                            {runs.length ? <ul>{runs.map((row) => <SyncRun key={row.id} run={row} />)}</ul> : <EmptyState title="Nenhuma rodada registrada." />}
                        </>
                    )}
                </Loadable>
            </Panel>
            <Panel title="Virada" mode="manual">
                <Loadable state={cutover} skeleton={<Skeleton rows={1} />}>
                    {({ at, by }) => (
                        <>
                            <p className="mb-2 font-semibold">{at ? `Virada em ${clock.format(new Date(at))} por ${by ?? 'usuário desconhecido'}` : 'Coexistência (Lonngren ainda emite)'}</p>
                            {confirming ? (
                                <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void save(); }}>
                                    <Field className="min-w-60 flex-1" label={`Digite ${phrase} para confirmar`} hint={active
                                        ? 'O TSM volta a bloquear minutas e a emissão de CT-e e MDF-e para CNPJs com documentos no arquivo fiscal externo.'
                                        : 'Registre depois de parar as emissões no Lonngren, concluir a última sincronização e conferir o histórico importado. Atualize os contadores fiscais para continuar a sequência no TSM.'}>
                                        <TextInput aria-label="Confirmação da virada" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} />
                                    </Field>
                                    <Button size="sm" onClick={() => { setConfirming(false); setConfirmation(''); }}>Voltar</Button>
                                    <Button size="sm" type="submit" variant="primary" disabled={confirmation.trim() !== phrase} loading={busy === 'legacy-cutover'}>Confirmar</Button>
                                </form>
                            ) : <Button size="sm" onClick={() => setConfirming(true)}>{active ? 'Desfazer virada' : 'Registrar virada'}</Button>}
                        </>
                    )}
                </Loadable>
            </Panel>
        </>
    );
}
