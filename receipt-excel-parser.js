// Extrae datos de la "Planilla excel" (formato oficial PILA de
// exportación, hoja "Planilla base") que se descarga junto al PDF (ver
// download-pagos.js). A diferencia del PDF, este archivo trae varios
// campos que NO aparecen en ningún otro lado — salario básico, tarifas
// reales aplicadas (AFP/EPS/ARL en %), clase de riesgo ARL, días
// cotizados por subsistema, si está exonerado de SENA/ICBF, etc. (ver
// VERIFICACION-CALCULADORA-PILA.md si hace falta cruzar contra las
// reglas oficiales).
//
// Estructura real del archivo (confirmada con un archivo real,
// 2026-08-11 — un solo cotizante independiente; con más de un
// trabajador debería repetirse el bloque de fila "cotizante" una vez por
// cada uno, sin confirmar todavía):
//   fila 1: encabezados del APORTANTE (22 columnas)
//   fila 2: valores del aportante
//   fila 3: encabezados del COTIZANTE (98 columnas)
//   fila 4+: un valor por cada cotizante — se distinguen de las filas
//            siguientes porque tienen MUCHAS celdas pobladas (50+),
//            mientras que de ahí en más son líneas de ancho fijo del
//            formato oficial de envío al Estado (una sola celda larga,
//            no pensadas para mostrarse a una persona).

const ExcelJS = require("exceljs");

const APORTANTE_HEADERS_ROW = 1;
const APORTANTE_VALUES_ROW = 2;
const COTIZANTE_HEADERS_ROW = 3;
const COTIZANTE_FIRST_VALUE_ROW = 4;
const MIN_POPULATED_CELLS_FOR_COTIZANTE_ROW = 10; // por debajo de esto, es una línea de ancho fijo, no un cotizante más

// Subconjunto de columnas del COTIZANTE que consideramos útiles para
// mostrarle a la familia (el resto de las 98 quedan igual disponibles en
// `raw`, por si hacen falta más adelante — ver campo `raw` abajo).
const COTIZANTE_USEFUL_KEYS = {
  "Tipo de cotizante": "tipoCotizante",
  "Subtipo de cotizante": "subtipoCotizante",
  "Salario básico": "salarioBasico",
  "Tipo Salario": "tipoSalario",
  "Días AFP": "diasAfp",
  "Días EPS": "diasEps",
  "Días ARL": "diasArl",
  "Días CCF": "diasCcf",
  "AFP": "afpCodigo",
  "Tarifa AFP": "tarifaAfp",
  "Cotización AFP": "cotizacionAfp",
  "EPS": "epsCodigo",
  "Tarifa EPS": "tarifaEps",
  "Cotización EPS": "cotizacionEps",
  "ARL": "arlNombre",
  "Tarifa ARL": "tarifaArl",
  "Cotización ARL": "cotizacionArl",
  "Clase riesgo": "claseRiesgoArl",
  "Centro de trabajo": "centroTrabajo",
  "CCF": "ccfCodigo",
  "Tarifa CCF": "tarifaCcf",
  "Aporte CCF": "aporteCcf",
  "Exonerado": "exonerado",
  "Aporte SENA": "aporteSena",
  "Aporte ICBF": "aporteIcbf",
};

const APORTANTE_USEFUL_KEYS = {
  "Código ARL": "codigoArl",
  "Periodo Pago a Sistemas Diferentes a Salud": "periodoPagoOtros",
  "Periodo Pago al Sistema de Salud": "periodoPagoSalud",
  "Número total de cotizantes": "numeroTotalCotizantes",
  "Valor Total Nómina": "valorTotalNomina",
  "Tipo de Aportante": "tipoAportante",
};

function rowToHeaderValueMap(headerRow, valueRow) {
  const map = {};
  headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const header = String(cell.value ?? "").trim();
    if (!header) return;
    const value = valueRow.getCell(colNumber).value;
    map[header] = value === undefined ? null : value;
  });
  return map;
}

function pickUseful(rawMap, keyDictionary) {
  const useful = {};
  for (const [header, key] of Object.entries(keyDictionary)) {
    if (header in rawMap) useful[key] = rawMap[header];
  }
  return useful;
}

/**
 * @param {string} xlsxPath Ruta absoluta al xlsx de "Planilla excel".
 * @returns {Promise<object>} { aportante: {...}, cotizantes: [{...}], extraidoEl }
 */
async function extractExcelData(xlsxPath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(xlsxPath);
  const sheet = workbook.worksheets[0];
  if (!sheet) {
    return { aportante: null, cotizantes: [], extraccionCompleta: false, extraidoEl: new Date().toISOString() };
  }

  const aportanteRaw = rowToHeaderValueMap(sheet.getRow(APORTANTE_HEADERS_ROW), sheet.getRow(APORTANTE_VALUES_ROW));
  const aportante = { ...pickUseful(aportanteRaw, APORTANTE_USEFUL_KEYS), raw: aportanteRaw };

  const cotizanteHeaderRow = sheet.getRow(COTIZANTE_HEADERS_ROW);
  const cotizantes = [];
  let rowNumber = COTIZANTE_FIRST_VALUE_ROW;
  while (rowNumber <= sheet.rowCount) {
    const row = sheet.getRow(rowNumber);
    let populated = 0;
    row.eachCell({ includeEmpty: false }, () => populated++);
    if (populated < MIN_POPULATED_CELLS_FOR_COTIZANTE_ROW) break; // línea de ancho fijo — ya no es un cotizante
    const raw = rowToHeaderValueMap(cotizanteHeaderRow, row);
    cotizantes.push({ ...pickUseful(raw, COTIZANTE_USEFUL_KEYS), raw });
    rowNumber++;
  }

  return {
    aportante,
    cotizantes,
    extraccionCompleta: Boolean(aportante && cotizantes.length),
    extraidoEl: new Date().toISOString(),
  };
}

module.exports = { extractExcelData };
