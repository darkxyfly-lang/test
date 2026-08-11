// Extrae datos estructurados de UN comprobante de pago PILA (PDF) y
// devuelve un objeto plano — pensado para guardarse como JSON al lado
// del PDF (mismo nombre, extensión .json), 1 comprobante = 1 JSON con
// TODO lo que el PDF trae.
//
// Por qué `getTable()` y no solo texto plano: el texto plano de estos
// PDFs sale con las celdas de la tabla en un orden que NO respeta el
// layout visual (confirmado probando contra comprobantes reales) — los
// mismos números aparecen, pero desordenados respecto a sus encabezados,
// lo cual es peligroso para datos de plata de la familia (podría
// mezclarse qué valor pertenece a qué columna). `getTable()` de
// pdf-parse SÍ reconstruye la grilla visual correctamente (verificado
// contra 3 comprobantes reales de personas y periodos distintos: los
// bloques de "III. TOTALES" salen siempre como una fila de encabezados
// seguida de su fila de valores, alineados 1 a 1) — por eso todo lo
// numérico importante (el bloque de TOTALES, que incluye TOTAL FINAL)
// sale de ahí. Los campos sueltos que SÍ conviene sacar del texto plano
// (fecha de pago, con el prefijo "PAGADO") son los que no forman parte
// de ninguna celda de tabla (son un sello/texto libre en el PDF).
//
// Si algún día el sitio cambia el formato del PDF y esto deja de
// encontrar el bloque de totales o los datos del aportante, la función
// AVISA en vez de inventar/adivinar valores (ver validación al final) —
// mejor un comprobante sin JSON que uno con datos de plata equivocados.

const fs = require("node:fs");
const path = require("node:path");
const { PDFParse } = require("pdf-parse");

const MESES = {
  enero: 1,
  febrero: 2,
  marzo: 3,
  abril: 4,
  mayo: 5,
  junio: 6,
  julio: 7,
  agosto: 8,
  septiembre: 9,
  octubre: 10,
  noviembre: 11,
  diciembre: 12,
};

// Encabezado (tal como aparece en el PDF, con \n colapsado a espacio) -> clave camelCase.
const TOTALES_KEY_MAP = {
  "IBC Pensión": "ibcPension",
  "IBC Salud": "ibcSalud",
  "IBC Riesgos": "ibcRiesgos",
  "IBC Cajas": "ibcCajas",
  "Aportes Pensión": "aportesPension",
  "Aportes Salud": "aportesSalud",
  "Aportes Riesgos": "aportesRiesgos",
  "Aportes Cajas": "aportesCajas",
  "Aportes Sena": "aportesSena",
  "Aportes ICBF": "aportesIcbf",
  "Aportes ESAP": "aportesEsap",
  "Aportes Min Educación": "aportesMinEducacion",
  "(Incapacidades, Licencias, Saldos a Favor) EPS": "incapacidadesLicenciasEps",
  "Incapacidades ARP": "incapacidadesArp",
  "SUBTOTAL SIN INTERESES DE MORA": "subtotalSinInteresesMora",
  "TOTAL INTERESES DE MORA": "totalInteresesMora",
  "TOTAL FINAL": "totalFinal",
};

// Etiquetas del bloque "I. DATOS DEL APORTANTE" que nos interesan.
const APORTANTE_KEYS = {
  "Razón Social": "razonSocial",
  Documento: "documento",
  Dirección: "direccion",
  Ciudad: "ciudad",
  Departamento: "departamento",
  Teléfono: "telefono",
  "Tipo de Empresa": "tipoEmpresa",
  "Tipo Persona": "tipoPersona",
  "Forma Presentación": "formaPresentacion",
  "Total Afiliados": "totalAfiliados",
  ARP: "arp",
};

function normalizeLabel(label) {
  return String(label || "").replace(/\s+/g, " ").trim();
}

function parseMoney(str) {
  if (str == null) return null;
  const digits = String(str).replace(/[^\d]/g, "");
  return digits ? Number(digits) : 0;
}

function parsePeriodoCodigo(str) {
  // "febrero de 2021" -> "202102"
  const m = normalizeLabel(str)
    .toLowerCase()
    .match(/^([a-záéíóúñ]+)\s+de\s+(\d{4})$/);
  if (!m) return null;
  const mes = MESES[m[1]];
  return mes ? `${m[2]}${String(mes).padStart(2, "0")}` : null;
}

function parseFechaDDMMYYYY(str) {
  // "09/03/2021" (DD/MM/YYYY) -> "2021-03-09" (ISO, sin hora)
  const m = String(str || "").match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  const [, dd, mm, yyyy] = m;
  return `${yyyy}-${mm}-${dd}`;
}

/** Junta TODAS las celdas de TODOS los bloques en un solo string, para regex sobre texto ya "des-scrambleado" celda por celda. */
function flattenBlocksText(blocks) {
  return blocks.map((block) => block.map((row) => row.join(" \n ")).join(" \n ")).join(" \n ");
}

/** Recorre todas las filas de todos los bloques buscando pares [etiqueta, valor, etiqueta, valor, ...]. */
function collectLabelValuePairs(blocks) {
  const map = {};
  for (const block of blocks) {
    for (const row of block) {
      for (let i = 0; i + 1 < row.length; i += 2) {
        const label = normalizeLabel(row[i]);
        if (label) map[label] = String(row[i + 1] ?? "").trim();
      }
    }
  }
  return map;
}

/** Busca el bloque cuya PRIMERA fila contenga el texto dado (ej. "TOTAL FINAL") y devuelve {headers, values}. */
function findHeaderValueBlock(blocks, mustContainHeader) {
  for (const block of blocks) {
    if (!block.length) continue;
    const headerRow = block[0].map(normalizeLabel);
    if (headerRow.some((h) => h === mustContainHeader) && block[1]) {
      return { headers: headerRow, values: block[1] };
    }
  }
  return null;
}

/**
 * @param {string} pdfPath Ruta absoluta al PDF del comprobante.
 * @param {{ numeroDocumento?: string, runId?: string }} [context] Metadatos de dónde vive el archivo (para incluir en el JSON, no se leen del PDF).
 * @returns {Promise<object>} Datos estructurados listos para JSON.stringify.
 */
async function extractReceiptData(pdfPath, context = {}) {
  const buf = fs.readFileSync(pdfPath);
  const parser = new PDFParse({ data: buf });
  let tableResult;
  let textResult;
  try {
    // Secuencial, no Promise.all: pdf-parse falla si se corren dos
    // extracciones en paralelo sobre la misma instancia (comprobado).
    tableResult = await parser.getTable();
    textResult = await parser.getText();
  } finally {
    await parser.destroy();
  }

  const blocks = tableResult.pages?.[0]?.tables || [];
  const flatText = flattenBlocksText(blocks);
  const rawText = textResult.text || "";

  const numeroPlanillaMatch = flatText.match(/Num[eé]ro Planilla:\s*(\d+)/i);
  const tipoPlanillaMatch = flatText.match(/Tipo Planilla:\s*([A-Z]):\s*([^\n]+)/i);
  const periodosMatch = flatText.match(
    /([a-záéíóúñ]+\s+de\s+\d{4})\s+([a-záéíóúñ]+\s+de\s+\d{4})\s*\n*\s*Periodo Cotizaci[oó]n:\s*Periodo Servicio:/i
  );
  const fechaCreacionMatch = flatText.match(/Fecha creaci[oó]n reporte:\s*([^\n]*?\d{1,2}:\d{2}(?::\d{2})?\s*[AP]M)/i);
  const fechaPagoMatch = rawText.match(/PAGADO\s+(\d{2}\/\d{2}\/\d{4})/i);

  const aportanteRaw = collectLabelValuePairs(blocks);
  const aportante = {};
  for (const [label, key] of Object.entries(APORTANTE_KEYS)) {
    const value = aportanteRaw[label];
    aportante[key] = key === "totalAfiliados" ? Number(value) || 0 : value ?? null;
  }

  const totalesBlock = findHeaderValueBlock(blocks, "TOTAL FINAL");
  const totales = {};
  const totalesRaw = {};
  if (totalesBlock) {
    totalesBlock.headers.forEach((header, i) => {
      const value = totalesBlock.values[i];
      totalesRaw[header] = value;
      const key = TOTALES_KEY_MAP[header];
      if (key) totales[key] = parseMoney(value);
    });
  }

  const periodoCotizacion = periodosMatch ? normalizeLabel(periodosMatch[1]) : null;
  const periodoServicio = periodosMatch ? normalizeLabel(periodosMatch[2]) : null;

  const data = {
    numeroPlanilla: numeroPlanillaMatch ? numeroPlanillaMatch[1] : null,
    tipoPlanilla: tipoPlanillaMatch ? tipoPlanillaMatch[1] : null,
    tipoPlanillaDescripcion: tipoPlanillaMatch ? normalizeLabel(tipoPlanillaMatch[2]) : null,
    periodoCotizacion,
    periodoCotizacionCodigo: parsePeriodoCodigo(periodoCotizacion),
    periodoServicio,
    periodoServicioCodigo: parsePeriodoCodigo(periodoServicio),
    estado: fechaPagoMatch ? "PAGADA" : null,
    fechaPago: fechaPagoMatch ? parseFechaDDMMYYYY(fechaPagoMatch[1]) : null,
    fechaCreacionReporte: fechaCreacionMatch ? fechaCreacionMatch[1].trim() : null,
    aportante,
    totales,
    totalesRaw,
    archivo: {
      nombre: path.basename(pdfPath),
      numeroDocumento: context.numeroDocumento || null,
      runId: context.runId || null,
    },
    extraidoEl: new Date().toISOString(),
  };

  // Si no se pudo sacar ni el número de planilla ni el total final, algo
  // cambió en el formato del PDF (o no es un comprobante real) — mejor
  // devolver esto explícito que un JSON silenciosamente vacío/erróneo.
  data.extraccionCompleta = Boolean(data.numeroPlanilla && data.totales.totalFinal != null);

  return data;
}

/**
 * Extrae y guarda el JSON al lado del PDF (mismo nombre base, .json).
 * @param {string} pdfPath
 * @param {{ numeroDocumento?: string, runId?: string, tabla?: object|null }} [context]
 *   `tabla` — campos que NO están en el PDF pero sí en la fila de
 *   #listadoPlanillas del sitio (PIN, forma de elaboración, fecha de
 *   guardada, sucursal, etc. — ver download-pagos.js scrapeRowMeta).
 * @returns {Promise<string>} la ruta del JSON.
 */
async function extractAndSaveReceiptData(pdfPath, context = {}) {
  const data = await extractReceiptData(pdfPath, context);
  if (context.tabla) data.tabla = context.tabla;
  const jsonPath = pdfPath.replace(/\.pdf$/i, ".json");
  fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2), "utf8");
  return jsonPath;
}

module.exports = { extractReceiptData, extractAndSaveReceiptData };
