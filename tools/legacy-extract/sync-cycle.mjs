import { appendFile, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extract, loadConfig } from './extract.mjs';
import { ExtractBusy, withExtractLock } from './extractLock.mjs';
import { loginWithForm } from './session.mjs';

const tools = path.dirname(fileURLToPath(import.meta.url));
const [mode, configFile, tier, trigger, scheduleActive] = process.argv.slice(2);
const config = await loadConfig(configFile);
const data = path.dirname(configFile);
const runLog = path.join(data, 'run.log');
const lastOnly = path.join(data, 'last-only.txt');
const checkpoint = path.join(data, 'sync-pending.json');
const scripts = process.env.LEGADO_SCRIPTS ?? '/app/dist/scripts';
const login = () => loginWithForm(config);
const optionalRead = (file) => readFile(file, 'utf8').catch((error) => { if (error.code === 'ENOENT') return null; throw error; });

function record(stage, id, ...values) {
  const result = spawnSync(process.execPath, [path.join(scripts, 'recordLegacySyncRun.js'), stage, id, ...values], { stdio: 'ignore' });
  if (result.status !== 0) throw new Error('Não foi possível gravar a rodada no banco.');
}

async function atomicWrite(file, data) {
  const temporary = `${file}.part`;
  await writeFile(temporary, data, { mode: 0o600 });
  await rename(temporary, file);
}

async function lastRunLine() {
  let fd;
  try { fd = await open(runLog, 'r'); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  try {
    const { size } = await fd.stat();
    const buffer = Buffer.alloc(Math.min(size, 4096));
    await fd.read(buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString('utf8').trimEnd().split('\n').at(-1);
  } finally { await fd.close(); }
}

async function completeExtraction() {
  await withExtractLock(config.outDir, async () => {
    if (tier !== undefined) await atomicWrite(lastOnly, tier + '\n');
    const raw = await optionalRead(lastOnly);
    const only = raw?.trim().split(',').filter(Boolean);
    await appendFile(runLog, `inicio=${new Date().toISOString()}\n`);
    let exit = 1;
    try {
      await login();
      await extract(config, { only: only?.length ? only : undefined, relogin: login });
      exit = 0;
    } catch {
      await appendFile(runLog, 'Falha na extração completa.\n');
      throw new Error('Falha na extração completa.');
    } finally {
      await appendFile(runLog, `fim=${exit}\n`);
    }
  });
}

async function resumeExtraction() {
  const fd = openSync(runLog, 'a');
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'full', configFile], {
      detached: true, stdio: ['ignore', fd, fd],
    });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
  } finally {
    closeSync(fd);
  }
}

async function cycle() {
  if (!['hourly', 'daily'].includes(tier) || !['manual', 'schedule'].includes(trigger)) throw new Error('Tier ou gatilho inválido.');
  const id = randomUUID();
  const metrics = { requests: 0, filesChanged: 0 };
  const resultFile = path.join(data, `sync-${id}.json`);
  let failure = 'Falha ao iniciar a rodada.';
  let status = 'FAILED';
  let retryFull = false;
  record('start', id, tier, trigger, scheduleActive === 'true' ? 'true' : 'false');
  try {
    await withExtractLock(config.outDir, async () => {
      record('recover', id);
      const oldLog = await lastRunLine();
      if (oldLog && !/^fim=\d+$/.test(oldLog) && await optionalRead(lastOnly) !== null) {
        retryFull = true;
        status = 'SKIPPED';
        failure = 'Extração completa interrompida. Retomada solicitada.';
        return;
      }
      const pending = JSON.parse(await optionalRead(checkpoint) ?? '{}');
      const startedAt = new Date().toISOString();
      pending[tier] ??= startedAt;
      await atomicWrite(checkpoint, JSON.stringify(pending));
      failure = 'Falha na autenticação do Lonngren.';
      await login();
      failure = 'Falha ao baixar arquivos do Lonngren.';
      await extract(config, { tier, relogin: login, stats: metrics, out: { log() {}, warn() {} } });
      failure = 'Falha ao arquivar ou promover os arquivos da rodada.';
      const reports = path.join(data, 'sync-reports');
      await mkdir(reports, { recursive: true, mode: 0o700 });
      const result = spawnSync(process.execPath, [
        path.join(tools, 'load.mjs'), '--config', configFile, '--scripts', scripts, '--changed-since', pending[tier], '--tier', tier, '--stats-file', resultFile, '--report', path.join(reports, `${id}.csv`),
      ], { stdio: 'ignore' });
      if (result.status !== 0) throw new Error(failure);
      if (metrics.failures) {
        failure = 'Falha ao baixar arquivos do Lonngren.';
        throw new Error(failure);
      }
      delete pending[tier];
      await atomicWrite(checkpoint, JSON.stringify(pending));
      status = 'SUCCEEDED';
      failure = '';
    });
    if (retryFull) await resumeExtraction();
  } catch (error) {
    if (error instanceof ExtractBusy) {
      status = 'SKIPPED';
      failure = 'Extrator ocupado com outra execução.';
    } else if (retryFull) {
      status = 'FAILED';
      failure = 'Falha ao relançar a extração completa.';
    }
  }
  record('finish', id, status, String(metrics.requests), String(metrics.filesChanged), resultFile, failure);
  await unlink(resultFile).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  console.log(`Sincronização ${tier} ${status}: ${metrics.requests} requisições, ${metrics.filesChanged} arquivos novos ou alterados.`);
  if (status === 'FAILED') {
    console.error(failure);
    process.exitCode = 1;
  }
}

if (mode === 'full') {
  try {
    await completeExtraction();
  } catch (error) {
    process.exitCode = error instanceof ExtractBusy ? 3 : 1;
  }
} else if (mode === 'sync') {
  try { await cycle(); }
  catch { console.error('Falha no registro da rodada de sincronização.'); process.exitCode = 1; }
} else {
  throw new Error('Use full ou sync.');
}
