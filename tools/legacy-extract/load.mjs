#!/usr/bin/env node
/**
 * Carrega no TSM tudo que o extrator baixou:
 * - listagens e detalhes → Histórico do legado (`importLegacyArchive`), com a chave de cada job
 *   (`archiveKey`, pode ser composta), sem a linha de totais (`metaKey`) e, nos detalhes baixados por id,
 *   com o id de origem gravado em cada linha (`archiveIdField`) ou o objeto inteiro (`archiveWhole`);
 * - XMLs soltos e ZIPs de XML → arquivo fiscal externo (`importExternalFiscal`);
 * - PDFs e imagens → armazenamento de objetos e metadados no histórico (`importLegacyFiles`);
 * - por último, a PROMOÇÃO (`promoteLegacyArchive`): cadastros, pedidos, CT-e/minutas, viagens e faturas no TSM.
 *
 *   node tools/legacy-extract/load.mjs --config legado.config.json [--only pedidos,ctes] [--scripts server/dist/scripts]
 *        [--no-promote]                        só arquivar, sem promover
 *        [--only-promote] [--dry-run]          só promover (--dry-run simula e implica --only-promote)
 *        [--report promocao.csv]               relatório linha a linha da promoção (tem CPF/CNPJ: fora do git)
 *        [--from 2023-01-01] [--hub-map GRU=SP-GRU,MIN=SP-GRU,...]
 *
 * Usa DATABASE_URL do ambiente. Idempotente. Chave que não é única num arquivo → o importador recusa.
 * `--only` filtra os jobs e também as etapas da promoção que leem deles.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { syncWindow } from './syncPlan.mjs';
import { loadConfig, readManifest } from './extract.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`Informe um valor para ${name}.`);
  return value;
};

const config = await loadConfig(opt('--config', 'legado.config.json'));
const only = opt('--only')?.split(',');
const tier = opt('--tier');
const changedSince = opt('--changed-since');
const changedAt = changedSince && new Date(changedSince);
if (changedAt && !Number.isFinite(+changedAt)) throw new Error('Informe --changed-since como data ISO.');
const statsFile = opt('--stats-file');
const stats = { archive: {}, promotion: {} };
const changedFiles = new Map();
if (changedAt) {
  for (const entry of await readManifest(config.outDir)) {
    if (!entry.ok || !entry.file || (tier && entry.tier !== tier) || entry.changed === false || new Date(entry.at) < changedAt) continue;
    const dir = path.resolve(config.outDir, entry.job);
    const file = path.resolve(config.outDir, entry.file);
    if (path.dirname(file) !== dir || !existsSync(file)) continue;
    const files = changedFiles.get(entry.job) ?? new Set();
    files.add(file);
    changedFiles.set(entry.job, files);
  }
}
mkdirSync(config.outDir, { recursive: true });
const temporary = changedAt ? mkdtempSync(path.join(config.outDir, '.load-')) : null;
const dryRun = args.includes('--dry-run');
// Arquivar grava no banco e não tem simulação: --dry-run vale só para a promoção.
const onlyPromote = args.includes('--only-promote') || dryRun;
const promote = !args.includes('--no-promote');
// Etapa da promoção → listagem principal do legado de onde lê.
const PROMOTE_STEPS = {
  pessoas: 'pessoas', clientes: 'clientes', motoristas: 'motoristas', veiculos: 'veiculos', rotas: 'rotas',
  tarifas: 'tarifas', tabelas_clientes: 'tabelas_clientes', contatos: 'cotacoes', vendedores: 'vendedores',
  catalogos: ['cat_situacoes', 'cat_pagamentos', 'cat_atividades', 'cat_ocorrencias', 'cat_relacoes', 'cat_tipos_veiculo'],
  pessoas_detalhe: 'pessoa_detalhe', vendedores_detalhe: 'vendedor_detalhe',
  clientes_detalhe: ['cliente_detalhe', 'cliente_vinculos'], motoristas_detalhe: 'motorista_detalhe',
  veiculos_detalhe: 'veiculo_detalhe', usuarios: 'usuarios', agentes: 'agentes',
  clientes_tsm: 'pedidos', pedidos: ['pedidos', 'pedidos_canceladas', 'pedido_evolucao', 'pedido_pessoas', 'pedido_coleta', 'notas', 'viagens', 'viagem_itens', 'viagem_mdfes'], ctes: ['ctes', 'cte_xml', 'cte_xml_lote', 'pedidos'], viagens: ['viagens', 'viagens_canceladas', 'viagem_capa', 'viagem_itens', 'viagem_mdfes', 'mdfe_xml'], faturas: 'financeiro_receitas',
};
const scripts = path.resolve(opt('--scripts', 'server/dist/scripts'));
const runScript = (name, argv) => {
  const js = path.join(scripts, `${name}.js`);
  const ts = path.join(scripts, `${name}.ts`);
  const [cmd, pre] = existsSync(js) ? [process.execPath, [js]] : ['npx', ['tsx', ts]];
  const result = spawnSync(cmd, [...pre, ...argv], { stdio: statsFile ? 'ignore' : 'inherit' });
  if (result.error && !statsFile) console.error(`  ${name}: ${result.error.message}`);
  return result.status;
};

const fileExts = new Set(['pdf', 'jpg', 'png']);
function loadPhase(job) {
  if (fileExts.has(job.ext)) return 3;
  if (job.ext === 'xml' || job.ext === 'zip') return 2;
  if (job.split?.type === 'ids' || job.split?.forEachId || job.archiveWhole || job.archiveIdField) return 1;
  return 0;
}

let failed = 0;
try {
  const jobs = onlyPromote ? [] : [...config.jobs].sort((a, b) => loadPhase(a) - loadPhase(b));
  for (const job of jobs) {
    if (only && !only.includes(job.name)) continue;
    const dir = path.join(config.outDir, job.name);
    const files = changedFiles.get(job.name);
    if (temporary && !files?.size) continue;
    const listFile = temporary && path.join(temporary, 'files.json');
    const countsFile = temporary && path.join(temporary, 'counts.json');
    const listArgs = listFile ? ['--file-list', listFile] : [];
    if (listFile) writeFileSync(listFile, JSON.stringify([...files].sort()));
    if (countsFile && existsSync(countsFile)) rmSync(countsFile);
    if (!existsSync(dir)) { console.log(`- ${job.name}: nada baixado`); continue; }
    console.log(`▶ ${job.name}`);
    if (job.ext === 'zip' || job.ext === 'xml') {
      let xmlDir = dir;
      if (job.ext === 'zip') {
        xmlDir = temporary ? path.join(temporary, job.name) : path.join(dir, '_xml');
        mkdirSync(xmlDir, { recursive: true });
        for (const full of (files ? [...files] : readdirSync(dir).map((file) => path.join(dir, file))).filter((f) => f.endsWith('.zip'))) {
          const zip = path.basename(full);
          if (statSync(full).size === 0) continue; // emitente sem movimento no mês
          const r = spawnSync('unzip', ['-q', '-o', full, '-d', path.join(xmlDir, zip.replace(/\.zip$/, ''))], { stdio: statsFile ? 'ignore' : 'inherit' });
          if (r.status !== 0) { console.error(`  zip ilegível: ${zip}${r.error ? ` (${r.error.message})` : ''}`); failed++; }
        }
      }
      const extra = job.ext === 'xml' && job.fiscalRef ? ['--legacy-ref-prefix', job.fiscalRef] : [];
      if (runScript('importExternalFiscal', [xmlDir, '--note', `legado ${job.name}`, '--report', path.join(dir, 'conferencia-fiscal.csv'), ...extra, ...(job.ext === 'xml' ? listArgs : [])]) !== 0) failed++;
      continue;
    }
    if (fileExts.has(job.ext)) {
      // O manifesto guarda a referência resolvida. Os flags também permitem derivar refs simples
      // de arquivos que já estavam na pasta, desde que o id ou o campo de origem esteja disponível.
      const ref = /^([a-zA-Z0-9_-]+):\{([a-zA-Z_][a-zA-Z0-9_]*)\}$/.exec(job.fileRef ?? '');
      const extra = ref ? ['--ref-prefix', ref[1]] : [];
      if (ref && ref[2] !== 'id') extra.push('--ref-field', ref[2]);
      if (runScript('importLegacyFiles', [job.name, dir, ...extra, ...listArgs]) !== 0) failed++;
      continue;
    }
    const extra = [
      ...listArgs,
      ...(countsFile ? ['--counts-file', countsFile] : []),
      ...(['json', 'csv'].includes(job.format) ? ['--format', job.format] : []),
      ...(job.listPath && !job.archiveWhole ? ['--collection', job.listPath] : []),
      ...(job.split?.type === 'ids' && (job.archiveIdField || job.archiveWhole) ? ['--replace-id'] : []),
      ...(job.archiveWhole ? ['--whole'] : []),
      ...(job.archiveList ? ['--whole-list'] : []),
      ...(job.archiveFileKey ? ['--whole-key', job.archiveFileKey] : []),
      ...(job.archiveKey ? ['--key', job.archiveKey] : []),
      ...(job.metaKey ? ['--meta-key', job.metaKey] : []),
      ...(job.archiveIdField ? ['--id-from-filename', job.archiveIdField] : []),
    ];
    if (runScript('importLegacyArchive', [job.name, dir, ...extra]) !== 0) failed++;
    if (countsFile && existsSync(countsFile)) stats.archive[job.name] = JSON.parse(readFileSync(countsFile, 'utf8'));
  }
  if (promote && failed === 0) {
    const active = changedAt && new Set(config.jobs.filter((job) => (tier !== 'daily' && job.sync === 'hourly') || changedFiles.has(job.name)).map((job) => job.name));
    const steps = Object.entries(PROMOTE_STEPS)
      .filter(([step, source]) => !only || only.includes(step) || [source].flat().some((entity) => only.includes(entity)))
      .filter(([, source]) => !active || [source].flat().some((entity) => active.has(entity)))
      .map(([step]) => step);
    if (steps.length === 0) console.log('- promoção: nenhuma etapa ligada aos jobs escolhidos');
    else {
      console.log(`▶ promoção${dryRun ? ' (simulação)' : ''}: ${steps.join(', ')}`);
      const extra = [
        ...(dryRun ? ['--dry-run'] : []),
        ...['--report', '--from', '--hub-map'].flatMap((flag) => args.includes(flag) ? [flag, opt(flag)] : []),
      ];
      const tripRefreshDays = config.jobs.find((job) => job.name === 'viagem_capa')?.split?.refreshWhile?.refreshDays;
      if (!process.env.LEGADO_TRIP_OPEN_DAYS && tripRefreshDays !== undefined) extra.push('--trip-refresh-days', String(tripRefreshDays));
      const promotionFile = temporary && path.join(temporary, 'promotion.json');
      if (promotionFile) {
        const windows = Object.fromEntries(config.jobs.filter((job) => job.split?.type === 'months' && job.sync)
          .map((job) => [job.name, `${syncWindow(new Date(), job.syncMonths ?? config.syncMonths ?? 2).from}-01`]));
        const scopeFile = path.join(temporary, 'scope.json');
        writeFileSync(scopeFile, JSON.stringify({ changedSince, windows }));
        extra.push('--incremental', scopeFile, '--counts-file', promotionFile);
      }
      if (runScript('promoteLegacyArchive', ['--only', steps.join(','), ...extra]) !== 0) failed++;
      if (promotionFile && existsSync(promotionFile)) stats.promotion = JSON.parse(readFileSync(promotionFile, 'utf8'));
    }
  } else if (promote && failed) console.error('Promoção não executada: corrija as falhas do arquivamento e rode de novo (--only-promote).');
} finally {
  if (statsFile) writeFileSync(statsFile, JSON.stringify(stats));
  if (temporary) rmSync(temporary, { recursive: true, force: true });
}
if (failed) { console.error(`${failed} etapa(s) não carregaram — veja as mensagens acima.`); process.exitCode = 1; }
