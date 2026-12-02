/**
 * Expande cada job em requisições concretas:
 * - `months`: um pedido por mês entre `from` e `to` (AAAA-MM), preenchendo {inicio}/{fim} (dd/mm/aaaa
 *   ou aaaa-mm-dd conforme `dateFormat`) — exports grandes (pedidos, CT-e, financeiro) saem por mês;
 * - `page`: pagina {page} a partir de `start` até a lista vir vazia (o executor decide quando parar);
 * - `ids`: um pedido por id vindo de outro job já baixado (ex.: detalhe de cada viagem);
 * - `months` + `forEachId`: mês × id de outro job (ex.: XML de CT-e de cada emitente, mês a mês).
 */
const pad = (n) => String(n).padStart(2, '0');
const TEMPLATE_VARIABLE = /\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g;

export function templateVariables(template) {
  return [...String(template ?? '').matchAll(TEMPLATE_VARIABLE)].map(([, name]) => name);
}

export function monthsBetween(from, to) {
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  const out = [];
  for (let y = fy, m = fm; y < ty || (y === ty && m <= tm); m === 12 ? (y++, m = 1) : m++) {
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    out.push({ key: `${y}-${pad(m)}`, y, m, last });
  }
  return out;
}

function fmt(y, m, d, format) {
  return format === 'iso' ? `${y}-${pad(m)}-${pad(d)}` : `${pad(d)}/${pad(m)}/${y}`;
}

/**
 * Preenche {variáveis}. `encode` só para segmentos de CAMINHO; valores de query vão crus porque o
 * executor monta a query com URLSearchParams (que já codifica) — codificar aqui dava %252F.
 */
export function fill(template, vars, { encode = false } = {}) {
  return String(template).replace(TEMPLATE_VARIABLE, (_, k) => {
    if (!Object.hasOwn(vars, k)) throw new Error(`Variável {${k}} sem valor`);
    return encode ? encodeURIComponent(vars[k]) : String(vars[k]);
  });
}

/** `key` identifica o arquivo salvo e a retomada. Referências e campos vão no manifesto. */
export function expandJob(job, extraVars = {}) {
  const { __ids = [], __fields = new Map(), ...extra } = extraVars;
  const base = { ...job.vars, ...extra };
  const refVariables = templateVariables(job.fileRef);
  const build = (key, vars, fields = {}) => {
    const ref = job.fileRef ? fill(job.fileRef, vars) : undefined;
    const manifestFields = { ...fields, ...Object.fromEntries(refVariables.map((name) => [name, vars[name]])) };
    return {
      key,
      path: fill(job.path, vars, { encode: true }),
      query: Object.fromEntries(Object.entries(job.query ?? {}).map(([k, v]) => [k, fill(v, vars)])),
      ...(Object.keys(manifestFields).length ? { fields: manifestFields } : {}),
      ...(ref === undefined ? {} : { ref }),
    };
  };
  if (job.split?.type === 'months') {
    const months = monthsBetween(job.split.from, job.split.to);
    // `forEachId`: mês × id vindo de outro job (ex.: XML de CT-e por emitente e por mês) → {id}.
    const ids = job.split.forEachId ? __ids : [null];
    return ids.flatMap((id) => {
      const fields = __fields.get(id);
      const vars = id == null ? base : { ...base, ...fields, id };
      return months.map(({ key, y, m, last }) =>
        build(id == null ? key : `${id}-${key}`, { ...vars, inicio: fmt(y, m, 1, job.split.dateFormat), fim: fmt(y, m, last, job.split.dateFormat) }, fields));
    });
  }
  if (job.split?.type === 'ids') {
    return __ids.map((id) => {
      const fields = __fields.get(id);
      return build(`id-${id}`, { ...base, ...fields, id }, fields);
    });
  }
  return [build('all', base)];
}
