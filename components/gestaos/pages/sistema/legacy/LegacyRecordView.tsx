import React, { useState } from 'react';
import { fieldLabel, formatLegacyValue, isEmptyValue, visibleEntries } from './legacyLabels';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const cell = (key: string, value: unknown, formatted: boolean): string =>
    isObject(value) || Array.isArray(value) ? JSON.stringify(value) : formatted ? String(value) : formatLegacyValue(key, value);

/** Tabela compacta de um array de objetos: só as colunas que têm algum valor. */
const ArrayTable: React.FC<{ rows: Array<Record<string, unknown>> }> = ({ rows }) => {
    const cols: string[] = [];
    const processed = rows.map((row) => visibleEntries(row));
    for (const entries of processed) for (const e of entries) if (!cols.includes(e.key)) cols.push(e.key);
    return (
        <div className="max-h-72 overflow-auto">
            <table className="w-full text-left text-[12.5px]">
                <thead>
                    <tr>{cols.map((c) => <th key={c} className="gx-label whitespace-nowrap px-2 py-1.5">{fieldLabel(c)}</th>)}</tr>
                </thead>
                <tbody>
                    {processed.map((entries, i) => (
                        <tr key={i} className="gx-hair-t">
                            {cols.map((c) => {
                                const e = entries.find((x) => x.key === c);
                                return <td key={c} className="px-2 py-1.5 align-top">{e ? cell(c, e.value, e.formatted) : ''}</td>;
                            })}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
};

const Block: React.FC<{ data: Record<string, unknown>; depth: number }> = ({ data, depth }) => {
    const entries = visibleEntries(data);
    const simple = entries.filter((e) => !isObject(e.value) && !Array.isArray(e.value));
    const complex = entries.filter((e) => isObject(e.value) || Array.isArray(e.value));
    return (
        <div className="flex flex-col gap-3">
            {simple.length > 0 ? (
                <dl className="grid grid-cols-1 gap-x-6 gap-y-1.5 sm:grid-cols-2">
                    {simple.map((e) => (
                        <div key={e.key} className="flex min-w-0 flex-col">
                            <dt className="gx-label">{fieldLabel(e.key)}</dt>
                            <dd className="break-words text-[13.5px]">{cell(e.key, e.value, e.formatted)}</dd>
                        </div>
                    ))}
                </dl>
            ) : null}
            {complex.map((e) => {
                const v = e.value;
                return (
                    <div key={e.key}>
                        <p className="gx-label mb-1">{fieldLabel(e.key)}</p>
                        {Array.isArray(v) ? (
                            v.every(isObject)
                                ? <ArrayTable rows={v as Array<Record<string, unknown>>} />
                                : <p className="text-[13.5px]">{v.filter((x) => !isEmptyValue(x)).map((x) => String(x)).join(', ')}</p>
                        ) : (
                            <div className={depth < 3 ? 'gx-inset p-3' : ''}><Block data={v as Record<string, unknown>} depth={depth + 1} /></div>
                        )}
                    </div>
                );
            })}
            {entries.length === 0 ? <p className="gx-muted text-[13px]">Sem dados preenchidos.</p> : null}
        </div>
    );
};

/** Um registro do legado em linguagem legível, com o JSON bruto à mão. */
export const LegacyRecordView: React.FC<{ data: Record<string, unknown> }> = ({ data }) => {
    const [raw, setRaw] = useState(false);
    return (
        <div className="flex flex-col gap-2">
            {raw ? <pre className="gx-inset max-h-80 overflow-auto p-3 text-[12px]">{JSON.stringify(data, null, 2)}</pre> : <Block data={data} depth={0} />}
            <button type="button" className="gx-royal-text self-start text-[12.5px] underline" onClick={() => setRaw((v) => !v)}>
                {raw ? 'Ver campos' : 'Ver dados brutos'}
            </button>
        </div>
    );
};
