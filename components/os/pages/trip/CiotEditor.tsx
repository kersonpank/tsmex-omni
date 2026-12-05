import React, { useCallback, useEffect, useRef, useState } from 'react';
import { hubsApi, linksApi, manifestsApi } from '../../../../lib/api';
import { FiscalAddressFields } from '../../../manifest/FiscalAddressFields';
import type { AnttFloor, CiotEmissionJob, CiotTipoViagem, CiotTipoViagemSuggestion, Hub, ManifestReadiness } from '../../../../types/index';
import type { ManifestWithLegs } from '../../lib/arrival';
import {
    buildCiotRequest,
    distanceSuggestionCaption,
    formatAnttFloor,
    isBelowAnttFloor,
    CIOT_DISPENSA_REASONS,
    CIOT_FINAL_PHASES,
    CIOT_POLL_ATTEMPTS,
    CIOT_POLL_INTERVAL_MS,
    ciotFixGroup,
    ciotProviderLabel,
    ciotFixNote,
    ciotStartInPast,
    CIOT_PACKAGING,
    isTacAgregadoAllowed,
    mergeCiotDefaults,
    ciotDispensaError,
    initialCiotForm,
    CIOT_CARGO_TYPES,
    ciotNcmOptions,
    ciotPaymentFromAccount,
    ciotPaymentAccount,
    ciotRecipientMissing,
    type CiotAddressState,
    type CiotFixGroup,
    type CiotFormState,
    type CiotDispensaReason,
} from '../../lib/ciot';
import { DateTimeField } from '../../ui/DateField';
import { OsBadge, OsButton, OsErrorNotice } from '../../ui/kit';
import OsSheet, { apiErrorMessage, osFieldClass } from '../../ui/Sheet';
import PaymentAccountFields from './PaymentAccountFields';
import CiotRecipientPicker from './CiotRecipientPicker';
import CiotRecipientNotice from './CiotRecipientNotice';

const Field: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
    <label className="block text-[13px] font-bold text-tower-600 dark:text-tower-300">
        {label}
        <div className="mt-1.5">{children}</div>
    </label>
);

const Legend: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <p className="mt-5 mb-2 text-[12px] font-bold uppercase tracking-wide text-tower-500 dark:text-tower-400">{children}</p>
);

/** CIOT da viagem: emitir (formulário nativo), acompanhar a fila, baixar o PDF ou dispensar com motivo. */
const CiotEditor: React.FC<{
    manifest: ManifestWithLegs;
    disabled?: boolean;
    readiness?: ManifestReadiness | null;
    onUpdated: () => Promise<void>;
    onResolve: (group: CiotFixGroup, floor?: AnttFloor | null) => void;
}> = ({ manifest, disabled = false, readiness = null, onUpdated, onResolve }) => {
    const [formOpen, setFormOpen] = useState(false);
    const [dispenseOpen, setDispenseOpen] = useState(false);
    const [form, setForm] = useState<CiotFormState>(() => initialCiotForm(manifest).form);
    const [address, setAddress] = useState<CiotAddressState>(() => initialCiotForm(manifest).address);
    const [override, setOverride] = useState<CiotTipoViagem | ''>(manifest.ciotTipoViagemOverride ?? '');
    const [suggestion, setSuggestion] = useState<CiotTipoViagemSuggestion | null>(null);
    const [floor, setFloor] = useState<AnttFloor | null>(null);
    const [floorError, setFloorError] = useState<string | null>(null);
    const [floorLoading, setFloorLoading] = useState(false);
    const [job, setJob] = useState<CiotEmissionJob | null>(null);
    const [busy, setBusy] = useState(false);
    const [formError, setFormError] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [motivo, setMotivo] = useState<CiotDispensaReason | ''>('');
    const [observacao, setObservacao] = useState('');
    const [hubs, setHubs] = useState<Hub[]>([]);
    const [savePayment, setSavePayment] = useState(true);
    const [paymentEdited, setPaymentEdited] = useState(false);
    const baseline = useRef<CiotFormState | null>(null);
    const baselineAddress = useRef<CiotAddressState | null>(null);
    const [recipientTouched, setRecipientTouched] = useState(false);
    const timer = useRef<number | null>(null);
    const alive = useRef(true);

    const authorized = manifest.fiscalDocuments?.find((doc) => doc.documentType === 'CIOT' && doc.status === 'AUTHORIZED') ?? null;
    const mdfeAuthorized = Boolean(manifest.fiscalDocuments?.some((doc) => doc.documentType === 'MDFE' && doc.status === 'AUTHORIZED'));
    const dispensed = Boolean(manifest.ciotDispensado) && !authorized;
    const dispensaBlocked = readiness?.issues.find((issue) => issue.code === 'CIOT_DISPENSA_NOT_ALLOWED')?.message ?? null;
    const jobRunning = Boolean(job && !CIOT_FINAL_PHASES.includes(job.phase));
    const selectedType = override || suggestion?.tipoViagem || 'PADRAO';
    const ncmOptions = ciotNcmOptions(manifest);
    const carrierAccount = manifest.link?.person?.paymentAccounts?.find((account) => account.isPrimary !== false);

    useEffect(() => {
        if (!formOpen) return;
        let active = true;
        setFloor(null);
        setFloorError(null);
        const distance = Number(form.distanciaPercorrida);
        if (!Number.isFinite(distance) || distance <= 0) {
            setFloorLoading(false);
            setFloorError('Informe a distância da viagem para calcular o piso mínimo ANTT.');
            return;
        }
        setFloorLoading(true);
        const timeout = window.setTimeout(() => {
            void manifestsApi.anttFloor(manifest.id, { distanceKm: distance, tipoCarga: Number(form.codigoTipoCarga), altoDesempenho: form.altoDesempenho })
                .then((res) => { if (active) setFloor(res.data ?? null); })
                .catch((cause) => { if (active) setFloorError(apiErrorMessage(cause, 'Não foi possível calcular o piso mínimo ANTT.')); })
                .finally(() => { if (active) setFloorLoading(false); });
        }, 400);
        return () => { active = false; window.clearTimeout(timeout); };
    }, [formOpen, manifest.id, form.distanciaPercorrida, form.codigoTipoCarga, form.altoDesempenho]);

    const stopPolling = useCallback(() => {
        if (timer.current != null) window.clearTimeout(timer.current);
        timer.current = null;
    }, []);

    const poll = useCallback((attemptsLeft: number) => {
        stopPolling();
        timer.current = window.setTimeout(async () => {
            try {
                const res = await manifestsApi.ciotStatus(manifest.id);
                if (!alive.current) return;
                const current = res.data ?? null;
                setJob(current);
                if (current && CIOT_FINAL_PHASES.includes(current.phase)) {
                    await onUpdated();
                    return;
                }
            } catch {
                /* a próxima tentativa tenta de novo */
            }
            if (alive.current && attemptsLeft > 1) poll(attemptsLeft - 1);
        }, CIOT_POLL_INTERVAL_MS);
    }, [manifest.id, onUpdated, stopPolling]);

    useEffect(() => {
        alive.current = true;
        // Retoma o acompanhamento de uma emissão que já estava em andamento.
        void manifestsApi.ciotStatus(manifest.id).then((res) => {
            if (!alive.current) return;
            const current = res.data ?? null;
            setJob(current);
            if (current && !CIOT_FINAL_PHASES.includes(current.phase)) poll(CIOT_POLL_ATTEMPTS);
        }).catch(() => undefined);
        return () => {
            alive.current = false;
            stopPolling();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [manifest.id]);

    const openForm = () => {
        const initial = initialCiotForm(manifest, new Date(), manifest.ciotSuggestion);
        baseline.current = initial.form;
        baselineAddress.current = initial.address;
        setRecipientTouched(false);
        setForm(initial.form);
        setAddress(initial.address);
        setOverride(manifest.ciotTipoViagemOverride ?? '');
        setFormError(null);
        setSavePayment(true);
        setPaymentEdited(false);
        setSuggestion(manifest.ciotSuggestion ?? null);
        setFormOpen(true);
        void hubsApi.list().then((res) => { if (alive.current) setHubs(res.data ?? []); }).catch(() => setHubs([]));
        void manifestsApi.ciotSuggestion(manifest.id).then((res) => {
            if (!alive.current) return;
            const data = res.data ?? null;
            setSuggestion(data);
            // Distância, fim e embalagem sugeridos entram só nos campos que o operador ainda não mexeu.
            const base = baseline.current;
            if (data && base) {
                const next = initialCiotForm(manifest, new Date(), data).form;
                setForm((current) => mergeCiotDefaults(current, base, next));
                // Destinatário resolvido pelo servidor entra só se o operador ainda não mexeu nele.
                const nextBase = initialCiotForm(manifest, new Date(), data);
                const baseAddress = baselineAddress.current;
                if (data.recipient && baseAddress) {
                    setForm((current) => (current.destNome === base.destNome && current.destCpfCnpj === base.destCpfCnpj ? { ...current, destNome: nextBase.form.destNome, destCpfCnpj: nextBase.form.destCpfCnpj } : current));
                    setAddress((current) => (JSON.stringify(current) === JSON.stringify(baseAddress) ? nextBase.address : current));
                    baselineAddress.current = nextBase.address;
                }
                baseline.current = next;
            }
        }).catch(() => setSuggestion(null));
    };

    const emit = async () => {
        const built = buildCiotRequest(manifest.id, form, address, override, manifest.link?.document ?? '', new Date(), selectedType);
        if (built.error) {
            setFormError(built.error);
            return;
        }
        setBusy(true);
        setFormError(null);
        try {
            if (paymentEdited && savePayment && form.tipoPagamento !== 'eFRETE' && manifest.linkId) {
                await linksApi.updateOwnerPerson(manifest.linkId, { paymentAccount: ciotPaymentAccount(form) });
            }
            const res = await manifestsApi.emitCiot(manifest.id, built.request);
            setJob(res.data ?? null);
            setFormOpen(false);
            setError(null);
            poll(CIOT_POLL_ATTEMPTS);
        } catch (cause) {
            setFormError(apiErrorMessage(cause, 'Não foi possível emitir o CIOT.'));
        } finally {
            setBusy(false);
        }
    };

    const dispense = async () => {
        const reasonError = ciotDispensaError(motivo, observacao);
        if (reasonError || !motivo) {
            setFormError(reasonError);
            return;
        }
        setBusy(true);
        setFormError(null);
        try {
            const result = await manifestsApi.dispenseCiot(manifest.id, motivo, observacao.trim() || undefined);
            setDispenseOpen(false);
            setMotivo('');
            setObservacao('');
            // Dispensa registrada, mas a SEFAZ recusa MDF-e sem CIOT para transportador contratado.
            if (result.warning) setError(result.warning);
            await onUpdated();
        } catch (cause) {
            setFormError(apiErrorMessage(cause, 'Não foi possível dispensar o CIOT.'));
        } finally {
            setBusy(false);
        }
    };

    const undo = async () => {
        setBusy(true);
        setError(null);
        try {
            await manifestsApi.undoCiotDispensa(manifest.id);
            await onUpdated();
        } catch (cause) {
            setError(apiErrorMessage(cause, 'Não foi possível desfazer a dispensa.'));
        } finally {
            setBusy(false);
        }
    };

    const downloadPdf = async () => {
        if (!authorized) return;
        setBusy(true);
        setError(null);
        try {
            const { downloadUrl } = await manifestsApi.fiscalDocumentPdf(manifest.id, authorized.id);
            window.open(downloadUrl, '_blank', 'noopener');
        } catch (cause) {
            setError(apiErrorMessage(cause, 'Não foi possível baixar o PDF do CIOT.'));
        } finally {
            setBusy(false);
        }
    };

    const set = <K extends keyof CiotFormState>(key: K, value: CiotFormState[K]) => setForm((current) => ({ ...current, [key]: value }));
    const text = (key: keyof CiotFormState, type = 'text') => (
        <input
            type={type}
            value={String(form[key])}
            inputMode={type === 'number' ? 'decimal' : undefined}
            onChange={(e) => set(key, e.target.value as never)}
            className={osFieldClass}
        />
    );
    const fixHint = (message: string | null) => {
        const fix = message ? ciotFixGroup(message, readiness) : null;
        const note = message ? ciotFixNote(message) : null;
        return (
            <>
                {note ? <p className="text-[12px] text-tower-600 dark:text-tower-300">{note}</p> : null}
                {fix ? (
                    <OsButton full variant="secondary" onClick={() => { setFormOpen(false); setDispenseOpen(false); onResolve(fix.group); }}>
                        {fix.label}
                    </OsButton>
                ) : null}
            </>
        );
    };
    const tacAllowed = isTacAgregadoAllowed(manifest.link?.document);
    const startInPast = selectedType !== 'TAC_AGREGADO' && ciotStartInPast(form.dataInicioViagem);

    const failed = job && (job.phase === 'FAILED' || job.phase === 'PENDING_RECONCILIATION');
    const provider = job && job.phase !== 'DONE' ? job.provider : manifest.fiscalEmitter?.ciotProvider;

    return (
        <div>
            {error ? <div className="mb-3" role="alert"><OsErrorNotice message={error} /></div> : null}

            {authorized ? (
                <div>
                    <p className="text-[14px] font-bold text-emerald-700 dark:text-emerald-300">CIOT autorizado{authorized.number ? ` · nº ${authorized.number}` : ''}</p>
                    {job ? <p className="text-[13px] text-tower-600 dark:text-tower-300">Provedor do CIOT · {ciotProviderLabel(job.provider)}</p> : null}
                    <div className="mt-2">
                        <OsButton full variant="secondary" disabled={busy} onClick={() => void downloadPdf()}>Baixar PDF</OsButton>
                    </div>
                </div>
            ) : dispensed ? (
                <div>
                    <p className="text-[14px] font-bold text-tower-800 dark:text-tower-100">CIOT dispensado</p>
                    <p className="mt-1 text-[13px] text-tower-600 dark:text-tower-300">Motivo: {manifest.ciotDispensadoMotivo ?? 'não informado'}</p>
                    {dispensaBlocked ? <div className="mt-2" role="alert"><OsErrorNotice message={dispensaBlocked} /></div> : null}
                    {mdfeAuthorized ? (
                        <p className="mt-2 text-[12px] text-tower-500">A dispensa não pode ser desfeita depois da autorização do MDF-e.</p>
                    ) : (
                        <div className="mt-2">
                            <OsButton full variant="secondary" disabled={busy || disabled} onClick={() => void undo()}>Desfazer dispensa</OsButton>
                        </div>
                    )}
                </div>
            ) : (
                <div className="flex flex-col gap-2">
                    {job ? (
                        <div role="status" className="rounded-xl border border-tower-200 p-3 dark:border-tower-700">
                            <div className="flex items-center justify-between gap-2">
                                <p className="text-[13px] font-semibold text-tower-800 dark:text-tower-100">
                                    {jobRunning ? 'CIOT em processamento' : failed ? 'CIOT não concluído' : 'CIOT processado'} · {ciotProviderLabel(job.provider)}
                                </p>
                                <OsBadge tone={failed ? 'bad' : job.phase === 'DONE' ? 'ok' : 'warn'}>{job.phase}</OsBadge>
                            </div>
                            {jobRunning ? <p className="mt-1 text-[12px] text-tower-500">Acompanhando a fila — não emita novamente.</p> : null}
                            {job.lastError ? <p className="mt-1 text-[12px] text-brand-red-600 dark:text-brand-red-400">{job.lastError}</p> : null}
                            {failed && job.lastError ? <div className="mt-2 flex flex-col gap-2">{fixHint(job.lastError)}</div> : null}
                            {job.phase === 'PENDING_RECONCILIATION' ? <p className="mt-1 text-[12px] text-tower-500">Aguardando conciliação: consulte antes de tentar de novo.</p> : null}
                            {jobRunning && !timer.current ? (
                                <div className="mt-2"><OsButton full variant="ghost" onClick={() => poll(CIOT_POLL_ATTEMPTS)}>Consultar andamento</OsButton></div>
                            ) : null}
                        </div>
                    ) : null}
                    <OsButton full disabled={disabled || busy || jobRunning} onClick={openForm}>{failed ? 'Corrigir e emitir CIOT' : 'Emitir CIOT'}</OsButton>
                    <OsButton full variant="secondary" disabled={disabled || busy || jobRunning} onClick={() => { setFormError(null); setDispenseOpen(true); }}>Dispensar CIOT</OsButton>
                </div>
            )}

            {formOpen ? (
                <OsSheet
                    title="Emitir CIOT"
                    subtitle="Dados do contratado, valores e destinatário"
                    onClose={() => setFormOpen(false)}
                    footer={
                        <div className="flex flex-col gap-2">
                            {formError ? <div role="alert"><OsErrorNotice message={formError} /></div> : null}
                            {fixHint(formError)}
                            <OsButton full disabled={busy} onClick={() => void emit()}>{busy ? 'Enviando…' : 'Emitir CIOT'}</OsButton>
                        </div>
                    }
                >
                    {suggestion ? (
                        <p className="mb-3 text-[13px] text-tower-600 dark:text-tower-300">
                            Sugestão: <strong>{suggestion.tipoViagem === 'FRACIONADO' ? 'Fracionado' : 'Lotação (Padrão)'}</strong>
                            {suggestion.clientDocuments.length >= 2 ? ` — ${suggestion.clientDocuments.length} clientes distintos na composição.` : ''}
                        </p>
                    ) : null}
                    <div className="flex flex-col gap-3">
                        <Field label="Tipo de viagem">
                            <select value={override} onChange={(e) => setOverride(e.target.value as CiotTipoViagem | '')} className={osFieldClass}>
                                <option value="">Automático ({suggestion?.tipoViagem === 'FRACIONADO' ? 'Fracionado' : 'Lotação'})</option>
                                <option value="PADRAO">Lotação (Padrão)</option>
                                <option value="FRACIONADO">Fracionado</option>
                                <option value="TAC_AGREGADO" disabled={!tacAllowed}>TAC Agregado</option>
                            </select>
                            {!tacAllowed ? <p className="mt-1 text-[12px] font-normal text-tower-500">TAC agregado só para transportador pessoa física</p> : null}
                        </Field>
                        <Field label="Documento da viagem">{text('documentoViagem')}</Field>
                        {selectedType !== 'TAC_AGREGADO' ? (
                            <div>
                                <Field label="Distância percorrida (km)*">{text('distanciaPercorrida', 'number')}</Field>
                                <p className="mt-1 text-[12px] text-tower-500 dark:text-tower-400">{distanceSuggestionCaption(suggestion ?? manifest.ciotSuggestion)}</p>
                                {(suggestion ?? manifest.ciotSuggestion)?.distanceKm != null && Number(form.distanciaPercorrida) !== (suggestion ?? manifest.ciotSuggestion)?.distanceKm ? (
                                    <button type="button" onClick={() => set('distanciaPercorrida', String((suggestion ?? manifest.ciotSuggestion)!.distanceKm))} className="min-h-11 text-[13px] font-semibold text-brand-600 underline dark:text-brand-300">Usar sugestão</button>
                                ) : null}
                            </div>
                        ) : null}
                        {selectedType !== 'TAC_AGREGADO' ? <Field label="Início da viagem*"><DateTimeField value={form.dataInicioViagem} onChange={(v) => set('dataInicioViagem', v)} shortcuts={['now']} /></Field> : null}
                        {startInPast ? (
                            <div role="alert" className="flex flex-col gap-2 rounded-xl bg-brand-red-500/10 p-3">
                                <p className="text-[13px] font-semibold text-brand-red-600 dark:text-brand-red-400">O início da viagem já passou. Atualize a saída prevista.</p>
                                <OsButton full variant="secondary" onClick={() => { setFormOpen(false); onResolve('departure'); }}>Ajustar saída prevista</OsButton>
                            </div>
                        ) : null}
                        <Field label="Fim da viagem*"><DateTimeField value={form.dataFimViagem} onChange={(v) => set('dataFimViagem', v)} shortcuts={['tomorrow08']} /></Field>
                        <p className="text-[12px] text-tower-500">{selectedType === 'TAC_AGREGADO' ? 'Até 30 dias da declaração.' : 'Início a partir de agora. Término em até 90 dias do início.'}</p>
                        {selectedType !== 'TAC_AGREGADO' ? (
                            <>
                                <Field label="NCM da natureza da carga (4 dígitos)*">{text('codigoNcmNaturezaCarga')}</Field>
                                <div className="flex flex-wrap gap-2">
                                    {ncmOptions.map((option) => <OsButton key={option.ncm4} variant={form.codigoNcmNaturezaCarga === option.ncm4 ? 'primary' : 'secondary'} onClick={() => set('codigoNcmNaturezaCarga', option.ncm4)}>
                                        {option.ncm4} · {option.description} ({option.count} {option.count === 1 ? 'NF' : 'NFs'})
                                    </OsButton>)}
                                </div>
                                <Field label="Peso da carga (kg)*">{text('pesoCarga', 'number')}</Field>
                                <Field label="Tipo de carga*">
                                    <select value={form.codigoTipoCarga} onChange={(event) => set('codigoTipoCarga', event.target.value)} className={osFieldClass}>
                                        {CIOT_CARGO_TYPES.map((option) => <option key={option.value} value={option.value}>{option.value} · {option.label}</option>)}
                                    </select>
                                </Field>
                            </>
                        ) : null}
                        {selectedType === 'PADRAO' ? (
                            <Field label="Tipo de embalagem*">
                                <select value={form.tipoEmbalagem} onChange={(e) => set('tipoEmbalagem', e.target.value)} className={osFieldClass}>
                                    <option value="">Selecione a embalagem</option>
                                    {CIOT_PACKAGING.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                                </select>
                            </Field>
                        ) : null}
                        <Field label="Tipo de pagamento">
                            <select value={form.tipoPagamento} onChange={(e) => set('tipoPagamento', e.target.value as CiotFormState['tipoPagamento'])} className={osFieldClass}>
                                <option value="TransferenciaBancaria">Transferência bancária</option>
                                {provider !== 'AILOG' ? <option value="eFRETE">eFRETE</option> : null}
                                <option value="DepositoAgendado">Depósito agendado</option>
                            </select>
                        </Field>
                        <Field label="Entrega de documentação">
                            <select value={form.entregaDocumentacao} onChange={(e) => set('entregaDocumentacao', e.target.value as CiotFormState['entregaDocumentacao'])} className={osFieldClass}>
                                <option value="RedeCredenciada">Rede credenciada</option>
                                <option value="Cliente">Cliente</option>
                            </select>
                        </Field>
                        <label className="flex min-h-[44px] items-center gap-2 text-[14px] text-tower-700 dark:text-tower-200">
                            <input type="checkbox" checked={form.altoDesempenho} onChange={(e) => set('altoDesempenho', e.target.checked)} className="h-5 w-5" /> Alto desempenho
                        </label>
                        {selectedType !== 'TAC_AGREGADO' ? (
                            <label className="flex min-h-[44px] items-center gap-2 text-[14px] text-tower-700 dark:text-tower-200">
                                <input type="checkbox" checked={form.retornoVazio} onChange={(e) => set('retornoVazio', e.target.checked)} className="h-5 w-5" /> Retorno vazio
                            </label>
                        ) : null}
                        <p className="text-[12px] text-tower-500">Composição veicular: {form.composicaoVeicular ? 'cavalo com implemento' : 'veículo simples'}. Calculada pelos veículos atribuídos à viagem.</p>
                    </div>

                    {form.tipoPagamento !== 'eFRETE' ? (
                        <>
                            <Legend>Conta real do beneficiário</Legend>
                            <p className="mb-2 text-[12px] text-tower-500">Confirme os dados de pagamento com o contratado. O CPF/CNPJ não será presumido como chave PIX.</p>
                            {carrierAccount ? <OsButton full variant="secondary" className="mb-3" onClick={() => {
                                setForm((current) => ({ ...current, ...ciotPaymentFromAccount(carrierAccount) }));
                                setPaymentEdited(false);
                            }}>
                                Usar dados bancários do transportador: {carrierAccount.pixKey
                                    ? `PIX ${carrierAccount.pixKeyType === 'CpfOuCnpj' ? 'CPF/CNPJ' : carrierAccount.pixKeyType ?? ''} ${carrierAccount.pixKey}`
                                    : `Banco ${carrierAccount.bankCode ?? ''} ag ${carrierAccount.agency ?? ''} cc ${carrierAccount.account ?? ''}`}
                            </OsButton> : null}
                            <PaymentAccountFields value={form} disabled={busy} onChange={(payment) => {
                                setForm((current) => ({ ...current, ...payment }));
                                setPaymentEdited(true);
                            }} />
                            {paymentEdited && manifest.linkId ? <label className="mt-3 flex min-h-[44px] items-center gap-2 text-[14px]">
                                <input type="checkbox" checked={savePayment} onChange={(event) => setSavePayment(event.target.checked)} className="h-5 w-5" />
                                Salvar no cadastro do transportador
                            </label> : null}

                        </>
                    ) : <p className="mt-4 text-[13px] text-tower-600 dark:text-tower-300">Pagamento pela e-Frete. Dados bancários e chave PIX não são necessários.</p>}

                    <Legend>Valores (Carta Frete)</Legend>
                    <div className="flex flex-col gap-3">
                        <div className="col-span-full space-y-2 rounded-xl bg-tower-100 p-3 text-[13px] dark:bg-tower-800" aria-live="polite">
                            <p>{floorLoading ? 'Calculando piso mínimo ANTT…' : floorError ?? formatAnttFloor(floor)}</p>
                            {isBelowAnttFloor(Number(form.totalViagem), floor) ? (
                                <>
                                    <p className="font-semibold text-brand-red-600 dark:text-brand-red-400">Frete abaixo do piso</p>
                                    <OsButton variant="secondary" onClick={() => { setFormOpen(false); onResolve('freight', floor); }}>Ajustar Carta Frete</OsButton>
                                </>
                            ) : null}
                        </div>
                        <Field label="Frete bruto (total)*">{text('totalViagem', 'number')}</Field>
                        <Field label="Adiantamento">{text('totalAdiantamento', 'number')}</Field>
                        <Field label="Quitação">{text('totalQuitacao', 'number')}</Field>
                        <Field label="Pedágio">{text('pedagio', 'number')}</Field>
                        <Field label="Pagamento">
                            <select value={form.indicadorPagamento} onChange={(e) => set('indicadorPagamento', e.target.value as CiotFormState['indicadorPagamento'])} className={osFieldClass}>
                                <option value="Avista">À vista</option>
                                <option value="Aprazo">A prazo</option>
                            </select>
                        </Field>
                        {form.indicadorPagamento === 'Aprazo' ? <Field label="Número da parcela*">{text('numeroParcela', 'number')}</Field> : null}
                        <p className="text-[12px] text-tower-500">Adiantamento + quitação devem fechar o total. Será registrado um pagamento sem categoria pelo valor total da viagem.</p>
                    </div>

                    <Legend>Destinatário</Legend>
                    <CiotRecipientNotice recipient={suggestion?.recipient ?? manifest.ciotSuggestion?.recipient ?? null} missing={ciotRecipientMissing(form, address)} touched={recipientTouched} />
                    <CiotRecipientPicker manifest={manifest} hubs={hubs} suggested={suggestion?.recipient ?? manifest.ciotSuggestion?.recipient ?? null} onChange={(recipient) => {
                        setRecipientTouched(true);
                        setForm((current) => ({ ...current, ...recipient.form }));
                        setAddress(recipient.address);
                    }} />
                    <div className="flex flex-col gap-3">
                        <Field label="Nome/Razão social*">{text('destNome')}</Field>
                        <Field label="CPF/CNPJ*">{text('destCpfCnpj')}</Field>
                    </div>
                    <FiscalAddressFields value={address} onChange={setAddress} readOnly={busy} fieldClass={osFieldClass} />
                </OsSheet>
            ) : null}

            {dispenseOpen ? (
                <OsSheet
                    title="Dispensar CIOT"
                    subtitle="Fica registrado com seu usuário e pode ser desfeito até o MDF-e"
                    onClose={() => setDispenseOpen(false)}
                    footer={
                        <div className="flex flex-col gap-2">
                            {formError ? <div role="alert"><OsErrorNotice message={formError} /></div> : null}
                            <OsButton full disabled={busy || Boolean(ciotDispensaError(motivo, observacao))} onClick={() => void dispense()}>{busy ? 'Registrando…' : 'Dispensar CIOT'}</OsButton>
                        </div>
                    }
                >
                    <Field label="Motivo da dispensa*">
                        <select value={motivo} onChange={(e) => setMotivo(e.target.value as CiotDispensaReason | '')} className={osFieldClass}>
                            <option value="">Selecione o motivo</option>
                            {CIOT_DISPENSA_REASONS.map((reason) => <option key={reason.value} value={reason.value}>{reason.label}</option>)}
                        </select>
                    </Field>
                    <div className="mt-3">
                        <Field label={motivo === 'OUTRO_VALIDADO_TORRE' ? 'Validação da torre (mín. 20 caracteres)*' : 'Observação (opcional)'}>
                            <textarea value={observacao} onChange={(e) => setObservacao(e.target.value)} rows={3} className={`${osFieldClass} h-auto py-3`} />
                        </Field>
                    </div>
                    <p className="mt-3 text-[12px] text-tower-500">A dispensa só vale para frota própria. Para transportador contratado, a SEFAZ recusa o MDF-e sem CIOT. Ser ETC com motorista empregado, por si só, não dispensa o CIOT.</p>
                </OsSheet>
            ) : null}
        </div>
    );
};

export default CiotEditor;
