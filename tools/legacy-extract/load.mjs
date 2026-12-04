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
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from './extract.mjs';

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
  clientes_tsm: 'pedidos', pedidos: 'pedidos', ctes: 'ctes', viagens: 'viagens', faturas: 'financeiro_receitas',
};
const scripts = path.resolve(opt('--scripts', 'server/dist/scripts'));
const runScript = (name, argv) => {
  const js = path.join(scripts, `${name}.js`);
  const ts = path.join(scripts, `${name}.ts`);
  const [cmd, pre] = existsSync(js) ? ['node', [js]] : ['npx', ['tsx', ts]];
  const result = spawnSync(cmd, [...pre, ...argv], { stdio: 'inherit' });
  if (result.error) console.error(`  ${name}: ${result.error.message}`);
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
const jobs = onlyPromote ? [] : [...config.jobs].sort((a, b) => loadPhase(a) - loadPhase(b));
for (const job of jobs) {
  if (only && !only.includes(job.name)) continue;
  const dir = path.join(config.outDir, job.name);
  if (!existsSync(dir)) { console.log(`- ${job.name}: nada baixado`); continue; }
  console.log(`▶ ${job.name}`);
  if (job.ext === 'zip' || job.ext === 'xml') {
    let xmlDir = dir;
    if (job.ext === 'zip') {
      xmlDir = path.join(dir, '_xml');
      mkdirSync(xmlDir, { recursive: true });
      for (const zip of readdirSync(dir).filter((f) => f.endsWith('.zip'))) {
        const full = path.join(dir, zip);
        if (statSync(full).size === 0) continue; // emitente sem movimento no mês
        const r = spawnSync('unzip', ['-q', '-o', full, '-d', path.join(xmlDir, zip.replace(/\.zip$/, ''))], { stdio: 'inherit' });
        if (r.status !== 0) { console.error(`  zip ilegível: ${zip}${r.error ? ` (${r.error.message})` : ''}`); failed++; }
      }
    }
    const extra = job.ext === 'xml' && job.fiscalRef ? ['--legacy-ref-prefix', job.fiscalRef] : [];
    if (runScript('importExternalFiscal', [xmlDir, '--note', `legado ${job.name}`, '--report', path.join(dir, 'conferencia-fiscal.csv'), ...extra]) !== 0) failed++;
    continue;
  }
  if (fileExts.has(job.ext)) {
    // O manifesto guarda a referência resolvida. Os flags também permitem derivar refs simples
    // de arquivos que já estavam na pasta, desde que o id ou o campo de origem esteja disponível.
    const ref = /^([a-zA-Z0-9_-]+):\{([a-zA-Z_][a-zA-Z0-9_]*)\}$/.exec(job.fileRef ?? '');
    const extra = ref ? ['--ref-prefix', ref[1]] : [];
    if (ref && ref[2] !== 'id') extra.push('--ref-field', ref[2]);
    if (runScript('importLegacyFiles', [job.name, dir, ...extra]) !== 0) failed++;
    continue;
  }
  const extra = [
    ...(job.archiveWhole ? ['--whole'] : []),
    ...(job.archiveList ? ['--whole-list'] : []),
    ...(job.archiveFileKey ? ['--whole-key', job.archiveFileKey] : []),
    ...(job.archiveKey ? ['--key', job.archiveKey] : []),
    ...(job.metaKey ? ['--meta-key', job.metaKey] : []),
    ...(job.archiveIdField ? ['--id-from-filename', job.archiveIdField] : []),
  ];
  if (runScript('importLegacyArchive', [job.name, dir, ...extra]) !== 0) failed++;
}
if (promote && failed === 0) {
  const steps = Object.entries(PROMOTE_STEPS)
    .filter(([step, source]) => !only || only.includes(step) || [source].flat().some((entity) => only.includes(entity)))
    .map(([step]) => step);
  if (steps.length === 0) console.log('- promoção: nenhuma etapa ligada aos jobs escolhidos');
  else {
    console.log(`▶ promoção${dryRun ? ' (simulação)' : ''}: ${steps.join(', ')}`);
    const extra = [
      ...(dryRun ? ['--dry-run'] : []),
      ...['--report', '--from', '--hub-map'].flatMap((flag) => args.includes(flag) ? [flag, opt(flag)] : []),
    ];
    if (runScript('promoteLegacyArchive', ['--only', steps.join(','), ...extra]) !== 0) failed++;
  }
} else if (promote && failed) console.error('Promoção não executada: corrija as falhas do arquivamento e rode de novo (--only-promote).');
if (failed) { console.error(`${failed} etapa(s) não carregaram — veja as mensagens acima.`); process.exitCode = 1; }
