// Guarda los comprobantes de pago que la familia sube desde /pago/ (ver
// final_frontend/assets/js/pages/pago.js + POST /pago/comprobante en
// server.js) ANTES de intentar avisarle a la contadora por Telegram (ver
// telegram-notifier.js) — así el archivo NUNCA se pierde aunque Telegram
// falle, esté mal configurado, o el proceso se caiga justo después:
// multer ya lo escribió a disco (diskStorage, ver server.js) antes de
// que se llame a nada de este módulo ni de telegram-notifier.js.
//
// Vive DENTRO de la carpeta de la persona (people/<numeroDocumento>/),
// nunca servible por URL (ver FORBIDDEN_PATHS en server.js) — mismo
// modelo de "carpeta protegida" que ya usan comprobantes/ y
// planillas-manuales.json.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { PEOPLE_DIR } = require("./profiles-store");

const SUBDIR = "reportes-contador";

function reportsDir(numeroDocumento) {
  return path.join(PEOPLE_DIR, String(numeroDocumento), SUBDIR);
}

/** Carpeta donde van los archivos subidos — multer escribe DIRECTO acá (ver diskStorage en server.js). */
function filesDir(numeroDocumento) {
  return path.join(reportsDir(numeroDocumento), "archivos");
}

function recordsFile(numeroDocumento) {
  return path.join(reportsDir(numeroDocumento), "reportes.json");
}

function newReportId() {
  return `rpt-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
}

/** Nombre de archivo fijo (id + extensión original) — nunca se sobrescribe entre reportes distintos. */
function buildStoredFilename(reportId, originalName) {
  const ext = String(path.extname(originalName || "")).slice(0, 10).replace(/[^\w.]/g, "");
  return `${reportId}${ext}`;
}

function loadRecords(numeroDocumento) {
  const file = recordsFile(numeroDocumento);
  if (!fs.existsSync(file)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveRecords(numeroDocumento, list) {
  fs.mkdirSync(reportsDir(numeroDocumento), { recursive: true });
  fs.writeFileSync(recordsFile(numeroDocumento), JSON.stringify(list, null, 2), "utf8");
}

/**
 * Registra en reportes.json un comprobante que YA está guardado en disco
 * (ver arriba) — se llama SIEMPRE después de que multer terminó de
 * escribir el archivo, nunca antes.
 */
function createReportRecord(numeroDocumento, data) {
  const list = loadRecords(numeroDocumento);
  const entry = {
    id: data.id,
    creadoEl: new Date().toISOString(),
    numeroDocumento: String(numeroDocumento),
    fullName: data.fullName || null,
    documentLabel: data.documentLabel || null,
    planillaId: data.planillaId || null,
    planillaNumber: data.planillaNumber || null,
    periodoCotizacion: data.periodoCotizacion || null,
    amount: data.amount ?? null,
    paymentType: data.paymentType || null, // "Nequi"/"Bre-B" — cómo dijo la familia que pagó, ver pago.js
    originalName: data.originalName || null,
    storedFilename: data.storedFilename,
    mimeType: data.mimeType || null,
    size: data.size || null,
    telegram: { status: "pending", attempts: 0, lastError: null, lastAttemptAt: null, messageId: null },
  };
  list.push(entry);
  saveRecords(numeroDocumento, list);
  return entry;
}

/** Actualiza SOLO el estado de entrega a Telegram de un reporte ya guardado — nunca toca el archivo en disco. */
function updateReportTelegramStatus(numeroDocumento, reportId, patch) {
  const list = loadRecords(numeroDocumento);
  const idx = list.findIndex((r) => r.id === reportId);
  if (idx === -1) return null;
  list[idx].telegram = { ...list[idx].telegram, ...patch };
  saveRecords(numeroDocumento, list);
  return list[idx];
}

function findReportById(numeroDocumento, reportId) {
  return loadRecords(numeroDocumento).find((r) => r.id === reportId) || null;
}

function listReports(numeroDocumento) {
  return loadRecords(numeroDocumento);
}

/**
 * Recorre TODAS las carpetas de people/ buscando reportes que todavía no
 * se le avisaron a la contadora ("pending" o "failed") — usado por el
 * reintento automático (ver reportes-contador-retry.js). El archivo en
 * disco nunca depende de esto: esto solo reintenta el AVISO, el
 * comprobante ya está guardado desde que se creó el registro.
 */
function listAllPendingReports() {
  if (!fs.existsSync(PEOPLE_DIR)) return [];
  const result = [];
  for (const numeroDocumento of fs.readdirSync(PEOPLE_DIR)) {
    for (const record of loadRecords(numeroDocumento)) {
      if (record.telegram?.status !== "sent") {
        result.push({ numeroDocumento, record });
      }
    }
  }
  return result;
}

module.exports = {
  reportsDir,
  filesDir,
  newReportId,
  buildStoredFilename,
  createReportRecord,
  updateReportTelegramStatus,
  findReportById,
  listReports,
  listAllPendingReports,
};
