import { Prisma } from '@prisma/client';

const models = {
    Client: true,
    Demand: true,
    Invoice: true,
    InvoiceItem: false,
    Manifest: true,
    ManifestFiscalDocument: true,
    Order: true,
    OrderFreightCalculation: true,
    OrderHistory: false,
    OrderInvoice: true,
    OrderLeg: true,
} as const;

/** Updates a batch by its primary keys, assigning every named column from the supplied rows. */
export async function updateHistoryRows(
    tx: Prisma.TransactionClient,
    model: keyof typeof models,
    columns: readonly string[],
    rows: readonly (object & { id: string })[],
): Promise<void> {
    if (!rows.length) return;
    if (!Object.hasOwn(models, model) || !columns.length || columns.some((column) => !/^[a-zA-Z][a-zA-Z0-9]*$/.test(column) || column === 'id' || column === 'updatedAt')) {
        throw new Error('Tabela ou coluna inválida para atualização do histórico.');
    }
    const table = Prisma.raw(`"${model}"`);
    const assignments = columns.map((column) => Prisma.raw(`"${column}" = src."${column}"`));
    if (models[model]) assignments.push(Prisma.sql`"updatedAt" = CURRENT_TIMESTAMP`);
    await tx.$executeRaw`
        UPDATE ${table} AS target
        SET ${Prisma.join(assignments)}
        FROM jsonb_populate_recordset(NULL::${table}, ${JSON.stringify(rows)}::jsonb) AS src
        WHERE target.id = src.id`;
}
