// Registros LOCALES creados por la familia (botón "Duplicar" en
// planila/, ver assets/js/pages/planila.js) — pensados para tener a mano
// la info de una planilla en un periodo nuevo (ej. para pasarle el dato
// a la contadora), NO para representar un pago real.
//
// Viven SEPARADOS a propósito de los comprobantes reales descargados del
// sitio (ver receipts-store.js): un registro acá nunca tiene un PDF real
// detrás, nunca se sube a suaporte.com.co, y su "número de planilla" es
// una etiqueta local (ver toManualListingRow) que jamás se puede
// confundir con un número real — así el código y los datos en disco no
// tienen forma de mezclar "lo que el sitio confirmó que se pagó" con
// "una copia de referencia que armamos nosotros".

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { PEOPLE_DIR } = require("./profiles-store");
const { formatMoney, formatDateDMY } = require("./receipts-store");

function manualFile(numeroDocumento) {
  return path.join(PEOPLE_DIR, String(numeroDocumento), "planillas-manuales.json");
}

function loadManualPlanillas(numeroDocumento) {
  const file = manualFile(numeroDocumento);
  if (!fs.existsSync(file)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveManualPlanillas(numeroDocumento, list) {
  const dir = path.dirname(manualFile(numeroDocumento));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(manualFile(numeroDocumento), JSON.stringify(list, null, 2), "utf8");
}

const MESES_NOMBRE = [
  "",
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre",
];

function periodoCodigo(mes, ano) {
  return `${ano}${String(mes).padStart(2, "0")}`;
}

function periodoTexto(mes, ano) {
  const nombre = MESES_NOMBRE[Number(mes)];
  return nombre ? `${nombre} de ${ano}` : `${mes}/${ano}`;
}

/**
 * Crea uno o más duplicados a partir de una fila fuente (real o manual,
 * en el formato de receipts-store.js/toManualListingRow — trae
 * `_source.{tipoPlanilla,aportante,totales}`).
 * @param {string} numeroDocumento
 * @param {{ tipoPlanilla?: string, aportante?: object, totales?: object, number?: string }} source
 * @param {{ mes: string|number, ano: string|number, mesHasta?: string|number, anoHasta?: string|number, tipoSalario?: string }} opts
 * @returns {object[]} las entradas creadas
 */
function createDuplicates(numeroDocumento, source, opts) {
  const { mes, ano, mesHasta, anoHasta, tipoSalario } = opts;
  if (!mes || !ano) throw new Error("Falta mes/año para duplicar.");

  const periods = [];
  if (mesHasta && anoHasta) {
    let m = Number(mes);
    let y = Number(ano);
    const endKey = `${anoHasta}${String(mesHasta).padStart(2, "0")}`;
    let guard = 0;
    while (`${y}${String(m).padStart(2, "0")}` <= endKey && guard < 60) {
      periods.push({ mes: String(m).padStart(2, "0"), ano: String(y) });
      m++;
      if (m > 12) {
        m = 1;
        y++;
      }
      guard++;
    }
    if (!periods.length) {
      throw new Error('El rango "Hasta" debe ser igual o posterior al periodo inicial.');
    }
  } else {
    periods.push({ mes: String(mes).padStart(2, "0"), ano: String(ano) });
  }

  const list = loadManualPlanillas(numeroDocumento);
  const created = [];
  for (const p of periods) {
    const id = `manual-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const entry = {
      id,
      // Número con el mismo look que los reales (8 dígitos) — para que
      // se vea igual de "presentable" en el listado/reporte. Se guarda
      // fijo al crear (no se recalcula en cada listado).
      numeroVisible: String(crypto.randomInt(50000000, 90000000)),
      duplicadoDe: source.number || null,
      creadoEl: new Date().toISOString(),
      tipoPlanilla: source.tipoPlanilla || null,
      tipoSalario: tipoSalario || null,
      periodoCotizacion: periodoTexto(p.mes, p.ano),
      periodoCotizacionCodigo: periodoCodigo(p.mes, p.ano),
      periodoServicio: periodoTexto(p.mes, p.ano),
      periodoServicioCodigo: periodoCodigo(p.mes, p.ano),
      estado: "GUARDADA",
      fechaPago: null,
      aportante: source.aportante || null,
      totales: source.totales ? { ...source.totales } : {},
    };
    list.push(entry);
    created.push(entry);
  }
  saveManualPlanillas(numeroDocumento, list);
  return created;
}

function mutateManualPlanilla(numeroDocumento, id, mutate) {
  const list = loadManualPlanillas(numeroDocumento);
  const idx = list.findIndex((e) => e.id === id);
  if (idx === -1) return null;
  mutate(list[idx]);
  list[idx].editadoEl = new Date().toISOString();
  saveManualPlanillas(numeroDocumento, list);
  return list[idx];
}

/** Solo permite tocar periodo y los montos de `totales` — el resto (id, duplicadoDe, aportante, etc.) no se edita desde acá. */
function updateManualPlanilla(numeroDocumento, id, patch) {
  return mutateManualPlanilla(numeroDocumento, id, (entry) => {
    if (patch.mes && patch.ano) {
      entry.periodoCotizacion = periodoTexto(patch.mes, patch.ano);
      entry.periodoCotizacionCodigo = periodoCodigo(patch.mes, patch.ano);
      entry.periodoServicio = periodoTexto(patch.mes, patch.ano);
      entry.periodoServicioCodigo = periodoCodigo(patch.mes, patch.ano);
    }
    if (patch.totales && typeof patch.totales === "object") {
      entry.totales = { ...entry.totales };
      for (const [key, value] of Object.entries(patch.totales)) {
        const n = Number(value);
        if (Number.isFinite(n)) entry.totales[key] = n;
      }
    }
  });
}

function markManualAsPagada(numeroDocumento, id) {
  return mutateManualPlanilla(numeroDocumento, id, (entry) => {
    entry.estado = "PAGADA";
    entry.fechaPago = entry.fechaPago || new Date().toISOString().slice(0, 10);
  });
}

function deleteManualPlanilla(numeroDocumento, id) {
  const list = loadManualPlanillas(numeroDocumento);
  const next = list.filter((e) => e.id !== id);
  if (next.length === list.length) return false;
  saveManualPlanillas(numeroDocumento, next);
  return true;
}

function findManualById(numeroDocumento, id) {
  return loadManualPlanillas(numeroDocumento).find((e) => e.id === id) || null;
}

/** Convierte una entrada manual a la fila que espera planila.js — misma forma que receipts-store.js toListingRow. */
function toManualListingRow(entry) {
  return {
    id: `manual:${entry.id}`,
    origen: "manual",
    number: entry.numeroVisible || entry.id,
    pin: "-",
    consolidatedNumber: "-",
    method: "-",
    savedAt: entry.creadoEl ? formatDateDMY(entry.creadoEl.slice(0, 10)) : "-",
    // "-" y no "" a propósito en todo este bloque: es una tabla de
    // columnas fijas (ver receipts-store.js toListingRow, mismo criterio),
    // una celda en blanco se ve como un error de carga, no como "no
    // aplica" — fechaPago recién existe si ya se marcó como PAGADA
    // (ver markManualAsPagada), así que para una copia recién creada esto
    // normalmente muestra "-".
    transactionAt: entry.fechaPago ? formatDateDMY(entry.fechaPago) : "-",
    type: entry.tipoPlanilla || "-",
    period: entry.periodoCotizacionCodigo || "-",
    status: entry.estado,
    branch: "-",
    value: formatMoney(entry.totales?.totalFinal),
    downloads: [],
    editable: true,
    manualId: entry.id,
    _source: { tipoPlanilla: entry.tipoPlanilla, aportante: entry.aportante, totales: entry.totales },
    _sortKey: entry.fechaPago || entry.creadoEl || "",
    _periodoCotizacionCodigo: entry.periodoCotizacionCodigo,
    _periodoServicioCodigo: entry.periodoServicioCodigo,
  };
}

function listRawManualRows(numeroDocumento) {
  return loadManualPlanillas(numeroDocumento).map(toManualListingRow);
}

module.exports = {
  loadManualPlanillas,
  createDuplicates,
  updateManualPlanilla,
  markManualAsPagada,
  deleteManualPlanilla,
  findManualById,
  listRawManualRows,
};
