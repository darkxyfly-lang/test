// Corre el flujo completo (login -> navegación -> descarga) para UNA
// persona, con las credenciales que envió en el formulario esta vez.
//
// HISTORIA CORTA (2026-08-10), para no repetir el mismo error dos veces:
// 1. Al principio, TODAS las corridas compartían un único Chrome/contexto
//    real (con candado, una a la vez) — funcionaba, pero sin concurrencia.
// 2. Se probó `browser.newContext()` (sesión aislada) para permitir
//    varias personas EN PARALELO. Se rompió: el sitio empezó a rechazar
//    el login con "No pudimos procesar su solicitud" aunque las cookies
//    fueran correctas.
// 3. Se probó un POOL de varios Chrome reales completos — funcionaba,
//    pero exigía precalentar cada uno por separado, incómodo.
// 4. Se probó `newContext()` + inyectar (vía addInitScript) el
//    localStorage capturado a mano de un login real (además de las
//    cookies). Probado con un test LIMPIO (log recién vaciado, prueba
//    real vía el formulario del sitio, no por VNC): SIGUIÓ fallando con
//    el mismo "No pudimos procesar su solicitud". O sea que cookies +
//    localStorage no alcanzan — falta algo más que un `newContext()`
//    simplemente no puede replicar (candidatos: IndexedDB, que confirmamos
//    que el sitio SÍ usa bajo enlace.com.co pero nunca copiamos porque es
//    mucho más difícil de serializar; o alguna partición de red/caché que
//    Chromium aísla por BrowserContext y no por perfil en disco).
// 5. SOLUCIÓN ACTUAL (la única que funcionó consistentemente TODO el
//    día): usar directamente el contexto REAL y persistente
//    (`browser.contexts()[0]`) — el mismo que se ve por VNC — también
//    para las corridas automáticas, en vez de un `newContext()` aislado.
//    Es literalmente la misma sesión que un login manual exitoso, así que
//    es tan confiable como uno. Costo: ya no hay concurrencia real (dos
//    corridas no pueden compartir el mismo contexto al mismo tiempo sin
//    mezclar cookies) — por eso `runAutomation` (el export de este
//    archivo) encola las corridas con un mutex simple y las corre de a
//    una, en orden de llegada, aunque el servidor reciba varias a la vez.
//
// Como el contexto real se REUSA entre corridas (una persona atrás de
// otra, nunca al mismo tiempo), antes de navegar se carga:
//   1. Limpieza SOLO de las cookies del propio sitio (suaporte.com.co /
//      enlace.com.co) — para no arrastrar la sesión autenticada de la
//      persona anterior. Las cookies de reCAPTCHA/Google NO se tocan
//      (esas sí queremos que se acumulen con el tiempo, no identifican a
//      nadie).
//   2. El "pasaporte" propio de ESTA persona (profiles-store.js), si ya
//      entró antes — así no vuelve a estar "fría" cada vez.
// `template-cookies.json` (ver template-store.js / capture-template-
// cookies.js) sigue existiendo como respaldo extra, pero ya no es
// crítico: el contexto real ya trae su propia confianza acumulada.

const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { ensureLoggedIn, waitForProcessingOverlayGone } = require("./auto-login");
const { downloadAllPaidReceipts } = require("./download-pagos");
const { recordSuccessfulLogin, saveAccountInfo, loadCookies, saveCookies, PEOPLE_DIR } = require("./profiles-store");
const { loadTemplateCookies, mergeAndSaveTemplateCookies } = require("./template-store");
const { extractAccountInfo } = require("./account-info");
const { loadConfig } = require("./admin-store");

// Pool de Chrome reales: uno o más endpoints CDP, cada uno un perfil
// independiente (ver ecosystem.config.js). CDP_ENDPOINTS tiene prioridad
// si está definida (lista separada por comas); si no, se usa el viejo
// CDP_ENDPOINT singular (compatibilidad), y si tampoco está, un solo
// slot por defecto en el puerto de siempre.
const CDP_ENDPOINTS = (process.env.CDP_ENDPOINTS || process.env.CDP_ENDPOINT || "http://localhost:9222")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const CONNECT_RETRY_MS = 30000;
const NAV_STEP_TIMEOUT_MS = 25000;

// Cada elemento = un Chrome real (normalmente uno solo, "chrome-host-family").
// `browser` se conecta una sola vez por endpoint y se reutiliza entre
// corridas (reconectando solo si se cae). Si hay más de un endpoint en
// CDP_ENDPOINTS, se reparten por turno (round robin) — pero ojo: TODAS
// las corridas que caen en el MISMO endpoint comparten el mismo contexto
// real (ver más abajo) y por eso pasan por el mutex global de más abajo;
// varios endpoints en la práctica solo tiene sentido si cada uno tuviera
// su propio mutex por separado, lo cual hoy no está implementado — con
// un solo Chrome real (el caso normal) esto no aplica.
const slots = CDP_ENDPOINTS.map((endpoint) => ({ endpoint, browser: null }));
let nextSlotIndex = 0;

async function getBrowserForRun(log) {
  const slot = slots[nextSlotIndex];
  nextSlotIndex = (nextSlotIndex + 1) % slots.length;
  if (!slot.browser || !slot.browser.isConnected()) {
    slot.browser = await connectWithRetry(slot.endpoint, log);
  }
  return slot.browser;
}

// Cada corrida abre su propia PESTAÑA (no contexto — el contexto es el
// REAL y persistente, compartido, ver runAutomationInner más abajo) y la
// cierra sola en su propio `finally` al terminar — pero si el proceso se
// traba de verdad a mitad de camino (ej. se corta la conexión con el
// sitio y algo se cuelga en un await que nunca resuelve, en vez de
// lanzar un error normal), el `finally` nunca llega a ejecutarse y esa
// pestaña queda viva en Chrome para siempre. `activePages` lleva
// registro de cada una abierta con su hora de inicio;
// `startStaleContextSweeper` (llamado UNA vez desde server.js al
// arrancar) revisa cada minuto y cierra a la fuerza cualquiera que lleve
// más de STALE_CONTEXT_MS abierta — así nunca se van acumulando pestañas
// colgadas en el servidor. Nunca cierra el CONTEXTO (es el real,
// persistente, compartido con VNC y con la próxima corrida).
const activePages = new Map(); // page -> { startedAt }
const STALE_CONTEXT_MS = 6 * 60 * 1000; // 6 min: de sobra frente a una corrida normal (~1-2 min)

function startStaleContextSweeper(log = console.log) {
  setInterval(async () => {
    const now = Date.now();
    for (const [pg, info] of activePages) {
      if (now - info.startedAt > STALE_CONTEXT_MS) {
        log(`Cerrando una pestaña colgada hace más de ${Math.round(STALE_CONTEXT_MS / 60000)} min (limpieza automática)...`);
        activePages.delete(pg);
        await pg.close().catch(() => {});
      }
    }
  }, 60 * 1000).unref();
}

// Los comprobantes de CADA corrida viven dentro de la carpeta de la
// persona (people/<numeroDocumento>/comprobantes/<runId>/), no en una
// carpeta "runs/" global — así todo lo que le pertenece a alguien (login,
// cookies, datos de cuenta, y ahora también sus PDFs) está en un solo
// lugar, y nunca se mezclan los comprobantes de dos familiares distintos.
function personRunDir(numeroDocumento, runId) {
  return path.join(PEOPLE_DIR, String(numeroDocumento), "comprobantes", runId);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(minMs, maxMs) {
  return minMs + Math.random() * (maxMs - minMs);
}

async function humanPause(minMs, maxMs) {
  await sleep(randomBetween(minMs, maxMs));
}

async function connectWithRetry(endpoint, onLog) {
  onLog(`Conectando a Chrome en ${endpoint} ...`);
  const deadline = Date.now() + CONNECT_RETRY_MS;
  let lastError;
  while (Date.now() < deadline) {
    try {
      return await chromium.connectOverCDP(endpoint);
    } catch (err) {
      lastError = err;
      onLog(`No pude conectar a Chrome todavía (${err.message}), reintentando...`);
      await sleep(2000);
    }
  }
  throw new Error(
    `No pude conectar a Chrome en ${endpoint} tras ${CONNECT_RETRY_MS / 1000}s. ` +
      `¿Está corriendo el proceso PM2 correspondiente a ese slot? Último error: ${lastError && lastError.message}`
  );
}

async function waitForAnyVisible(page, checks, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const [name, locator] of Object.entries(checks)) {
      if (await locator.first().isVisible().catch(() => false)) return name;
    }
    await sleep(250);
  }
  return null;
}

async function findConsultarButton(page, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      const btn = frame.locator("#btn_consultar");
      if (await btn.count().catch(() => 0)) return btn;
    }
    await sleep(300);
  }
  return null;
}

async function saveDebugArtifacts(page, runDir, label) {
  if (!page) return null;
  try {
    const dir = path.join(runDir, `error-${label}`);
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, "screenshot.png"), fullPage: true }).catch(() => {});
    const text = await page
      .locator("body")
      .innerText()
      .catch(() => "(no disponible)");
    fs.writeFileSync(path.join(dir, "visible-text.txt"), text, "utf8");
    fs.writeFileSync(path.join(dir, "url.txt"), page.url(), "utf8");
    return dir;
  } catch {
    return null;
  }
}

function zipDirectory(dir, zipPath) {
  return new Promise((resolve, reject) => {
    execFile("zip", ["-j", zipPath, path.join(dir, "*.pdf")], { shell: true }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

/**
 * @param {{ tipoDocumento: string, numeroDocumento: string, pin: string }} credentials
 * @param {(line: string) => void} onLog
 * @param {{ onLoginConfirmed?: (nombreDetectado: string) => void }} [options] `onLoginConfirmed` se
 *   llama UNA vez, apenas SuAporte confirma el login de verdad (nombre real leído del
 *   tablero) — server.js lo usa para dejar pasar a la persona a /tablero/ ya mismo, SIN
 *   esperar a que termine la descarga de comprobantes (que sigue corriendo acá abajo,
 *   en background, hasta el final de esta función). login.json ya quedó escrito ANTES de
 *   llamar este callback (ver más abajo), así que /session ya puede leerlo apenas se
 *   dispara.
 * @returns {Promise<{ savedCount: number, zipPath: string|null, runDir: string }>}
 */
async function runAutomationInner(credentials, onLog = console.log, options = {}) {
  const { onLoginConfirmed } = options;
  const log = (line) => {
    console.log(line); // PM2 captura esto en sus logs (pm2 logs web-server)
    try {
      onLog(line);
    } catch {
      // un cliente desconectado no debe tumbar la corrida
    }
  };

  // El sufijo aleatorio hace que el runId no sea adivinable a partir de
  // la hora aproximada del envío — sin esto, alguien que ya sabe el
  // número de documento de otro familiar (algo común dentro de una
  // familia) podría construir a mano la URL de descarga de sus
  // comprobantes con solo probar timestamps cercanos.
  const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(4).toString("hex")}`;
  const runDir = personRunDir(credentials.numeroDocumento, runId);
  fs.mkdirSync(runDir, { recursive: true });

  let currentPage = null;

  try {
    const browser = await getBrowserForRun(log);

    // Contexto REAL y persistente del Chrome que ya está corriendo — el
    // mismo que se ve por VNC, con su historial real (cookies +
    // localStorage + lo que sea que el sitio use para confiar en un
    // dispositivo, incluido lo que un newContext() aislado no puede
    // replicar). `runAutomation` (el export de este archivo, ver el
    // final) garantiza con un mutex que nunca hay dos corridas usando
    // este contexto al mismo tiempo.
    const context = browser.contexts()[0] || (await browser.newContext());

    // Limpieza SOLO de las cookies del propio sitio (no las de
    // reCAPTCHA/Google, esas queremos que se acumulen con el tiempo) —
    // para no arrastrar la sesión autenticada de quien haya usado la app
    // justo antes en este mismo contexto.
    await context
      .clearCookies({ domain: /(^|\.)(suaporte\.com\.co|enlace\.com\.co)$/ })
      .catch((err) => {
        log(`No pude limpiar cookies previas del sitio (se sigue igual): ${err.message}`);
      });

    const page = await context.newPage();
    activePages.set(page, { startedAt: Date.now() });
    currentPage = page;

    // Respaldo por si el contexto real todavía no tuviera nada guardado
    // (servidor recién reinstalado, etc.) — normalmente ya está en el
    // perfil real y esto no aporta nada nuevo.
    const sharedCookies = loadTemplateCookies();
    if (sharedCookies && sharedCookies.length) {
      await context.addCookies(sharedCookies).catch((err) => {
        log(`No pude cargar la confianza compartida (se sigue igual): ${err.message}`);
      });
    }

    // El pasaporte propio de ESTA persona, si ya entró antes — encima de
    // lo anterior, tiene prioridad.
    const ownCookies = loadCookies(credentials.numeroDocumento);
    if (ownCookies && ownCookies.length) {
      log(`Cargando sesión guardada de esta persona (${ownCookies.length} cookies)...`);
      await context.addCookies(ownCookies).catch((err) => {
        log(`No pude cargar las cookies guardadas (se sigue igual): ${err.message}`);
      });
    }

    await page.goto("https://www.suaporte.com.co/", { waitUntil: "domcontentloaded" }).catch(() => {});

    log("Iniciando sesión...");
    let loginResult;
    try {
      loginResult = await ensureLoggedIn(page, credentials, {
        onNeedsHuman: () => {
          saveDebugArtifacts(page, runDir, "necesita-humano");
          log(
            "SuAporte pidió verificación adicional (captcha) o el PIN no fue aceptado. " +
              "Esto requiere revisión manual directa en el servidor."
          );
        },
      });
    } catch (err) {
      await saveDebugArtifacts(page, runDir, "login-fallo");
      throw err;
    }
    log(`Login: ${loginResult}`);

    // Esperar a que el tablero esté REALMENTE asentado antes de leer nada
    // o abrir la pestaña de /account: no alcanza con que la URL ya
    // apunte a /tablero/, hay que dejar que la página termine de cargar
    // (overlay de "procesando" fuera + red en reposo) y dar una pausa
    // como la que tomaría una persona mirando la pantalla. Ir demasiado
    // rápido justo después del login es lo que puede hacer que el sitio
    // se queje con errores tipo "No pudimos procesar su solicitud".
    await waitForProcessingOverlayGone(page);
    await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    await humanPause(800, 1500);

    // Confirma quién entró realmente: SuAporte muestra el nombre real en
    // el encabezado ("Usuario <strong>JAIME GIRALDO</strong>", clase
    // .access-User). No hay que confiar en el nombre que la persona
    // escribió en el formulario (alguien puede equivocarse o escribir el
    // nombre de otro familiar por error) — este es el nombre verificado
    // por el propio sitio, y se muestra en el resultado final para que
    // quede claro de quién eran realmente las planillas descargadas.
    let nombreDetectado = null;
    try {
      const raw = await page.locator(".access-User strong").first().innerText({ timeout: 5000 });
      if (raw) {
        nombreDetectado = raw.trim();
        // Único punto de escritura de login.json de todo el flujo (ver
        // profiles-store.js) — recién ACÁ, con el nombre YA confirmado por
        // el sitio, nunca antes. onLoginConfirmed() se dispara DESPUÉS de
        // que el archivo quedó escrito, así que cuando el cliente reciba
        // la señal y llame a POST /session, ya va a encontrar el login
        // guardado.
        recordSuccessfulLogin({
          tipoDocumento: credentials.tipoDocumento,
          numeroDocumento: credentials.numeroDocumento,
          pin: credentials.pin,
          nombreDetectado,
        });
        log(`Sesión confirmada como: ${nombreDetectado}`);
        if (onLoginConfirmed) {
          try {
            onLoginConfirmed(nombreDetectado);
          } catch (err) {
            log(`No pude avisar que el login ya está confirmado (no es crítico, se sigue igual): ${err.message}`);
          }
        }
      }
    } catch {
      log("No pude leer el nombre mostrado por el sitio (no es crítico, se sigue igual).");
    }

    // En cuanto se está en el tablero, se abre /gestion/#/account en una
    // PESTAÑA APARTE (no la principal) para leer los datos de "Mi perfil"
    // (nombre completo, contacto, dirección) y guardarlos en un JSON
    // propio. No es crítico: si falla, la descarga de comprobantes sigue
    // igual (extractAccountInfo nunca lanza).
    log("Abriendo /account en una pestaña aparte para leer los datos de perfil...");
    const accountInfo = await extractAccountInfo(context, log);
    if (accountInfo) {
      saveAccountInfo(credentials.numeroDocumento, accountInfo);
      log("Datos de perfil guardados.");
    }

    log('Buscando "Consulta de planillas guardadas y pagadas"...');
    await waitForProcessingOverlayGone(page);
    const tile = page.locator("#link_consulta_de_planillas_guardadas_y_pagadas");
    let tileState = await waitForAnyVisible(page, { tile }, 3000);

    if (tileState !== "tile") {
      log("Aportante no resuelto todavía; pasando por /gestion/#/ para que la app lo resuelva...");
      await page.goto("https://www.suaporte.com.co/gestion/#/", { waitUntil: "domcontentloaded" });
      await waitForProcessingOverlayGone(page);
      tileState = await waitForAnyVisible(page, { tile }, NAV_STEP_TIMEOUT_MS);
    }

    if (tileState !== "tile") {
      await saveDebugArtifacts(page, runDir, "sin-plitka");
      throw new Error(
        'No apareció la plantilla del tablero (#link_consulta_de_planillas_guardadas_y_pagadas) ni siquiera pasando por /gestion/#/.'
      );
    }
    await humanPause(400, 900);
    await tile.click({ timeout: 10000 });
    await waitForProcessingOverlayGone(page);

    log('Buscando "Consultar planillas" (#btn_consultar) en todos los frames...');
    const consultarBtn = await findConsultarButton(page, NAV_STEP_TIMEOUT_MS);
    if (!consultarBtn) {
      await saveDebugArtifacts(page, runDir, "sin-consultar");
      throw new Error('No encontré el botón "Consultar planillas" (#btn_consultar) en ningún frame.');
    }
    await humanPause(500, 1200);
    await consultarBtn.click();
    await waitForProcessingOverlayGone(page);

    // maxComprobantes es una configuración GLOBAL (panel de
    // administración, admin-store.js) — se lee fresca en cada corrida,
    // así que aplica igual a cualquier familiar, no es algo por persona.
    const { maxComprobantes } = loadConfig();
    const { savedCount } = await downloadAllPaidReceipts(page, context, {
      outDir: runDir,
      onLog: log,
      maxCount: maxComprobantes,
      numeroDocumento: credentials.numeroDocumento,
      runId,
    });

    // Guardar el pasaporte de cookies actualizado de esta persona, ya con
    // todo lo acumulado durante esta corrida (login + navegación +
    // descarga), para la próxima vez que entre.
    try {
      const cookiesNow = await context.cookies();
      saveCookies(credentials.numeroDocumento, cookiesNow);
    } catch (err) {
      log(`No pude guardar el pasaporte de cookies (no es crítico): ${err.message}`);
    }

    // Cerrar sesión y, SOLO si se confirma que quedó realmente
    // deslogueado, SUMAR las cookies resultantes a la plantilla
    // COMPARTIDA (mergeAndSaveTemplateCookies, ver template-store.js) —
    // así se va ACUMULANDO con cada visita real de cada familiar (más
    // historial real = más señal de que el sitio se usa de verdad con el
    // tiempo), sin perder lo que ya se había juntado antes. Nunca se
    // guarda nada acá si no se pudo confirmar el cierre de sesión: mejor
    // quedarse con la plantilla vieja que arriesgar sumar una sesión
    // autenticada como si fuera "compartida" — este chequeo es lo único
    // que hace que acumular sea seguro (selector de logout:
    // #dropdownUserOptions + "Cerrar sesión", tomado de
    // logout-and-capture-login.js — no verificado en este flujo
    // automático todavía, por eso todo el bloque es defensivo y nunca
    // hace fallar la corrida).
    try {
      const toggle = page.locator("#dropdownUserOptions");
      if (await toggle.isVisible({ timeout: 3000 }).catch(() => false)) {
        await toggle.click({ timeout: 5000 });
        await humanPause(300, 700);
        const logoutLink = page.getByText("Cerrar sesión", { exact: false }).first();
        await logoutLink.click({ timeout: 5000 });
        await waitForProcessingOverlayGone(page);
        await humanPause(800, 1500);

        const stillLoggedIn =
          page.url().includes("/tablero/") ||
          page.url().includes("/gestion/") ||
          (await page.locator(".access-User strong").first().isVisible({ timeout: 2000 }).catch(() => false));

        if (!stillLoggedIn) {
          // Solo cookies acá — NO localStorage: se probó guardar también el
          // localStorage post-logout de cada corrida automática y un test
          // limpio (2026-08-10) siguió fallando, así que ese localStorage
          // "post-logout automático" no es confiable como fuente (el sitio
          // puede limpiar/invalidar cosas al cerrar sesión). El localStorage
          // bueno sigue siendo el capturado a mano tras un login real por
          // VNC (capture-template-cookies.js) — no lo pisamos con esto.
          const templateCookies = await context.cookies();
          if (templateCookies.length) {
            const merged = mergeAndSaveTemplateCookies(templateCookies);
            log(`Sesión cerrada y plantilla compartida actualizada (${merged.length} cookies acumuladas en total).`);
          }
        } else {
          log("No se pudo confirmar el cierre de sesión — no se actualiza la plantilla compartida esta vez.");
        }
      } else {
        log('No encontré el menú de usuario ("Cerrar sesión") — no se actualiza la plantilla compartida esta vez.');
      }
    } catch (err) {
      log(`No pude cerrar sesión para actualizar la plantilla (no es crítico): ${err.message}`);
    }

    log(`Listo. Comprobantes descargados: ${savedCount}`);

    let zipPath = null;
    if (savedCount > 0) {
      zipPath = path.join(runDir, "comprobantes.zip");
      try {
        await zipDirectory(runDir, zipPath);
        log("Archivo .zip listo para descargar.");
      } catch (err) {
        log(`No pude crear el .zip (¿está instalado "zip" en el servidor?): ${err.message}`);
        zipPath = null;
      }
    }

    return { savedCount, zipPath, runDir, nombreDetectado };
  } finally {
    // Cerramos SOLO la pestaña de esta corrida (libera memoria) — NUNCA
    // el contexto (es el real, persistente, compartido con VNC y con la
    // próxima corrida) ni el `browser`: Chrome vive fuera de este proceso
    // (start-chrome-host.sh / PM2), y debe seguir corriendo para las
    // próximas corridas.
    if (currentPage) {
      activePages.delete(currentPage); // ya la cerramos nosotros, que el barrido automático no la toque
      await currentPage.close().catch(() => {});
    }
  }
}

// Mutex simple: nunca hay dos corridas usando el contexto real al mismo
// tiempo (compartirlo en simultáneo mezclaría cookies entre personas).
// Cada llamada espera a que termine la anterior (éxito O error, por eso
// el `.then(fn, fn)` — un rechazo de la corrida anterior no debe trabar
// la cola para las siguientes) antes de arrancar la suya.
let mutexChain = Promise.resolve();

function runAutomation(credentials, onLog = console.log, options = {}) {
  const run = mutexChain.then(
    () => runAutomationInner(credentials, onLog, options),
    () => runAutomationInner(credentials, onLog, options)
  );
  mutexChain = run.then(
    () => {},
    () => {}
  );
  return run;
}

module.exports = { runAutomation, personRunDir, startStaleContextSweeper };
