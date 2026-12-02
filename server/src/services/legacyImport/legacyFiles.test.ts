import assert from 'node:assert/strict';
import test from 'node:test';
import { legacyFileMetadata, legacyFileNeedsUpload } from './legacyFiles.js';

test('extrai ID, referência e MIME de PDF e imagem e monta chave fixa', () => {
    const bytes = Buffer.from('%PDF-1.7');
    const pdf = legacyFileMetadata('cte_dacte', 'id-182466-p1.pdf', bytes, { refPrefix: 'cte' });
    assert.deepEqual(pdf, {
        entity: 'cte_dacte', legacyKey: '182466', ref: 'cte:182466', kind: 'pdf', fileName: 'id-182466-p1.pdf',
        mimeType: 'application/pdf', size: bytes.length, sha256: '86edbaa24831badfa0a8b04bb410141e2ee4182b6d0014493fe262a7a331c20b',
        storageKey: 'legado/cte_dacte/182466.pdf',
    });
    const image = legacyFileMetadata('pedido_imagem_arquivo', 'id-25.jpg', Buffer.from([0xff, 0xd8]), {
        refPrefix: 'pedido', refField: 'pedido', manifest: { fields: { pedido: '97' } },
    });
    assert.deepEqual([image.legacyKey, image.ref, image.kind, image.mimeType, image.storageKey], [
        '25', 'pedido:97', 'image', 'image/jpeg', 'legado/pedido_imagem_arquivo/25.jpg',
    ]);
    const png = legacyFileMetadata('pedido_imagem_arquivo', 'id-26.PNG', Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
        refPrefix: 'pedido', refField: 'pedido', manifest: { ref: 'pedido:98', fields: { pedido: '99' } },
    });
    assert.deepEqual([png.ref, png.mimeType], ['pedido:98', 'image/png']);
    assert.throws(() => legacyFileMetadata('pedido_imagem_arquivo', 'id-26.jpg', Buffer.alloc(0), { refPrefix: 'pedido', refField: 'pedido' }), /ausente no manifesto/);
});

test('planeja novo envio apenas quando não há o mesmo SHA-256 armazenado', () => {
    const original = legacyFileMetadata('mdfe_damdfe', 'id-7.pdf', Buffer.from('%PDF-1.7'));
    const same = legacyFileMetadata('mdfe_damdfe', 'id-7.pdf', Buffer.from('%PDF-1.7'), { refPrefix: 'mdfe' });
    const changed = legacyFileMetadata('mdfe_damdfe', 'id-7.pdf', Buffer.from('%PDF-1.6'));
    assert.equal(legacyFileNeedsUpload(null, original), true);
    assert.equal(legacyFileNeedsUpload(original, same), false);
    assert.equal(legacyFileNeedsUpload(original, changed), true);
    assert.equal(original.storageKey, changed.storageKey);
});
