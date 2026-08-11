// Módulo compartido: dado un `page` que ya está en (o puede llegar a) la
// tabla de planillas #listadoPlanillas, descarga todos los comprobantes de
// pago con estado PAGADA a una carpeta de salida.
//
// Idéntico al de host_ver (lógica 100% Playwright, no depende de quién es
// el usuario ni de dónde corre). Acepta un directorio de salida por corrida
// (para no mezclar archivos entre personas/ejecuciones) y un callback
// `onLog` para transmitir el progreso en vivo.
//
// Ver ../FINDINGS.md para el detalle de selectores y las trampas del
// sistema de descargas bajo CDP.

const fs = require("node:fs");
const path = require("node:path");
const { extractAndSaveReceiptData } = require("./receipt-parser");
const { extractExcelData } = require("./receipt-excel-parser");

const DEFAULT_OUT_DIR = path.join(__dirname, "pagos");
const MAX_PAGES = 50;
const CLICK_SETTLE_MIN_MS = 1200;
const CLICK_SETTLE_MAX_MS = 2800;
const AJAX_SETTLE_MS = 1500;
const FINAL_DRAIN_MS = 8000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(minMs, maxMs) {
  return minMs + Math.random() * (maxMs - minMs);
}

async function humanPause(minMs, maxMs) {
  await sleep(randomBetween(minMs, maxMs));
}

function uniqueDestPath(outDir, suggested) {
  const ext = path.extname(suggested);
  const base = path.basename(suggested, ext) || `comprobante_${Date.now()}`;
  let dest = path.join(outDir, suggested || `${base}${ext}`);
  let i = 1;
  while (fs.existsSync(dest)) {
    dest = path.join(outDir, `${base} (${i})${ext}`);
    i++;
  }
  return dest;
}

async function findFrameWithTable(page, { timeout = 15000 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      const count = await frame
        .locator("#listadoPlanillas")
        .count()
        .catch(() => 0);
      if (count) return frame;
    }
    await sleep(300);
  }
  return null;
}

async function trySetPageSize50(frame) {
  const select = frame.locator('select[id="listadoPlanillas:paginador_planillas_base:pageSizeDrop"]');
  if (!(await select.count().catch(() => 0))) return false;
  try {
    await select.selectOption("50");
    await sleep(AJAX_SETTLE_MS);
    return true;
  } catch {
    return false;
  }
}

async function getPaidRowIndexes(frame) {
  const spans = frame.locator('span[id$=":estadoPlanillaVar"]');
  const count = await spans.count();
  const indexes = [];
  for (let i = 0; i < count; i++) {
    const span = spans.nth(i);
    const text = (await span.innerText().catch(() => "")).trim();
    if (text !== "PAGADA") continue;
    const id = await span.getAttribute("id");
    const match = id && id.match(/^listadoPlanillas:(\d+):estadoPlanillaVar$/);
    if (match) indexes.push(match[1]);
  }
  return indexes;
}

// Columnas de la fila (<tr>) de #listadoPlanillas que NO están en el PDF
// del comprobante (confirmado comparando ambos: PIN, "No Pago
// Consolidado", "Forma de elaboración", "Fecha de guardada" y "Sucursal"
// solo existen en esta tabla, nunca en el PDF) — se sacan de acá, de la
// fila real, nunca inventadas. Orden de columnas confirmado con una
// copia real de la tabla (ver list.html que mandó el usuario, 2026-08-10):
// 0=número(+código oculto) 1=PIN 2=noPagoConsolidado 3=formaElaboración
// 4=fechaGuardada 5=fechaTransacción 6=tipo 7=periodo(span) 8=estado(span)
// 9=sucursal 10=valor 11=descargas 12=acciones.
async function scrapeRowMeta(frame, n) {
  const row = frame.locator(`[id="listadoPlanillas:${n}:estadoPlanillaVar"]`).locator("xpath=ancestor::tr[1]");
  const cells = row.locator("> td");
  if ((await cells.count().catch(() => 0)) < 10) return null;
  const text = async (i) => (await cells.nth(i).innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  const numero = await text(0);
  if (!numero) return null;
  return {
    numero,
    pin: await text(1),
    noPagoConsolidado: await text(2),
    formaElaboracion: await text(3),
    fechaGuardada: await text(4),
    fechaTransaccion: await text(5),
    sucursal: await text(9),
  };
}

// Después de que se asientan todas las descargas de una corrida, junta
// cada PDF con su Excel correspondiente (mismo número de planilla en el
// nombre de archivo), anota el nombre del Excel en el JSON del
// comprobante (para el link "Planilla excel" real en planila/) y — si es
// .xlsx — extrae también su contenido (ver receipt-excel-parser.js:
// salario básico, tarifas reales, clase de riesgo ARL, etc. — datos que
// no están en el PDF) como `detalleExcel`. No crítico: si algo falla
// acá, los archivos ya están guardados igual, solo no queda vinculado.
async function linkExcelFiles(outDir, onLog) {
  let files;
  try {
    files = fs.readdirSync(outDir);
  } catch {
    return;
  }
  const byNumber = new Map();
  for (const file of files) {
    const match = file.match(/(\d{6,})/);
    if (!match) continue;
    const entry = byNumber.get(match[1]) || {};
    const ext = path.extname(file).toLowerCase();
    if (ext === ".json") entry.json = file;
    else if (ext === ".xlsx" || ext === ".xls" || ext === ".csv") entry.excel = file;
    byNumber.set(match[1], entry);
  }
  for (const { json, excel } of byNumber.values()) {
    if (!json || !excel) continue;
    const jsonPath = path.join(outDir, json);
    try {
      const data = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
      let changed = false;
      if (data.archivoExcel !== excel) {
        data.archivoExcel = excel;
        changed = true;
      }
      if (!data.detalleExcel && path.extname(excel).toLowerCase() === ".xlsx") {
        try {
          data.detalleExcel = await extractExcelData(path.join(outDir, excel));
          changed = true;
        } catch (err) {
          onLog(`  [aviso] no pude leer el contenido del excel de ${json}: ${err.message}`);
        }
      }
      if (changed) fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2), "utf8");
    } catch (err) {
      onLog(`  [aviso] no pude vincular el excel de ${json}: ${err.message}`);
    }
  }
}

async function readPagination(frame) {
  const pageInput = frame.locator('input[id="listadoPlanillas:paginador_planillas_base:page"]');
  const lastPageInput = frame.locator('input[id="listadoPlanillas:paginador_planillas_base:lastPage"]');
  const current = Number((await pageInput.inputValue().catch(() => null)) || 1);
  const last = Number((await lastPageInput.inputValue().catch(() => null)) || 1);
  return { current, last };
}

/**
 * Descarga comprobantes PAGADA visibles en la tabla de `page`, en el
 * mismo orden en que aparecen (de arriba hacia abajo — la más reciente
 * primero, es como el sitio ordena la tabla por defecto).
 * @param {import('playwright').Page} page
 * @param {import('playwright').BrowserContext} context
 * @param {{ outDir?: string, onLog?: (line: string) => void, maxCount?: number, numeroDocumento?: string, runId?: string }} [opts]
 *   `maxCount` — tope de comprobantes a descargar (configuración GLOBAL
 *   del panel de administración, ver admin-store.js/run-automation.js —
 *   no depende de qué persona esté corriendo esto). Sin límite si no se
 *   pasa o es 0/negativo — se descargan todas las PAGADA como antes.
 *   `numeroDocumento`/`runId` — solo metadatos para el JSON de cada
 *   comprobante (ver receipt-parser.js), no afectan la descarga en sí.
 * Devuelve { savedCount, outDir }.
 */
async function downloadAllPaidReceipts(page, context, opts = {}) {
  const outDir = opts.outDir || DEFAULT_OUT_DIR;
  const onLog = opts.onLog || console.log;
  const maxCount = Number.isFinite(opts.maxCount) && opts.maxCount > 0 ? Math.floor(opts.maxCount) : Infinity;
  const receiptContext = { numeroDocumento: opts.numeroDocumento || null, runId: opts.runId || null };

  fs.mkdirSync(outDir, { recursive: true });

  // Meta de fila (PIN, forma de elaboración, etc.) juntada ANTES de
  // hacer clic en cada botón — se guarda por número de planilla para que
  // el downloadHandler (que corre después, cuando el navegador entrega
  // el archivo) sepa a qué fila pertenece cada PDF.
  const rowMetaByNumber = new Map();

  let savedCount = 0;
  let pendingSaves = 0;
  const downloadHandler = (download) => {
    pendingSaves++;
    (async () => {
      try {
        const suggested = download.suggestedFilename() || `comprobante_${Date.now()}.pdf`;
        const dest = uniqueDestPath(outDir, suggested);
        await download.saveAs(dest);
        onLog(`  [ok] ${path.basename(dest)}`);

        if (!/\.pdf$/i.test(dest)) {
          // Es la "Planilla excel" (u otro formato) de la misma fila —
          // se guarda tal cual, se vincula al JSON al final (ver
          // linkExcelFiles), no se cuenta como comprobante.
          return;
        }
        savedCount++;
        // 1 comprobante = 1 JSON al lado (ver receipt-parser.js), para
        // poder listar/mostrar los datos reales en planila/ sin volver a
        // abrir el PDF cada vez. No crítico: si falla, el PDF ya está
        // guardado y sigue siendo descargable igual.
        try {
          const numeroMatch = suggested.match(/(\d{6,})/);
          const tabla = numeroMatch ? rowMetaByNumber.get(numeroMatch[1]) : null;
          await extractAndSaveReceiptData(dest, { ...receiptContext, tabla });
        } catch (err) {
          onLog(`  [aviso] no pude extraer datos de ${path.basename(dest)}: ${err.message}`);
        }
      } catch (err) {
        onLog(`  [error] no pude guardar una descarga: ${err.message}`);
      } finally {
        pendingSaves--;
      }
    })();
  };
  context.on("download", downloadHandler);

  try {
    const frame = await findFrameWithTable(page);
    if (!frame) {
      throw new Error(
        'No encontré la tabla "listadoPlanillas" en ninguna pestaña/frame. Asegúrate de estar en la pantalla con la lista de planillas ya cargada (después de "Consultar planillas").'
      );
    }
    onLog(`Tabla encontrada en frame: ${frame.url()}`);

    await trySetPageSize50(frame);

    let pageIndex = 1;
    let clickedCount = 0;

    if (Number.isFinite(maxCount)) {
      onLog(`Límite configurado: se descargarán como máximo ${maxCount} comprobante(s) (los más recientes primero).`);
    }

    while (pageIndex <= MAX_PAGES && clickedCount < maxCount) {
      const paidIndexes = await getPaidRowIndexes(frame);
      onLog(`Página ${pageIndex}: ${paidIndexes.length} planilla(s) con estado PAGADA.`);

      for (const n of paidIndexes) {
        if (clickedCount >= maxCount) break;
        const btn = frame.locator(`a[id="listadoPlanillas:${n}:btnComprobante"]`);
        if (!(await btn.count().catch(() => 0))) {
          onLog(`  [saltado] fila ${n}: no encontré el botón de comprobante.`);
          continue;
        }

        const meta = await scrapeRowMeta(frame, n).catch(() => null);
        if (meta) rowMetaByNumber.set(meta.numero, meta);

        try {
          await btn.click();
        } catch (err) {
          onLog(`  [error] fila ${n}: no pude hacer clic -> ${err.message}`);
          continue;
        }
        clickedCount++;
        await humanPause(CLICK_SETTLE_MIN_MS, CLICK_SETTLE_MAX_MS);

        // Además del comprobante, la planilla en Excel de esta misma
        // fila (mismo botón que en el sitio real) — best effort: si
        // falla, no aborta la corrida, el comprobante ya se pidió igual.
        const excelBtn = frame.locator(`a[id="listadoPlanillas:${n}:btn_descargarExcelPaginador"]`);
        if (await excelBtn.count().catch(() => 0)) {
          try {
            await excelBtn.click();
            await humanPause(CLICK_SETTLE_MIN_MS, CLICK_SETTLE_MAX_MS);
          } catch (err) {
            onLog(`  [aviso] fila ${n}: no pude descargar la planilla en excel: ${err.message}`);
          }
        }
      }

      if (clickedCount >= maxCount) {
        onLog(`Alcanzado el límite de ${maxCount} comprobante(s). Fin del recorrido.`);
        break;
      }

      const { current, last } = await readPagination(frame);
      if (current >= last) {
        onLog("Última página alcanzada. Fin del recorrido.");
        break;
      }

      const nextLink = frame.locator('a[id="listadoPlanillas:paginador_planillas_base:siguiente"]');
      if (!(await nextLink.count().catch(() => 0))) {
        onLog("No encontré el control de página siguiente. Fin del recorrido.");
        break;
      }
      await humanPause(400, 1000);
      await nextLink.click();
      await sleep(AJAX_SETTLE_MS);
      pageIndex++;
    }

    onLog("Esperando descargas pendientes/tardías...");
    await sleep(FINAL_DRAIN_MS);
    const extraDeadline = Date.now() + 5000;
    while (pendingSaves > 0 && Date.now() < extraDeadline) {
      await sleep(300);
    }
    await linkExcelFiles(outDir, onLog);
  } finally {
    context.off("download", downloadHandler);
  }

  return { savedCount, outDir };
}

module.exports = { downloadAllPaidReceipts, DEFAULT_OUT_DIR };
