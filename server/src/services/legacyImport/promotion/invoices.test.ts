import assert from 'node:assert/strict';
import { it } from 'node:test';
import { invoiceHistoryReferences } from './invoices.js';

it('referências CTRC do título incluem minuta e CT-e, sem capturar outros números do histórico', () => {
    const history = 'Referência 999. CTRC(s): MIN-00123, gru - 456, MIN-123 / SP1-99. Boleto GRU-111';
    assert.deepEqual(invoiceHistoryReferences(history), ['MIN-123', 'GRU-456', 'SP1-99']);
});
