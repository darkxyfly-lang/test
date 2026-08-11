// Servidor web para family_ver_host: versión de family_ver pensada para
// desplegar en el servidor aaPanel del garage (a diferencia de
// family_ver, pensada para una red local sin salida a internet). Una
// página con un formulario (tipo de documento + número + PIN) para que
// cada persona de la familia use SU propia cuenta. Al enviar el formulario:
//   1. se guarda lo escrito en people/<numeroDocumento>/ (profiles-store.js);
//   2. se corre el mismo flujo de login + descarga que en host_ver;
//   3. se transmite el progreso en vivo a la página (y a la consola, que
//      PM2 captura en sus logs).
//
// Panel de administración en una ruta SECRETA (ver ADMIN_SECRET_PATH más
// abajo, valor real en ecosystem.config.js — nunca "/panel"): dominio
// (solo para referencia/mostrar el link, el enrutamiento real lo hace
// aaPanel) + lista de personas guardadas con opción de borrarlas.
//
// ⚠️ Seguridad: la app en sí (el formulario principal) NO tiene ruta
// secreta ni usuario/contraseña — guarda PIN en texto plano
// (people/*/login.json). Eso era aceptable en family_ver porque el
// servidor no tenía salida a internet. Acá, en un dominio de aaPanel,
// usa un (sub)dominio NO enlazado públicamente para TODO el sitio (ver
// README-DEPLOY-FAMILY.md) — la ruta secreta del panel es una capa
// EXTRA sobre eso, no un reemplazo.
//
// No hay "botones de autologin" todavía — eso queda como ejercicio a
// propósito, ver README-FAMILY.md. El endpoint GET /profiles ya expone
// los nombres guardados (sin PIN) como base para construir eso.

const express = require("express");
const fs = require("node:fs");
const path = require("node:path");
const multer = require("multer");
const { runAutomation, startStaleContextSweeper } = require("./run-automation");
const { loadProfile, loadProfiles, loadAccountInfo, deletePerson, PEOPLE_DIR } = require("./profiles-store");
const { loadConfig, saveConfig } = require("./admin-store");
const { listRawReceiptRows, findFullReceiptByNumero, filterRows, sortAndStripRows } = require("./receipts-store");
const {
  createDuplicates,
  updateManualPlanilla,
  markManualAsPagada,
  deleteManualPlanilla,
  listRawManualRows,
  findManualById,
} = require("./manual-planillas-store");
const {
  filesDir: reportFilesDir,
  newReportId,
  buildStoredFilename,
  createReportRecord,
  updateReportTelegramStatus,
} = require("./reportes-contador-store");
const { sendReportToBookkeeper } = require("./telegram-notifier");
const { startReportRetrySweeper } = require("./reportes-contador-retry");

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0"; // accesible desde otros dispositivos de la red local

const app = express();
app.disable("x-powered-by");
app.use(express.json());

// Barrera explícita ANTES que cualquier archivo estático: esto es todo
// UN solo proyecto (backend + frontend en la misma carpeta, por
// decisión del usuario — ver ARQUITECTURA-Y-API.md), así que en algún
// momento va a ser tentador agregar un `express.static(__dirname)` para
// simplificar y servir todo de una — SI eso pasara algún día, esta lista
// sigue bloqueando lo sensible de todos modos, en vez de depender solo
// de que nadie se olvide de montar el estático apuntando a la carpeta
// completa. Ampliá esta lista si agregás nuevos archivos/carpetas de
// datos o de backend — nunca deben quedar servibles por URL.
const FORBIDDEN_PATHS = [
  /^\/people(\/|$)/i,
  /^\/node_modules(\/|$)/i,
  /^\/\.git(\/|$)/i,
  /^\/\.chrome-family-profile(\/|$)/i,
  /^\/(config|template-cookies)\.json$/i,
  /^\/(package(-lock)?\.json)$/i,
  /^\/ecosystem\.config\.js$/i,
  /^\/start-chrome-host\.sh$/i,
  /^\/(server|run-automation|auto-login|download-pagos|profiles-store|template-store|admin-store|account-info|capture-template-cookies|receipt-parser|receipt-excel-parser|receipts-store|manual-planillas-store|reportes-contador-store|reportes-contador-retry|telegram-notifier)\.js$/i,
  /^\/(ARCHITECTURE|ARQUITECTURA-Y-API|README[\w-]*|VERIFICACION-CALCULADORA-PILA)\.md$/i,
  /^\/telegram-config(\.example|\.local)?\.json$/i,
];
app.use((req, res, next) => {
  if (FORBIDDEN_PATHS.some((re) => re.test(req.path))) {
    res.status(404).end();
    return;
  }
  next();
});

// ---- sesión ligera por cookie: "quién es esta persona en este navegador" ----
// NO es autenticación fuerte (ver ARQUITECTURA-Y-API.md §5.1) — mismo
// nivel de confianza que ya existía antes de esto: numeroDocumento no es
// secreto, el PIN es lo único protegido y nunca sale del servidor. Esto
// es una comodidad: recordar en ESTE navegador quién fue la última
// persona que entró exitosamente, para que el frontend pueda saludarla
// y mostrar su info sin pedirle el documento de nuevo en cada pantalla.
// No usa ninguna librería nueva (cookie-parser, etc.) a propósito — es
// simple de sobra para justificar una dependencia más.
const SESSION_COOKIE = "family_session";
const SESSION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000; // 90 días: dispositivo compartido en casa, no hace falta expirar seguido

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  header.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    if (key) out[key] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}

/** numeroDocumento de la sesión activa en ESTE navegador, o null. Toda ruta de planillas/manuales lo usa en vez de confiar en nada que venga en la URL/body. */
function sessionNumeroDocumento(req) {
  return parseCookies(req)[SESSION_COOKIE] || null;
}

function setSessionCookie(res, numeroDocumento) {
  const expires = new Date(Date.now() + SESSION_MAX_AGE_MS).toUTCString();
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE}=${encodeURIComponent(numeroDocumento)}; Path=/; Expires=${expires}; HttpOnly; SameSite=Lax`
  );
}

function clearSessionCookie(res) {
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax`
  );
}

/** Arma lo que el frontend necesita para mostrar "quién sos" de una: login + cuenta juntos. */
function buildSessionPayload(numeroDocumento) {
  const login = loadProfile(numeroDocumento);
  if (!login) return null;
  const { pin, ...loginSinPin } = login; // el PIN nunca sale del servidor, ni acá
  return {
    authenticated: true,
    ...loginSinPin,
    accountInfo: loadAccountInfo(numeroDocumento) || null,
  };
}

// `public/` (el formulario viejo) queda de lado — final_frontend/ es ahora
// el frontend principal del sitio (decisión del usuario, 2026-08-10).
app.use(express.static(path.join(__dirname, "final_frontend")));

// Panel de administración: en una ruta SECRETA en vez de "/panel" (un
// nombre adivinable) — la ruta real viene de ADMIN_SECRET_PATH (ver
// ecosystem.config.js). Nadie que no la conozca puede ni encontrarla ni
// adivinarla por prueba y error en un tiempo razonable. El html/js de
// adentro (admin/index.html) usa fetch() con rutas RELATIVAS ("config",
// "people", ...), así que no hace falta tocar nada ahí — automáticamente
// quedan bajo la misma ruta secreta que la página misma.
const ADMIN_PATH = `/${(process.env.ADMIN_SECRET_PATH || "panel").replace(/^\/+|\/+$/g, "")}`;

app.use(ADMIN_PATH, express.static(path.join(__dirname, "admin")));

app.get(`${ADMIN_PATH}/config`, (_req, res) => {
  res.json(loadConfig());
});

app.post(`${ADMIN_PATH}/config`, (req, res) => {
  const { domain, maxComprobantes } = req.body || {};
  const partial = {};
  if (domain !== undefined) partial.domain = (domain || "").trim();
  if (maxComprobantes !== undefined) {
    const n = Number(maxComprobantes);
    partial.maxComprobantes = Number.isFinite(n) && n > 0 ? Math.floor(n) : null; // vacío/0/no-número = sin límite
  }
  const saved = saveConfig(partial);
  res.json(saved);
});

app.get(`${ADMIN_PATH}/people`, (_req, res) => {
  res.json(
    loadProfiles().map(({ nombre, tipoDocumento, numeroDocumento, nombreDetectado, ultimoLogin }) => ({
      nombre,
      tipoDocumento,
      numeroDocumento,
      nombreDetectado: nombreDetectado || null,
      ultimoLogin: ultimoLogin || null,
    }))
  );
});

app.delete(`${ADMIN_PATH}/people/:numeroDocumento`, (req, res) => {
  const { numeroDocumento } = req.params;
  if (!/^[0-9A-Za-z_-]+$/.test(numeroDocumento)) {
    res.status(400).json({ error: "numeroDocumento inválido." });
    return;
  }
  const ok = deletePerson(numeroDocumento);
  res.json({ ok });
});

// run-automation.js ya encola las corridas con su propio mutex (usan el
// contexto REAL y persistente de Chrome, compartido, así que solo puede
// haber una a la vez) — acá solo ponemos un tope contra abuso/doble-click
// para no acumular demasiadas peticiones HTTP colgadas en la cola.
let activeRuns = 0;
const MAX_CONCURRENT_RUNS = 5;

// Lista de perfiles guardados, SIN el pin (para no mandarlo de vuelta al
// navegador sin necesidad). Base para futuros botones de autologin.
app.get("/profiles", (_req, res) => {
  const profiles = loadProfiles().map(
    ({ nombre, tipoDocumento, numeroDocumento, nombreDetectado, ultimoLogin }) => ({
      nombre,
      tipoDocumento,
      numeroDocumento,
      nombreDetectado: nombreDetectado || null,
      ultimoLogin: ultimoLogin || null,
    })
  );
  res.json(profiles);
});

// Datos de "Mi perfil" (nombre completo, contacto, dirección) de una
// persona ya guardada, para que el frontend propio del usuario los pueda
// mostrar en su "kabinet". No incluye PIN (vive en un JSON aparte, ver
// profiles-store.js).
app.get("/account-info/:numeroDocumento", (req, res) => {
  const { numeroDocumento } = req.params;
  if (!/^[0-9A-Za-z_-]+$/.test(numeroDocumento)) {
    res.status(400).json({ error: "numeroDocumento inválido." });
    return;
  }
  const info = loadAccountInfo(numeroDocumento);
  if (!info) {
    res.status(404).json({ error: "No hay datos de cuenta guardados para ese número de documento." });
    return;
  }
  res.json(info);
});

// Establece la sesión de ESTE navegador después de un /run exitoso. El
// frontend la llama apenas recibe __DONE__ con ok:true, pasándole el
// mismo numeroDocumento que acaba de usar para entrar — no repite el
// login, solo "recuerda" quién es a partir de ahora en este dispositivo.
app.post("/session", (req, res) => {
  const { numeroDocumento } = req.body || {};
  if (!numeroDocumento || !/^[0-9A-Za-z_-]+$/.test(numeroDocumento)) {
    res.status(400).json({ error: "numeroDocumento inválido." });
    return;
  }
  const payload = buildSessionPayload(numeroDocumento);
  if (!payload) {
    res.status(404).json({ error: "Esa persona todavía no tiene un login guardado — hacé /run primero." });
    return;
  }
  setSessionCookie(res, numeroDocumento);
  res.json(payload);
});

// Quién está activo en ESTE navegador ahora mismo (para pintar la
// pantalla al cargar, sin pedir el documento de nuevo). Sin sesión
// válida, devuelve authenticated:false — no es un error, es el estado
// normal de "todavía nadie entró en este dispositivo".
app.get("/session", (req, res) => {
  const numeroDocumento = parseCookies(req)[SESSION_COOKIE];
  if (!numeroDocumento) {
    res.json({ authenticated: false });
    return;
  }
  const payload = buildSessionPayload(numeroDocumento);
  if (!payload) {
    // la cookie apunta a alguien que ya no existe (por ejemplo, lo borraron desde el panel)
    clearSessionCookie(res);
    res.json({ authenticated: false });
    return;
  }
  res.json(payload);
});

// Junta comprobantes REALES (receipts-store.js) y copias LOCALES
// (manual-planillas-store.js) de la persona ACTIVA en este navegador —
// nunca por numeroDocumento en la URL/query, así no hay forma de pedir
// los datos de otra persona solo cambiando un parámetro: quien no tiene
// sesión, no ve nada. Los mismos filtros que ofrece el formulario de
// planila/ (todos opcionales) se aplican por igual a ambos orígenes.
app.get("/planillas", (req, res) => {
  const numeroDocumento = sessionNumeroDocumento(req);
  if (!numeroDocumento) {
    res.status(401).json({ error: "No hay sesión activa." });
    return;
  }
  const { number, type, status, contributionPeriod, servicePeriod } = req.query || {};
  const filters = { number, type, status, contributionPeriod, servicePeriod };
  const rows = [...listRawReceiptRows(numeroDocumento), ...listRawManualRows(numeroDocumento)];
  const items = sortAndStripRows(filterRows(rows, filters));
  res.json({ items, page: 1, totalPages: 1, pageSize: items.length || 10 });
});

// Encuentra una fila (real o manual) de ESTA persona por su `id`, en el
// mismo formato que devuelve /planillas — usado como "fuente" al
// duplicar. No expone nada de otra persona: siempre busca dentro de los
// datos de numeroDocumento (de la sesión), nunca por un id global.
function findRowById(numeroDocumento, id) {
  const rows = [...listRawReceiptRows(numeroDocumento), ...listRawManualRows(numeroDocumento)];
  return rows.find((r) => r.id === id) || null;
}

// Junta la lógica real:/manual: en un solo lugar — la usan tanto
// /planillas/detalle/:id como POST /pago/comprobante (ver más abajo,
// para saber a nombre de quién/por cuánto es el comprobante que se sube).
function resolvePlanilla(numeroDocumento, id) {
  if (!id) return null;
  if (id.startsWith("real:")) {
    const numero = id.slice("real:".length);
    const full = findFullReceiptByNumero(numeroDocumento, numero);
    return full ? { origen: "real", ...full } : null;
  }
  if (id.startsWith("manual:")) {
    const manualId = id.slice("manual:".length);
    const entry = findManualById(numeroDocumento, manualId);
    return entry ? { origen: "manual", ...entry } : null;
  }
  return null;
}

// Todo lo que se sabe de UNA planilla (PDF + Excel si ya se vinculó, ver
// receipt-parser.js/receipt-excel-parser.js) — para el modal "Ver
// detalle" en planila/. Reales: el JSON completo tal cual se extrajo.
// Manuales: la entrada tal cual (ya es simple, no tiene tanto que mostrar).
app.get("/planillas/detalle/:id", (req, res) => {
  const numeroDocumento = sessionNumeroDocumento(req);
  if (!numeroDocumento) {
    res.status(401).json({ error: "No hay sesión activa." });
    return;
  }
  const full = resolvePlanilla(numeroDocumento, req.params.id);
  if (!full) {
    res.status(404).json({ error: "No encontré esa planilla." });
    return;
  }
  res.json(full);
});

// Crea una (o varias, si se pide rango) copia(s) LOCAL(es) de una fila ya
// existente — ver manual-planillas-store.js. NUNCA toca suaporte.com.co:
// es una copia de referencia dentro de nuestra propia app (ej. para
// pasarle el dato a la contadora), no un pago ni una planilla real.
app.post("/planillas/duplicar", (req, res) => {
  const numeroDocumento = sessionNumeroDocumento(req);
  if (!numeroDocumento) {
    res.status(401).json({ error: "No hay sesión activa." });
    return;
  }
  const { sourceId, mes, ano, mesHasta, anoHasta, tipoSalario } = req.body || {};
  if (!sourceId || !mes || !ano) {
    res.status(400).json({ error: "Faltan sourceId, mes o año." });
    return;
  }
  const source = findRowById(numeroDocumento, sourceId);
  if (!source) {
    res.status(404).json({ error: "No encontré la planilla que querés duplicar." });
    return;
  }
  try {
    // Lo que espera createDuplicates viene en `_source` (ver
    // receipts-store.js/manual-planillas-store.js toListingRow), más el
    // número visible de la fila (para dejar registrado de cuál se copió).
    const sourceData = { ...source._source, number: source.number };
    const created = createDuplicates(numeroDocumento, sourceData, { mes, ano, mesHasta, anoHasta, tipoSalario });
    res.json({ ok: true, created: created.length });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Editar SOLO le pega a copias locales (las reales son de sólo lectura —
// son lo que el sitio de verdad confirmó, no se "corrigen" acá).
app.patch("/planillas/manual/:id", (req, res) => {
  const numeroDocumento = sessionNumeroDocumento(req);
  if (!numeroDocumento) {
    res.status(401).json({ error: "No hay sesión activa." });
    return;
  }
  const { mes, ano, totales } = req.body || {};
  const updated = updateManualPlanilla(numeroDocumento, req.params.id, { mes, ano, totales });
  if (!updated) {
    res.status(404).json({ error: "No encontré esa copia local." });
    return;
  }
  res.json({ ok: true });
});

// "Pagar" acá NUNCA es un pago real — solo marca la copia local como
// PAGADA para que se vea/filtre como tal en nuestra propia lista (ver
// respuesta del usuario: es para tener la info a mano, no para pagar de
// verdad). No dispara ninguna automatización contra suaporte.com.co.
app.post("/planillas/manual/:id/pagar", (req, res) => {
  const numeroDocumento = sessionNumeroDocumento(req);
  if (!numeroDocumento) {
    res.status(401).json({ error: "No hay sesión activa." });
    return;
  }
  const updated = markManualAsPagada(numeroDocumento, req.params.id);
  if (!updated) {
    res.status(404).json({ error: "No encontré esa copia local." });
    return;
  }
  res.json({ ok: true });
});

app.delete("/planillas/manual/:id", (req, res) => {
  const numeroDocumento = sessionNumeroDocumento(req);
  if (!numeroDocumento) {
    res.status(401).json({ error: "No hay sesión activa." });
    return;
  }
  const ok = deleteManualPlanilla(numeroDocumento, req.params.id);
  res.json({ ok });
});

// Descarga un archivo real de UN comprobante ya extraído — el PDF
// original o la "Planilla excel" que lo acompaña (ver download-pagos.js
// linkExcelFiles). numeroDocumento no es secreto (mismo modelo de
// confianza que el resto de la app — ver ARQUITECTURA-Y-API.md §5.1), la
// protección acá es contra path traversal, no contra adivinar la URL.
app.get("/comprobante/:numeroDocumento/:runId/:filename", (req, res) => {
  const { numeroDocumento, runId, filename } = req.params;
  if (
    !/^[0-9A-Za-z_-]+$/.test(numeroDocumento) ||
    !/^[0-9A-Za-z_-]+$/.test(runId) ||
    !/^[\w .()-]+\.(pdf|xlsx|xls|csv)$/i.test(filename)
  ) {
    res.status(400).send("Parámetros inválidos.");
    return;
  }
  const filePath = path.join(PEOPLE_DIR, numeroDocumento, "comprobantes", runId, filename);
  if (!filePath.startsWith(PEOPLE_DIR) || !fs.existsSync(filePath)) {
    res.status(404).send("No encontrado.");
    return;
  }
  res.download(filePath, filename);
});

// Comprobante de pago que sube la familia desde /pago/ ("Ya realicé el
// pago", ver final_frontend/assets/js/pages/pago.js) — el pago en sí NUNCA
// es real (ver ARQUITECTURA-Y-API.md): esto es la foto/PDF del pago que
// SÍ hicieron por fuera (transferencia real) para que le llegue a la
// contadora de la familia. Orden ESTRICTO, a propósito, para que un
// archivo subido nunca se pierda: 1) multer ya lo escribió a disco
// (diskStorage, más abajo) ANTES de que corra el handler; 2) recién ahí
// se registra en reportes-contador-store.js; 3) recién ahí se intenta
// avisar a Telegram (telegram-notifier.js) — si el paso 3 falla (bot mal
// configurado, sin internet, lo que sea), los pasos 1 y 2 ya quedaron
// firmes en people/<numeroDocumento>/reportes-contador/, nada se pierde.
// Sin whitelist de formato A PROPÓSITO (pedido explícito: "cualquier
// archivo") — la gente sube lo que le dio el banco, sea foto, PDF, capture
// de pantalla, lo que sea; no hay razón para rechazar algo que el banco sí
// generó. El único límite real es el tamaño (ver abajo, generoso mismo así:
// sendDocument de Telegram acepta hasta 50MB subido por un bot).
const PROOF_MAX_SIZE = 45 * 1024 * 1024;

const proofUpload = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      const numeroDocumento = sessionNumeroDocumento(req);
      if (!numeroDocumento) {
        cb(new Error("NO_SESSION"));
        return;
      }
      const dir = reportFilesDir(numeroDocumento);
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      cb(null, buildStoredFilename(req.__reportId, file.originalname));
    },
  }),
  limits: { fileSize: PROOF_MAX_SIZE },
});

app.post(
  "/pago/comprobante",
  (req, res, next) => {
    const numeroDocumento = sessionNumeroDocumento(req);
    if (!numeroDocumento) {
      res.status(401).json({ error: "No hay sesión activa." });
      return;
    }
    req.__reportId = newReportId(); // fijo ANTES de multer, para que destination/filename lo usen
    next();
  },
  (req, res, next) => {
    proofUpload.single("comprobante")(req, res, (err) => {
      if (!err) {
        next();
        return;
      }
      const message =
        err.message === "NO_SESSION"
          ? "No hay sesión activa."
          : err.code === "LIMIT_FILE_SIZE"
            ? `El archivo supera el máximo permitido (${Math.floor(PROOF_MAX_SIZE / 1024 / 1024)} MB).`
            : "No se pudo procesar el archivo. Probá de nuevo.";
      res.status(400).json({ error: message });
    });
  },
  async (req, res) => {
    const numeroDocumento = sessionNumeroDocumento(req);
    if (!req.file) {
      res.status(400).json({ error: "Falta el archivo del comprobante." });
      return;
    }

    const { id, metodo } = req.body || {};
    const planilla = resolvePlanilla(numeroDocumento, id);
    // Nunca usar loadProfile() para nada más que nombre — trae el PIN, y ese
    // NUNCA debe llegar a la contadora (ver telegram-notifier.js/buildCaption).
    const profile = !planilla?.aportante?.razonSocial ? loadProfile(numeroDocumento) : null;
    const paymentType = ["Nequi", "Bre-B"].includes(metodo) ? metodo : null;

    const record = createReportRecord(numeroDocumento, {
      id: req.__reportId,
      fullName: planilla?.aportante?.razonSocial || profile?.nombreDetectado || profile?.nombre || null,
      documentLabel: planilla?.aportante?.documento || null,
      planillaId: id || null,
      planillaNumber: planilla?.numeroPlanilla || planilla?.numeroVisible || null,
      periodoCotizacion: planilla?.periodoCotizacion || null,
      amount: planilla?.totales?.totalFinal ?? null,
      paymentType,
      originalName: req.file.originalname,
      storedFilename: req.file.filename,
      mimeType: req.file.mimetype,
      size: req.file.size,
    });

    const result = await sendReportToBookkeeper(record, req.file.path);
    updateReportTelegramStatus(numeroDocumento, req.__reportId, {
      status: result.ok ? "sent" : "failed",
      attempts: 1,
      lastError: result.ok ? null : result.error || "telegram_request_failed",
      lastAttemptAt: new Date().toISOString(),
      messageId: result.ok ? result.messageId ?? null : null,
    });

    res.json({
      ok: true, // el comprobante quedó guardado de todos modos — ver comentario arriba de la ruta
      telegram: { ok: result.ok, error: result.ok ? null : result.error },
    });
  }
);

// "Cambiar de usuario en este dispositivo" — por ejemplo, mamá termina
// y le pasa la tablet a la abuela. Solo borra la cookie de ESTE
// navegador, no toca nada guardado en people/.
app.delete("/session", (_req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.post("/run", async (req, res) => {
  const { tipoDocumento, numeroDocumento, pin } = req.body || {};

  if (!tipoDocumento || !numeroDocumento || !pin) {
    res.status(400).json({ ok: false, error: "Faltan tipoDocumento, numeroDocumento o pin." });
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-cache",
    "Transfer-Encoding": "chunked",
  });

  // La persona NO tiene que quedarse mirando esta pantalla hasta que
  // termine de descargar todos los comprobantes: apenas SuAporte confirma
  // el login (nombre real leído, ver run-automation.js/onLoginConfirmed
  // más abajo), se corta acá la respuesta al cliente — el resto de la
  // corrida (descarga de comprobantes, cierre de sesión, actualizar la
  // plantilla compartida) sigue sola en segundo plano, sin nadie
  // esperándola. `streamOpen` evita escribirle a una respuesta que el
  // cliente ya se fue a leer (una vez que se manda __LOGIN_OK__ y se
  // cierra, cualquier log posterior de la descarga en background va SOLO
  // a la consola, que PM2 sigue capturando igual).
  let streamOpen = true;
  const send = (line) => {
    if (!streamOpen) return;
    try {
      res.write(line + "\n");
    } catch {
      streamOpen = false;
    }
  };
  const closeStream = () => {
    if (!streamOpen) return;
    streamOpen = false;
    res.end();
  };

  if (activeRuns >= MAX_CONCURRENT_RUNS) {
    send(`Ya hay ${MAX_CONCURRENT_RUNS} personas usando la app justo ahora, esperá un momento e intentá de nuevo.`);
    send("__DONE__" + JSON.stringify({ ok: false }));
    closeStream();
    return;
  }

  activeRuns++;
  try {
    const { savedCount, zipPath, runDir, nombreDetectado } = await runAutomation(
      { tipoDocumento, numeroDocumento, pin },
      send,
      {
        onLoginConfirmed: (nombreDetectadoTemprano) => {
          send("__LOGIN_OK__" + JSON.stringify({ ok: true, nombreDetectado: nombreDetectadoTemprano }));
          closeStream();
        },
      }
    );

    if (!streamOpen) {
      // Camino normal: onLoginConfirmed ya avisó y cerró la conexión hace
      // rato — el cliente hace tiempo que está en /tablero/. Esto es solo
      // para que quede en el log de PM2 que la descarga en background
      // terminó (o no).
      console.log(
        `[/run] descarga en background terminada para ${numeroDocumento}: savedCount=${savedCount}, zip=${zipPath ? "sí" : "no"}`
      );
      return;
    }

    // Camino de respaldo: el nombre nunca se pudo confirmar a tiempo (ver
    // comentario en run-automation.js — no es crítico, pero sin nombre
    // confirmado no hay login.json guardado, así que no se puede dejar
    // pasar antes) — se sigue esperando la corrida completa como antes,
    // en vez de dejar a la persona sin ninguna señal.
    const runId = path.basename(runDir);
    const payload = {
      ok: true,
      savedCount,
      nombreDetectado: nombreDetectado || null,
      downloadUrl: zipPath ? `download/${encodeURIComponent(numeroDocumento)}/${runId}.zip` : null,
    };
    send("__DONE__" + JSON.stringify(payload));
    closeStream();
  } catch (err) {
    console.error("Error en runAutomation:", err);
    if (streamOpen) {
      send(`Error: ${err.message}`);
      send("__DONE__" + JSON.stringify({ ok: false, error: err.message }));
      closeStream();
    } else {
      console.error(`[/run] error en background (después de login confirmado) para ${numeroDocumento}: ${err.message}`);
    }
  } finally {
    activeRuns--;
  }
});

app.get("/download/:numeroDocumento/:file", (req, res) => {
  const { numeroDocumento, file } = req.params;
  if (!/^[0-9A-Za-z_-]+$/.test(numeroDocumento) || !/^[0-9A-Za-z_-]+\.zip$/.test(file)) {
    res.status(400).send("Parámetros inválidos.");
    return;
  }
  const runId = file.slice(0, -4);
  const zipPath = path.join(PEOPLE_DIR, numeroDocumento, "comprobantes", runId, "comprobantes.zip");
  if (!zipPath.startsWith(PEOPLE_DIR) || !fs.existsSync(zipPath)) {
    res.status(404).send("No encontrado (¿ya se venció o nunca se generó?).");
    return;
  }
  res.download(zipPath, "comprobantes-pila.zip");
});

app.listen(PORT, HOST, () => {
  console.log(`Servidor escuchando en http://${HOST}:${PORT}`);
  console.log(`Página familiar: http://${HOST}:${PORT}/`);
  console.log(`Panel de administración: http://${HOST}:${PORT}${ADMIN_PATH}/`);
});

// Limpieza automática de sesiones que quedaron colgadas (ver
// run-automation.js) — arranca una sola vez, corre en segundo plano
// mientras viva el proceso.
startStaleContextSweeper(console.log);

// Reintento automático de avisos a la contadora que fallaron (ver
// reportes-contador-retry.js) — el comprobante en sí YA está a salvo en
// disco desde que se subió; esto es solo para que el aviso no se quede
// atascado en "failed" para siempre si Telegram estuvo caído un rato.
startReportRetrySweeper(console.log);
