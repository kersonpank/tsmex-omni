import path from 'node:path';

/** Extrai o ID dos arquivos por ID, por ID × mês e de suas páginas. */
export function legacyIdFromFileName(fileName: string): string | undefined {
    const name = path.parse(fileName).name.replace(/-p\d+$/i, '');
    const id = /(?:^|[-_])id-(.+)$/i.exec(name)?.[1];
    if (id) return id;
    return /^(.+)-\d{4}-(?:0[1-9]|1[0-2])$/.exec(name)?.[1] ?? /^\d+$/.exec(name)?.[0];
}
