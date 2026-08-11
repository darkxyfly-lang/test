// Lee los JSON de comprobantes ya extraídos (ver receipt-parser.js,
// generados por download-pagos.js en cada descarga real) y los prepara
// para la tabla de planila/ (ver assets/js/pages/planila.js en el
// frontend, que espera exactamente estas claves por fila).
//
// Todo esto lee SOLO de disco (people/<numeroDocumento>/comprobantes/),
// nunca abre un PDF de nuevo ni pide nada a suaporte.com.co — es
// puramente servir lo que ya se descargó y extrajo antes.
//
// Las filas que arma acá (`origen: "real"`) son SIEMPRE de un pago real
// confirmado por el sitio — nunca se mezclan con las copias locales de
// manual-planillas-store.js salvo que el llamador (server.js) las junte
// explícitamente para la respuesta de /planillas.

const fs = require("node:fs");
const path = require("node:path");
const { PEOPLE_DIR } = require("./profiles-store");

function personComprobantesDir(numeroDocumento) {
  return path.join(PEOPLE_DIR, String(numeroDocumento), "comprobantes");
}

/** Todos los JSON de comprobantes de una persona, sin filtrar ni ordenar. */
function loadReceiptsForPerson(numeroDocumento) {
  const dir = personComprobantesDir(numeroDocumento);
  if (!fs.existsSync(dir)) return [];

  const results = [];
  for (const runId of fs.readdirSync(dir)) {
    const runDir = path.join(dir, runId);
    if (!fs.statSync(runDir).isDirectory()) continue;
    for (const file of fs.readdirSync(runDir)) {
      if (!file.toLowerCase().endsWith(".json")) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(runDir, file), "utf8"));
        results.push(data);
      } catch {
        // JSON corrupto/a medio escribir — se ignora esa fila, no rompe el resto del listado
      }
    }
  }
  return results;
}

function formatMoney(n) {
  if (n == null || Number.isNaN(n)) return "-";
  return `$${Number(n).toLocaleString("es-CO")},00`;
}

function formatDateDMY(isoDate) {
  if (!isoDate) return "";
  const [y, m, d] = String(isoDate).split("-");
  return y && m && d ? `${d}/${m}/${y}` : "";
}

/** Arma los links de "Descargas" (Comprobante de Pago + Planilla excel si existe, ver download-pagos.js linkExcelFiles) — mismas rutas absolutas para no depender de la profundidad de carpeta del frontend. */
function buildDownloadLinks(archivo, archivoExcel) {
  if (!archivo.numeroDocumento || !archivo.runId || !archivo.nombre) return [];
  const base = `/comprobante/${encodeURIComponent(archivo.numeroDocumento)}/${encodeURIComponent(archivo.runId)}`;
  const links = [{ label: "Comprobante de Pago", url: `${base}/${encodeURIComponent(archivo.nombre)}` }];
  if (archivoExcel) links.push({ label: "Planilla excel", url: `${base}/${encodeURIComponent(archivoExcel)}` });
  return links;
}

/** Convierte UN registro extraído (receipt-parser.js) a la fila que espera planila.js. */
function toListingRow(receipt) {
  const archivo = receipt.archivo || {};
  return {
    id: `real:${receipt.numeroPlanilla}`,
    origen: "real",
    number: receipt.numeroPlanilla || "-",
    // Todo lo de acá abajo (tabla.*) viene de la fila real de
    // #listadoPlanillas, sacado en el momento de la descarga (ver
    // download-pagos.js scrapeRowMeta) — comprobantes viejos, de antes
    // de que existiera esto, no tienen `tabla` y quedan en "-" (nunca
    // string vacío: es una tabla de columnas fijas, una celda en blanco
    // se ve como un error de carga, no como "no hay dato").
    pin: receipt.tabla?.pin || "-",
    consolidatedNumber: receipt.tabla?.noPagoConsolidado || "-",
    method: receipt.tabla?.formaElaboracion || "-",
    savedAt: receipt.tabla?.fechaGuardada || "-",
    // La fecha de transacción de la fila real trae hora (más precisa que
    // la del PDF, que solo trae el día) — se prefiere esa si está.
    transactionAt: receipt.tabla?.fechaTransaccion || formatDateDMY(receipt.fechaPago),
    type: receipt.tipoPlanilla || "-",
    period: receipt.periodoCotizacionCodigo || "-",
    status: receipt.estado || "PAGADA",
    branch: receipt.tabla?.sucursal || "-",
    value: formatMoney(receipt.totales?.totalFinal),
    downloads: buildDownloadLinks(archivo, receipt.archivoExcel),
    editable: false,
    // Datos "fuente" para poder duplicar esta fila (ver
    // manual-planillas-store.js createDuplicates) — no se muestran en la
    // tabla, pero viajan en la respuesta para que el modal de duplicar
    // tenga de dónde copiar.
    _source: { tipoPlanilla: receipt.tipoPlanilla, aportante: receipt.aportante, totales: receipt.totales },
    // Clave para ordenar/filtrar — se saca antes de responder al frontend (ver stripInternalFields).
    _sortKey: receipt.fechaPago || "",
    _periodoCotizacionCodigo: receipt.periodoCotizacionCodigo,
    _periodoServicioCodigo: receipt.periodoServicioCodigo,
  };
}

/**
 * Una misma planilla real puede haberse vuelto a descargar en más de una
 * corrida (cada /run trae de nuevo las últimas PAGADA) — sin esto
 * aparecería duplicada una vez por corrida. Se queda con la extracción
 * más reciente de cada número de planilla (el monto no debería cambiar
 * entre una y otra, es la misma planilla real).
 */
function dedupeByNumeroPlanilla(receipts) {
  const byNumber = new Map();
  for (const receipt of receipts) {
    const key = receipt.numeroPlanilla || `sin-numero:${receipt.archivo?.nombre}`;
    const existing = byNumber.get(key);
    if (!existing || (receipt.extraidoEl || "") > (existing.extraidoEl || "")) {
      byNumber.set(key, receipt);
    }
  }
  return Array.from(byNumber.values());
}

/** Filas reales (deduplicadas, formateadas), SIN filtrar/ordenar/limpiar — para que el llamador las junte con las manuales antes de hacer todo eso una sola vez. */
function listRawReceiptRows(numeroDocumento) {
  return dedupeByNumeroPlanilla(loadReceiptsForPerson(numeroDocumento)).map(toListingRow);
}

/** El registro COMPLETO (todo lo que extrajo receipt-parser.js + receipt-excel-parser.js, sin recortar) de una planilla real por su número — para la vista "Ver detalle". null si no existe. */
function findFullReceiptByNumero(numeroDocumento, numeroPlanilla) {
  const deduped = dedupeByNumeroPlanilla(loadReceiptsForPerson(numeroDocumento));
  return deduped.find((r) => r.numeroPlanilla === numeroPlanilla) || null;
}

/** Aplica los filtros del formulario de planila/ (todos opcionales) a cualquier lista de filas (reales y/o manuales, mismo formato). */
function filterRows(rows, filters = {}) {
  let result = rows;
  const { number, type, status, contributionPeriod, servicePeriod } = filters;
  if (number) result = result.filter((r) => r.number.includes(String(number).trim()));
  if (type) result = result.filter((r) => r.type === type);
  if (status) result = result.filter((r) => r.status === status);
  if (contributionPeriod) result = result.filter((r) => r._periodoCotizacionCodigo === contributionPeriod);
  if (servicePeriod) result = result.filter((r) => r._periodoServicioCodigo === servicePeriod);
  return result;
}

/** Ordena por _sortKey descendente (más reciente primero) y saca los campos internos (_source, _sortKey, etc.) antes de responder al frontend. */
function sortAndStripRows(rows) {
  const sorted = [...rows].sort((a, b) => (b._sortKey || "").localeCompare(a._sortKey || ""));
  return sorted.map(({ _source, _sortKey, _periodoCotizacionCodigo, _periodoServicioCodigo, ...row }) => row);
}

module.exports = {
  loadReceiptsForPerson,
  listRawReceiptRows,
  findFullReceiptByNumero,
  filterRows,
  sortAndStripRows,
  formatMoney,
  formatDateDMY,
  personComprobantesDir,
};
