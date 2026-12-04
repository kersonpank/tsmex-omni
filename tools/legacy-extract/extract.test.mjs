import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { actionWordIn, createGuard, GuardError } from './guard.mjs';
import { expandJob, monthsBetween } from './plan.mjs';
import { run, status } from './extract.mjs';

const quiet = { log: () => {}, warn: () => {} };

async function outputDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'legado-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function stubContext(handler) {
  return async () => ({
    get: async (url) => ({
      status: () => 200,
      headers: () => ({}),
      body: async () => Buffer.from(handler(new URL(url))),
    }),
    dispose: async () => {},
  });
}

async function manifestOf(dir) {
  return (await readFile(path.join(dir, 'manifest.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
}

test('cadastro completo: XHR, CPF do motorista, recorte de cliente e credenciais removidas antes de gravar', async (t) => {
  const outDir = await outputDir(t);
  const config = JSON.parse(await readFile(new URL('./legado.config.example.json', import.meta.url), 'utf8'));
  const records = {
    pessoas: [{ pessoaid: '19', documento: '001.234.567-89', tipodoc: '2' }],
    clientes: [
      { codigo: '20', ultmov: '2022-12-31' }, { codigo: '21', ultmov: '01/01/2023' },
      { codigo: 'grupo-22', pessoaid: '22', ultmov: '2026-03-15' }, { codigo: '23', ultmov: '0000-00-00' },
    ],
    motoristas: [{ pessoaid: '19', documento: '001.234.567-89' }],
  };
  for (const [name, rows] of Object.entries(records)) {
    await mkdir(path.join(outDir, name));
    await writeFile(path.join(outDir, name, 'all.json'), JSON.stringify(rows));
  }
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method, xhr: req.headers['x-requested-with'], url: new URL(req.url, 'http://localhost') });
    res.setHeader('Content-Type', 'application/json');
    if (req.url.includes('codigo=22')) return res.end('{"edi_senha_ftp":"NAO-GRAVAR","incompleto":');
    if (req.url.includes('/pessoasv.php')) return res.end('[]');
    res.end(JSON.stringify({ edi_ftp_senha: 'NAO-GRAVAR', senhaAntiga: 'NAO-GRAVAR', extra: [{ password: 'NAO-GRAVAR', FTpPass: 'NAO-GRAVAR', token: 'NAO-GRAVAR', nome: 'Nome' }] }));
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const sessionFile = path.join(outDir, '.session.json');
  await writeFile(sessionFile, '{}');
  await run({ ...config, outDir, sessionFile, delayMs: 0, baseUrl: `http://127.0.0.1:${server.address().port}` }, {
    only: ['pessoa_detalhe', 'cliente_detalhe', 'cliente_vinculos', 'motorista_detalhe', 'usuarios'], out: quiet,
  });
  assert.ok(seen.every((item) => item.method === 'GET' && item.xhr === 'XMLHttpRequest'));
  const params = (path, key) => seen.filter(({ url }) => url.pathname === path).map(({ url }) => url.searchParams.get(key));
  assert.deepEqual(params('/mobile/clientes/json/acha.php', 'codigo'), ['21', '22']);
  assert.deepEqual(params('/mobile/clientes/json/pessoasv.php', 'cliente'), ['21', '22']);
  assert.deepEqual(params('/mobile/motoristas/json/acha.php', 'pessoa'), ['123456789']); // o Lonngren só acha o motorista pelo CPF sem zeros à esquerda
  assert.deepEqual(params('/mobile/pessoas/json/acha.php', 'documento'), ['123456789']);
  assert.deepEqual(params('/mobile/pessoas/json/acha.php', 'pessoaid'), ['19']);
  const detail = await readFile(path.join(outDir, 'cliente_detalhe', 'id-21.json'), 'utf8');
  assert.deepEqual(JSON.parse(detail), { edi_ftp_senha: '[removido]', senhaAntiga: '[removido]', extra: [{ password: '[removido]', FTpPass: '[removido]', token: '[removido]', nome: 'Nome' }] });
  assert.deepEqual(await readdir(path.join(outDir, 'cliente_detalhe')), ['id-21.json']);
  assert.doesNotMatch(await readFile(path.join(outDir, 'usuarios', 'all.json'), 'utf8'), /NAO-GRAVAR/);
  const entries = await manifestOf(outDir);
  assert.ok(entries.some((entry) => entry.job === 'cliente_detalhe' && entry.id === 'id-22' && entry.reason === 'json-ilegivel' && !entry.ok));
  assert.doesNotMatch(JSON.stringify(entries), /NAO-GRAVAR/);
});

test('guarda: lista fechada, só GET, palavras de ação no caminho, no nome e no valor de controle', () => {
  const guard = createGuard({ baseUrl: 'https://legado.test', jobs: [{ name: 'pessoas', path: '/api/pessoas/lista' }, { name: 'viagem', path: '/api/viagens/{id}' }] });
  assert.equal(guard.check('https://legado.test/api/pessoas/lista?pagina=2'), 'pessoas');
  assert.equal(guard.check('https://legado.test/api/viagens/123'), 'viagem');
  assert.throws(() => guard.check('https://legado.test/api/pessoas/lista', 'POST'), GuardError);
  assert.throws(() => guard.check('https://outro.test/api/pessoas/lista'), /Origem/);
  assert.throws(() => guard.check('https://legado.test/api/pedidos/lista'), /fora da lista fechada/);
  assert.throws(() => guard.check('https://legado.test/api/pessoas/lista?acao=excluir'), /exclu/);
  assert.equal(actionWordIn('https://x.test/api/postos?dt_criacao=1&renovacao=2'), null);
  assert.ok(actionWordIn('https://x.test/api/nfe/gera_pedido'));
  assert.throws(() => createGuard({ baseUrl: 'https://l.test', jobs: [{ name: 'x', path: '/api/cte/cancelar' }] }), /recusado/);
  assert.throws(() => createGuard({ baseUrl: 'https://l.test', jobs: [{ name: 'x', path: '/api/xml/gera_zip', reviewedReadOnly: { words: ['gera_'] } }] }), /reason/);
  const reviewed = createGuard({ baseUrl: 'https://l.test', jobs: [{ name: 'xml', path: '/api/xml/gera_zip', reviewedReadOnly: { words: ['gera_'], reason: 'só baixa o zip dos XML do mês' } }] });
  assert.equal(reviewed.check('https://l.test/api/xml/gera_zip?mes=1'), 'xml');
});

test('guarda: jobs no mesmo caminho usam a própria revisão e não ampliam a lista fechada', async (t) => {
  const baseUrl = 'https://legado.test';
  const path = '/api/xml.php';
  const regular = { name: 'consulta', path };
  const reviewed = {
    name: 'lote', path, query: { acao: 'gera_zip' },
    reviewedReadOnly: { words: ['gera_'], reason: 'só baixa o zip dos XML do mês' },
  };
  const url = `${baseUrl}${path}?acao=gera_zip`;
  const guard = createGuard({ baseUrl, jobs: [regular, reviewed] });
  assert.throws(() => guard.check(url), /gera_/);
  assert.equal(guard.check(url, 'GET', reviewed.name), reviewed.name);
  assert.throws(() => guard.check(url, 'GET', 'desconhecido'), /fora da lista fechada/);
  assert.throws(() => guard.check(`${baseUrl}/outra.php`, 'GET', reviewed.name), /fora da lista fechada/);
  const reversed = createGuard({ baseUrl, jobs: [reviewed, regular] });
  assert.throws(() => reversed.check(url, 'GET', regular.name), /gera_/);
  assert.throws(() => createGuard({ baseUrl, jobs: [regular, { ...reviewed, name: regular.name }] }), /Nome de job repetido/);

  const outDir = await outputDir(t);
  const seen = [];
  await run({ baseUrl, outDir, delayMs: 0, jobs: [regular, reviewed] }, {
    only: [reviewed.name], out: quiet, contextFactory: stubContext((u) => { seen.push(u.href); return 'ok'; }),
  });
  assert.deepEqual(seen, [url]);
});

test('plano: um pedido por mês com datas BR ou ISO', () => {
  assert.equal(monthsBetween('2025-11', '2026-02').length, 4);
  const units = expandJob({ name: 'ctes', path: '/api/cte', query: { de: '{inicio}', ate: '{fim}' }, split: { type: 'months', from: '2024-02', to: '2024-02' } });
  assert.deepEqual(units, [{ key: '2024-02', path: '/api/cte', query: { de: '01/02/2024', ate: '29/02/2024' } }]);
});

test('plano: mês × id de outro job (XML por emitente e por mês)', () => {
  const units = expandJob({ name: 'xml', path: '/api/xmls.php', query: { empresa: '{id}', de: '{inicio}' }, split: { type: 'months', from: '2026-01', to: '2026-02', forEachId: { fromJob: 'empresas', idField: 'codigo' } } }, { __ids: ['1', '7'] });
  assert.deepEqual(units.map((u) => [u.key, u.query.empresa, u.query.de]), [['1-2026-01', '1', '01/01/2026'], ['1-2026-02', '1', '01/02/2026'], ['7-2026-01', '7', '01/01/2026'], ['7-2026-02', '7', '01/02/2026']]);
});

test('executor: pagina até vazio, mês a mês, detalhe por id, retoma sem rebaixar e para quando a sessão vence', async () => {
  let calls = [];
  let sessionValid = true;
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    calls.push(u.pathname + u.search);
    if (req.method !== 'GET') { res.writeHead(500); return res.end(); }
    if (!sessionValid) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>login</html>'); }
    res.setHeader('content-type', 'application/json');
    if (u.pathname === '/api/viagens') {
      const p = Number(u.searchParams.get('pagina'));
      return res.end(JSON.stringify({ total: 3, dados: p === 1 ? [{ id: 7 }, { id: 8 }] : p === 2 ? [{ id: 9 }] : [] }));
    }
    if (u.pathname.startsWith('/api/viagens/')) return res.end(JSON.stringify({ id: u.pathname.split('/').pop(), itens: [] }));
    if (u.pathname === '/api/cte') {
      // O servidor tem de receber a data e o filtro JSON exatamente como o legado espera (sem dupla codificação).
      if (!/^2026-0[1-3]-01$/.test(u.searchParams.get('de') ?? '') || u.searchParams.get('rota') !== '{"codigo":"*"}') { res.writeHead(400); return res.end('parametro'); }
      return res.end(JSON.stringify({ lista: [{ chave: u.searchParams.get('de') }] }));
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'legado-'));
  const contextFactory = async () => ({
    get: async (url) => { const r = await fetch(url, { redirect: 'manual' }); const buf = Buffer.from(await r.arrayBuffer()); return { status: () => r.status, body: async () => buf, headers: () => Object.fromEntries(r.headers) }; },
    dispose: async () => {},
  });
  const quiet = { log: () => {}, warn: () => {} };
  const config = {
    baseUrl, outDir, delayMs: 0, maxPages: 50,
    jobs: [
      { name: 'viagens', path: '/api/viagens', format: 'json', listPath: 'dados', paginate: { param: 'pagina', start: 1 } },
      { name: 'viagem_detalhe', path: '/api/viagens/{id}', format: 'json', split: { type: 'ids', fromJob: 'viagens', listPath: 'dados', idField: 'id' } },
      { name: 'ctes', path: '/api/cte', format: 'json', listPath: 'lista', query: { de: '{inicio}', ate: '{fim}', rota: '{"codigo":"*"}' }, split: { type: 'months', from: '2026-01', to: '2026-03', dateFormat: 'iso' } },
    ],
  };
  try {
    await run(config, { contextFactory, out: quiet });
    assert.deepEqual((await readdir(path.join(outDir, 'viagens'))).sort(), ['all-p1.json', 'all-p2.json']);
    assert.deepEqual((await readdir(path.join(outDir, 'viagem_detalhe'))).sort(), ['id-7.json', 'id-8.json', 'id-9.json']);
    assert.equal((await readdir(path.join(outDir, 'ctes'))).length, 3);
    const manifest = (await readFile(path.join(outDir, 'manifest.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(manifest.filter((m) => m.ok && !m.empty).every((m) => /^[0-9a-f]{64}$/.test(m.sha256)));

    calls = [];
    await run(config, { contextFactory, out: quiet }); // retomada: só a página vazia é consultada de novo
    assert.deepEqual(calls, ['/api/viagens?pagina=3']);

    sessionValid = false;
    await rm(path.join(outDir, 'ctes'), { recursive: true });
    await assert.rejects(() => run({ ...config, jobs: [{ ...config.jobs[2], name: 'ctes2' }] }, { contextFactory, out: quiet }), /Sessão expirada/);
  } finally {
    server.close();
    await rm(outDir, { recursive: true, force: true });
  }
});

test('HAR → rascunho de configuração: junta por caminho, ids viram {id}, descarta ações e estáticos', async () => {
  const { harToConfig } = await import('./har-to-config.mjs');
  const entry = (method, url, mimeType, size = 10) => ({ request: { method, url }, response: { content: { mimeType, size } } });
  const config = harToConfig({ log: { entries: [
    entry('GET', 'https://legado.test/api/pessoas?pagina=1', 'application/json', 100),
    entry('GET', 'https://legado.test/api/pessoas?pagina=2', 'application/json', 900),
    entry('GET', 'https://legado.test/api/viagens/123/itens', 'application/json'),
    entry('GET', 'https://legado.test/api/viagens/456/itens', 'application/json'),
    entry('GET', 'https://legado.test/api/nfe/gera_pedido?chave=1', 'application/json'),
    entry('GET', 'https://legado.test/app/main.js', 'application/javascript'),
    entry('POST', 'https://legado.test/api/login', 'application/json'),
    entry('GET', 'https://legado.test/api/cte/xml_lote?mes=10', 'application/zip'),
  ] } });
  assert.equal(config.baseUrl, 'https://legado.test');
  assert.deepEqual(config.jobs.map((j) => j.path), ['/api/pessoas', '/api/viagens/{id}/itens', '/api/cte/xml_lote']);
  assert.deepEqual(config.jobs[0].query, { pagina: '2' });
  assert.equal(config.jobs[2].ext, 'zip');
  assert.ok(config.descartados['/api/nfe/gera_pedido']);
  createGuard(config); // o rascunho já passa na guarda
});

test('login automático pelo formulário e reentrada quando o legado responde "sessão expirou" com HTTP 200', async () => {
  const { loginWithForm } = await import('./session.mjs');
  let validSession = null;
  let logins = 0;
  let served = 0;
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const cookie = req.headers.cookie ?? '';
    if (u.pathname === '/mobile/' && req.method === 'GET') {
      res.setHeader('set-cookie', 'PHPSESSID=s' + (logins + 1) + '; path=/');
      return res.end("<script>var js_p455='TOK123';</script>");
    }
    if (u.pathname === '/mobile/login2021.php' && req.method === 'POST') {
      let raw = ''; for await (const c of req) raw += c;
      const b = JSON.parse(raw);
      if (b.usuario !== 'op@tsm' || b.senha !== 'segredo' || b.p455 !== 'TOK123' || !cookie.includes('PHPSESSID=')) { res.end(JSON.stringify({ erro: '1', mensagem: 'inválido' })); return; }
      logins++; validSession = cookie.match(/PHPSESSID=([^;]+)/)[1];
      return res.end(JSON.stringify({ erro: '0' }));
    }
    if (u.pathname === '/mobile/pedidos/json/lista_pedidos.php') {
      res.setHeader('content-type', 'application/json');
      if (!validSession || !cookie.includes(`PHPSESSID=${validSession}`)) return res.end(JSON.stringify([{ nome: 'Sua sessão expirou' }]));
      served++;
      if (served === 1) validSession = null; // a sessão cai depois do primeiro mês
      return res.end(JSON.stringify([{ codigo: served, totregs: 1 }]));
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'legado-login-'));
  const config = {
    baseUrl, outDir, sessionFile: path.join(outDir, '.session.json'), delayMs: 0, maxPages: 5, expiredPattern: '"nome"\\s*:\\s*"[^"]*expirou',
    login: { page: '/mobile/', tokenRegex: "js_p455='([^']*)", path: '/mobile/login2021.php', tokenField: 'p455', okField: 'erro', okValue: '0' },
    jobs: [{ name: 'pedidos', path: '/mobile/pedidos/json/lista_pedidos.php', format: 'json', listPath: '', query: { data1: '{inicio}', data2: '{fim}' }, split: { type: 'months', from: '2026-01', to: '2026-02' } }],
  };
  const env = { LEGADO_USUARIO: 'op@tsm', LEGADO_SENHA: 'segredo' };
  const quiet = { log: () => {}, warn: () => {} };
  try {
    await assert.rejects(() => loginWithForm(config, { LEGADO_USUARIO: 'op@tsm', LEGADO_SENHA: 'errada' }), /recusado/);
    await assert.rejects(() => loginWithForm(config, {}), /LEGADO_USUARIO/);
    await loginWithForm(config, env);
    assert.ok(!(await readFile(config.sessionFile, 'utf8')).includes('segredo'));
    await run(config, { out: quiet, relogin: () => loginWithForm(config, env) });
    assert.deepEqual((await readdir(path.join(outDir, 'pedidos'))).sort(), ['2026-01.json', '2026-02.json']);
    assert.equal(logins, 2);
    // Sem login automático, a sessão vencida para a execução com aviso claro.
    validSession = null;
    await assert.rejects(() => run({ ...config, jobs: [{ ...config.jobs[0], name: 'pedidos2' }] }, { out: quiet }), /Sessão expirada/);
  } finally {
    server.close();
    await rm(outDir, { recursive: true, force: true });
  }
});

test('reparo do JSON do legado: aspas sem escape, controle cru e latin1', async () => {
  const { repairLegacyJson } = await import('./repair.mjs');
  const broken = '[{"codigo": "1", "nome": "A.B. ACME "MATRIZ"", "obs": "linha1\nlinha2\tx"}, {"codigo": "2", "nome": "SAO "JOAO", LTDA", "uf": "MA"}, {"totregs": 2}]';
  const parsed = JSON.parse(repairLegacyJson(broken));
  assert.equal(parsed[0].nome, 'A.B. ACME "MATRIZ"');
  assert.equal(parsed[0].obs, 'linha1\nlinha2\tx');
  assert.equal(parsed[1].nome, 'SAO "JOAO", LTDA');
  assert.equal(parsed[2].totregs, 2);
  const latin = Buffer.from('[{"nome": "S\xc3O JO\xc3O"}]', 'latin1');
  assert.equal(JSON.parse(repairLegacyJson(latin))[0].nome, 'SÃO JOÃO');
  assert.equal(repairLegacyJson('{"a": 1, "b": [1, 2]}'), '{"a": 1, "b": [1, 2]}');
});

test('detalhes por id: repara arquivos, combina origens, filtra, junta por id ou campo e guarda a associação', async (t) => {
  const outDir = await outputDir(t);
  const fixtures = [
    ['origem', '01-ilegivel.json', '{'],
    ['origem', 'id-7.json', Buffer.from('{"imagemid": 51, "pedido": 7, "temImagens": "1", "dados": {"legenda": "José "foto""}}', 'latin1')],
    ['extras', 'all.json', JSON.stringify([
      { imagemid: '51', pedido: 7, temImagens: 1 },
      { imagemid: 52, pedido: 777, temImagens: '2', dados: { legenda: 'foto / entrega' } },
      { imagemid: 53, pedido: 404, temImagens: '1' },
      { imagemid: 53, pedido: 404, temImagens: '1' },
      { imagemid: 54, pedido: 7, temImagens: '0' },
      { imagemid: 55, pedido: 7 },
    ])],
    ['pessoas', 'id-7-p1.json', '{"anomes": "202611", "md5_rand": "abc"}'],
    ['pessoas', 'id-9.json', '{"codigo": 777, "anomes": "202612", "md5_rand": "def"}'],
  ];
  for (const [job, file, body] of fixtures) {
    const dir = path.join(outDir, job);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, file), body);
  }
  const config = {
    baseUrl: 'https://legado.test', outDir, delayMs: 0,
    jobs: [{
      name: 'imagem', path: '/mobile/includes/imagens/{idalfa}/pedidos/{anomes}/{id}_{md5}.jpg',
      format: 'file', ext: 'jpg', expect: 'jpg', vars: { idalfa: 'tsm' },
      query: { legenda: '{legenda}' }, fileRef: 'pedido:{pedido}',
      split: {
        type: 'ids', fromJob: ['origem', 'extras'], listPath: '', idField: 'imagemid',
        where: { temImagens: '^[1-9]' }, fields: { legenda: 'dados.legenda' },
        lookup: { job: 'pessoas', on: 'pedido', key: 'codigo', fields: { anomes: 'anomes', md5: 'md5_rand' } },
      },
    }],
  };
  const calls = [];
  const warnings = [];
  const rows = [];
  await run(config, {
    contextFactory: stubContext((url) => { calls.push([url.pathname, url.searchParams.get('legenda')]); return [0xff, 0xd8]; }),
    out: { ...quiet, warn: (message) => warnings.push(message) },
  });
  assert.deepEqual(calls, [
    ['/mobile/includes/imagens/tsm/pedidos/202611/51_abc.jpg', 'José "foto"'],
    ['/mobile/includes/imagens/tsm/pedidos/202612/52_def.jpg', 'foto / entrega'],
  ]);
  assert.deepEqual((await readdir(path.join(outDir, 'imagem'))).sort(), ['id-51.jpg', 'id-52.jpg']);
  assert.ok(warnings.some((line) => line.includes('01-ilegivel.json')));
  assert.equal(warnings.filter((line) => line.includes('id-53')).length, 1);
  assert.match(warnings.at(-1), /1 itens pulados/);
  const manifest = await manifestOf(outDir);
  assert.deepEqual(manifest.filter((row) => row.ok).map(({ id, fields, ref }) => ({ id, fields, ref })), [
    { id: 'id-51', fields: { pedido: 7, legenda: 'José "foto"', anomes: '202611', md5: 'abc' }, ref: 'pedido:7' },
    { id: 'id-52', fields: { pedido: 777, legenda: 'foto / entrega', anomes: '202612', md5: 'def' }, ref: 'pedido:777' },
  ]);
  assert.equal(manifest.filter((row) => !row.ok && row.reason === 'juncao-ausente').length, 1);
  await status(config, { out: { log: (line) => rows.push(line) } });
  assert.match(rows[0], /1 pulados por falta de junção/);
});

test('expect: recusa HTML e conteúdo trocado, mantém bytes originais e tenta o item recusado de novo', async (t) => {
  const outDir = await outputDir(t);
  const contents = new Map([
    ['xml', '\uFEFF<?xml version="1.0"?><cteProc/>'],
    ['pdf', '%PDF-1.7'],
    ['zip', 'PK'],
    ['jpg', [0xff, 0xd8]],
    ['png', [0x89, 0x50, 0x4e, 0x47]],
    ['html', '<!DOCTYPE HTML><html><body>Falha</body></html>'],
    ['errado', '%PDF-1.7'],
  ]);
  const config = {
    baseUrl: 'https://legado.test', outDir, delayMs: 0,
    jobs: [...contents.keys()].map((name) => ({
      name, path: `/${name}`, format: 'file', expect: { html: 'xml', errado: 'jpg' }[name] ?? name,
      ext: { html: 'xml', errado: 'jpg' }[name] ?? name,
    })),
  };
  const calls = [];
  const contextFactory = stubContext((url) => {
    const name = url.pathname.slice(1);
    calls.push(name);
    return contents.get(name);
  });
  await run(config, { contextFactory, out: quiet });
  assert.deepEqual(calls, [...contents.keys()]);
  assert.deepEqual((await readdir(outDir)).sort(), ['jpg', 'manifest.jsonl', 'pdf', 'png', 'xml', 'zip']);
  for (const ext of ['xml', 'pdf', 'zip', 'jpg', 'png']) {
    assert.deepEqual(await readFile(path.join(outDir, ext, `all.${ext}`)), Buffer.from(contents.get(ext)));
  }
  const manifest = await manifestOf(outDir);
  assert.deepEqual(manifest.filter((row) => !row.ok).map(({ job, reason }) => [job, reason]),
    [['html', 'conteudo-inesperado'], ['errado', 'conteudo-inesperado']]);
  const rows = [];
  await status(config, { out: { log: (line) => rows.push(line) } });
  assert.equal(rows.filter((line) => line.includes('1 recusados por conteúdo')).length, 2);
  calls.length = 0;
  contents.set('errado', [0xff, 0xd8]);
  await run(config, { contextFactory, out: quiet });
  assert.deepEqual(calls, ['html', 'errado']);
  assert.deepEqual(await readFile(path.join(outDir, 'errado', 'all.jpg')), Buffer.from([0xff, 0xd8]));
});

test('job binário reconhece a página de login e repete a unidade após reentrada', async (t) => {
  const outDir = await outputDir(t);
  const config = {
    baseUrl: 'https://legado.test', outDir, delayMs: 0,
    jobs: [{ name: 'dacte', path: '/dacte.php', format: 'file', ext: 'pdf', expect: 'pdf' }],
  };
  const form = '<html><input name="senha"></html>';
  await assert.rejects(() => run(config, { contextFactory: stubContext(() => form), out: quiet }), /Sessão expirada/);
  assert.deepEqual(await readdir(outDir), []);

  let logins = 0;
  const contextFactory = stubContext(() => logins ? '%PDF-1.7' : `<HTML>${' '.repeat(5000)}<script>js_p455 = 'token'</script></HTML>`);
  await run(config, { contextFactory, out: quiet, relogin: async () => { logins++; } });
  assert.equal(logins, 1);
  assert.equal(await readFile(path.join(outDir, 'dacte', 'all.pdf'), 'utf8'), '%PDF-1.7');
  assert.deepEqual((await manifestOf(outDir)).map(({ ok }) => ok), [true]);
});

test('sync refaz a janela de meses, filtra tiers e busca detalhes novos, alterados ou abertos', async (t) => {
  const outDir = await outputDir(t);
  const now = new Date('2026-02-07T12:00:00Z');
  const monthly = { type: 'months', from: '2025-01', to: '2025-12' };
  const jobs = [
    { name: 'pedidos', path: '/read-orders', format: 'json', split: monthly, syncMonths: 1, sync: 'hourly', query: { inicio: '{inicio}' } },
    { name: 'financeiro', path: '/read-invoices', format: 'json', split: monthly, syncMonths: 2, sync: 'hourly', query: { inicio: '{inicio}' } },
    { name: 'detalhes', path: '/read-detail', format: 'json', sync: 'hourly', query: { id: '{id}' },
      split: { type: 'ids', fromJob: 'pedidos', idField: 'codigo', refreshWhile: {
        dateField: 'dtsolic', refreshDays: 7, anyOf: [{ status: '^(?!C$|F$).*$' }],
      } } },
    { name: 'cat', path: '/read-cat', format: 'json', sync: 'daily' },
    { name: 'cadastros', path: '/read-registry', format: 'json', sync: 'daily', paginate: { param: 'page' } },
    { name: 'disabled', path: '/read-disabled', format: 'json', sync: false },
  ];
  const config = { outDir, baseUrl: 'https://fixture.test', delayMs: 0, maxPages: 5, jobs };
  const requests = [];
  const orders = [
    { codigo: '1', dtsolic: '01/02/2026', status: '' },
    { codigo: '2', dtsolic: '03/02/2026', status: 'F' },
    { codigo: '3', dtsolic: '04/02/2026', status: 'C' },
    { codigo: '4', dtsolic: '30/01/2026', status: '' },
  ];
  const contextFactory = stubContext((url) => {
    requests.push(url);
    if (url.pathname === '/read-orders' && url.searchParams.get('inicio') === '01/02/2026') return JSON.stringify(orders);
    if (url.pathname === '/read-registry' && url.searchParams.get('page') === '1') return '[{"id":"cad-1"}]';
    return '[]';
  });
  const params = (pathname, field) => requests.filter((url) => url.pathname === pathname).map((url) => url.searchParams.get(field));
  const stats = {};
  const hourly = { tier: 'hourly', now, contextFactory, out: quiet, stats };
  await run(config, hourly);
  assert.deepEqual(params('/read-orders', 'inicio'), ['01/01/2026', '01/02/2026']);
  assert.deepEqual(params('/read-invoices', 'inicio'), ['01/12/2025', '01/01/2026', '01/02/2026']);
  assert.deepEqual(params('/read-detail', 'id'), ['1', '2', '3', '4']);
  assert.equal(stats.requests, 9);
  assert.equal(stats.filesChanged, 9);
  const first = await manifestOf(outDir);
  assert.ok(first.find((entry) => entry.job === 'detalhes' && entry.id === 'id-2')?.srcHash);
  assert.ok(!requests.some((url) => /registry|disabled|cat/.test(url.pathname)));

  requests.length = 0;
  orders[1].status = 'C';
  orders.push({ codigo: '5', dtsolic: '05/02/2026', status: 'F' });
  await run(config, hourly);
  assert.deepEqual(params('/read-detail', 'id'), ['1', '2', '5']);
  assert.equal(stats.filesChanged, 2); // listagem alterada e detalhe novo
  const last = (await manifestOf(outDir)).findLast((entry) => entry.job === 'detalhes' && entry.id === 'id-2');
  assert.notEqual(last.srcHash, first.find((entry) => entry.job === 'detalhes' && entry.id === 'id-2').srcHash);
  assert.equal(last.changed, false);

  requests.length = 0;
  await run(config, { ...hourly, tier: 'daily' });
  assert.deepEqual(requests.map((url) => url.pathname), ['/read-cat', '/read-registry', '/read-registry']);
});

test('run e sync disputam uma trava e conseguem retomar uma trava de PID morto', async (t) => {
  const outDir = await outputDir(t);
  const config = { outDir, baseUrl: 'https://fixture.test', delayMs: 0, jobs: [{ name: 'cat', path: '/read', format: 'json', sync: 'daily' }] };
  const lockPath = path.join(outDir, 'extract.lock');
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const barrier = new Promise((resolve) => { release = resolve; });
  const first = run(config, { out: quiet, contextFactory: async () => {
    entered();
    await barrier;
    return stubContext(() => '[]')();
  } });
  await started;
  try {
    assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).pid, process.pid);
    await assert.rejects(run(config, { tier: 'daily', out: quiet }), /ocupado/i);
  } finally {
    release();
    await first;
  }
  await writeFile(lockPath, JSON.stringify({ pid: 2147483647, startedAt: new Date().toISOString() }));
  await run(config, { tier: 'daily', out: quiet, contextFactory: stubContext(() => '[]') });
  await assert.rejects(readFile(lockPath), { code: 'ENOENT' });
});
