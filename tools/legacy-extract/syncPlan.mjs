import { createHash } from 'node:crypto';

const DAY_MS = 86_400_000;

export function syncWindow(now, months) {
  if (!Number.isInteger(months) || months < 0 || months > 120) throw new Error('syncMonths deve ser um inteiro entre 0 e 120.');
  const local = new Date(now.getTime() - 3 * 3600_000);
  const first = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - months, 1));
  return { from: first.toISOString().slice(0, 7), to: local.toISOString().slice(0, 7) };
}

export function sourceHash(value) {
  const canonical = JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
    : item);
  return createHash('sha256').update(canonical).digest('hex');
}

function day(value) {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s|$)/.exec(String(value ?? '').trim());
  if (!match) return null;
  const iso = `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
  const parsed = new Date(`${iso}T03:00:00Z`);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === iso ? +parsed : null;
}

/** Cada alternativa é um conjunto de campos que devem casar. Campo ausente equivale a vazio. */
export function refreshWhile(rule, item, now) {
  if (!rule) return false;
  const at = day(item[rule.dateField]);
  const today = Math.floor((+now - 3 * 3600_000) / DAY_MS) * DAY_MS + 3 * 3600_000;
  if (at === null || at > today || at < today - rule.refreshDays * DAY_MS) return false;
  return rule.anyOf.some((conditions) => Object.entries(conditions).every(([field, pattern]) =>
    new RegExp(pattern, 'i').test(String(item[field] ?? '').trim())));
}

export const requiresDetail = (previous, source, rule, now) =>
  !previous || previous.srcHash !== source.hash || refreshWhile(rule, source.row, now);

export const tierIncludes = (job, tier) => job.sync === tier
  && (!job.paginate || job.split?.type === 'months' || tier === 'daily');

// Os caminhos, parâmetros e vínculos continuam vindo da configuração revisada do cliente.
const hourlyJobs = /^(?:pedidos|pedidos_canceladas|notas|ctes|cte_.*|dacte|financeiro_receitas|viagens|viagens_canceladas|viagem_.*|mdfe_.*|cotacoes|coletas|pedido_.*)$/;
const dailyJobs = /^(?:pessoas|pessoa_detalhe|clientes|cliente_detalhe|cliente_vinculos|motoristas|motorista_detalhe|veiculos|veiculo_detalhe|vendedores|vendedor_detalhe|rotas|tarifas|tabelas_clientes|empresas|usuarios|agentes|cat_.*)$/;

export function applySyncDefaults(job) {
  job.sync ??= hourlyJobs.test(job.name) ? 'hourly' : dailyJobs.test(job.name) ? 'daily' : false;
  if (job.name === 'financeiro_receitas') job.syncMonths ??= 12;
  if (job.sync !== 'hourly' || job.split?.type !== 'ids' || job.split.refreshWhile !== undefined) return;
  if (/^pedido_/.test(job.name)) {
    job.split.refreshWhile = {
      // Evolução e fotos mudam até a entrega (comprovante): 30 dias; pessoas/coleta mudam pouco depois de criadas.
      dateField: 'dtsolic', refreshDays: /^pedido_(?:evolucao|imagens)$/.test(job.name) ? 30 : 7,
      anyOf: [{ status: '^(?!C$|CANCELAD[OA]$|ENTREGUE$).*$', entrega: '^(?:|0|N)$', entregue: '^(?:|0|N)$' }],
    };
  }
  if (/^viagem_/.test(job.name)) {
    job.split.refreshWhile = {
      dateField: 'dtsaida', refreshDays: 30,
      anyOf: [{ dtchegada: '^(?:|00/00/0000)$' }, { mdfesit: '^(?:A|E|)$' }],
    };
  }
}
