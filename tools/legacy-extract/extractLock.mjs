import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

export class ExtractBusy extends Error {
  constructor() { super('Extrator ocupado.'); }
}

const absent = (error) => error.code === 'ENOENT';

// O PID pode ser reaproveitado após o deploy. Em Linux, confira também a identidade do processo.
async function processIdentity(pid) {
  if (process.platform !== 'linux') return null;
  try {
    const data = await readFile(`/proc/${pid}/stat`, 'utf8');
    return data.slice(data.lastIndexOf(') ') + 2).split(' ')[19];
  } catch (error) {
    if (absent(error)) return null;
    throw error;
  }
}

async function alive(owner) {
  if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) return false;
  try { process.kill(owner.pid, 0); } catch (error) { return error.code !== 'ESRCH'; }
  return !owner.identity || owner.identity === await processIdentity(owner.pid);
}

export async function withExtractLock(outDir, work) {
  await mkdir(outDir, { recursive: true });
  const lock = path.join(outDir, 'extract.lock');
  const owner = { pid: process.pid, startedAt: new Date().toISOString(), identity: await processIdentity(process.pid), token: randomUUID() };
  for (;;) {
    let fd;
    try { fd = await open(lock, 'wx'); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const current = await readFile(lock, 'utf8').catch((error) => { if (absent(error)) return null; throw error; });
      if (current === null) continue;
      let existing;
      try { existing = JSON.parse(current); } catch {
        const info = await stat(lock).catch((error) => { if (absent(error)) return null; throw error; });
        if (!info) continue;
        if (Date.now() - info.mtimeMs < 30_000) throw new ExtractBusy();
      }
      if (await alive(existing)) throw new ExtractBusy();
      const claim = `${lock}.reclaim-${existing?.token?.replace(/[^a-z0-9-]/gi, '') || 'old'}`;
      let claimFd;
      try {
        claimFd = await open(claim, 'wx');
        if (await readFile(lock, 'utf8').catch((error) => { if (absent(error)) return null; throw error; }) === current) {
          await unlink(lock).catch((error) => { if (!absent(error)) throw error; });
        }
      } catch (error) {
        if (error.code === 'EEXIST') {
          const info = await stat(claim).catch((error) => { if (absent(error)) return null; throw error; });
          if (info && Date.now() - info.mtimeMs > 30_000) await unlink(claim).catch((error) => { if (!absent(error)) throw error; });
          else throw new ExtractBusy();
        } else throw error;
      } finally {
        if (claimFd) { await claimFd.close(); await unlink(claim).catch((error) => { if (!absent(error)) throw error; }); }
      }
      continue;
    }
    try { await fd.writeFile(JSON.stringify(owner)); }
    finally { await fd.close(); }
    break;
  }
  try { return await work(); }
  finally { await unlink(lock).catch((error) => { if (!absent(error)) throw error; }); }
}
