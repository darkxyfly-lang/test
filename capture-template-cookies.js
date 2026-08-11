// Herramienta para correr A MANO cada vez que quieras "recalentar" la
// plantilla COMPARTIDA (cookies + localStorage, ver template-store.js):
// esto es lo que hace que una sesión aislada (newContext(), ver
// run-automation.js) luzca como un navegador real y conocido en vez de
// un dispositivo nuevo — sin esto el sitio rechaza el login incluso con
// cookies correctas (localStorage/IndexedDB del perfil real es lo que
// faltaba, confirmado 2026-08-10).
//
// Cómo usarla:
//   1. Navegá el sitio A MANO desde el Chrome real del servidor (por
//      VNC — ver README-DEPLOY-FAMILY.md §6): entrá con tu propio
//      documento+PIN, mirá el tablero, y CERRÁ SESIÓN antes del paso 2
//      (si termina logueada, este script se niega a guardar, ver abajo).
//   2. Corré esto (no toca la navegación actual, solo lee lo que ya hay
//      en esa pestaña en este momento): node capture-template-cookies.js
//
// Se puede repetir cuando quieras — cada corrida SUMA a lo que ya había
// (no reemplaza), así que "recalentar" de vez en cuando solo refuerza la
// plantilla. run-automation.js también la refuerza solo, automáticamente,
// al final de cada corrida automática que confirma haber cerrado sesión.
//
// Uso: node capture-template-cookies.js
//
// SEGURIDAD: esto se niega a guardar si detecta que la pestaña usada
// terminó con una sesión iniciada (por URL o por el encabezado "Usuario
// <nombre>"). Motivo: la plantilla se carga automáticamente para
// CUALQUIER familiar que nunca usó la app antes — si guardáramos por
// error una sesión autenticada como "plantilla", el próximo familiar
// nuevo podría arrancar viendo la cuenta de otra persona en vez de la
// pantalla de login. El script nunca toca el formulario de login/PIN,
// así que esto no debería pasar, pero se verifica igual antes de
// guardar, por las dudas (ej. si ya había una sesión abierta de antes en
// esa misma pestaña).

const { chromium } = require("playwright");
const {
  mergeAndSaveTemplateCookies,
  mergeAndSaveTemplateLocalStorage,
  TEMPLATE_FILE,
  TEMPLATE_LOCALSTORAGE_FILE,
} = require("./template-store");

const CDP_ENDPOINT = process.env.CDP_ENDPOINT || "http://localhost:9222";

// El sitio real usa más de un origen (ej. www.suaporte.com.co para la
// navegación principal, enlace.com.co detrás de cámara para algunas
// cosas — confirmado viendo IndexedDB real del perfil). No asumimos
// cuáles: recorremos la página principal Y todos sus frames (incluidos
// los de otro origen), leyendo localStorage de cada uno que se deje.
async function captureLocalStorageByOrigin(page) {
  const result = {};
  const targets = [page.mainFrame(), ...page.frames().filter((f) => f !== page.mainFrame())];
  for (const frame of targets) {
    let origin;
    try {
      origin = new URL(frame.url()).origin;
    } catch {
      continue; // about:blank u otro frame sin URL real
    }
    if (!origin || origin === "null") continue;
    try {
      const kv = await frame.evaluate(() => {
        const out = {};
        for (let i = 0; i < window.localStorage.length; i++) {
          const k = window.localStorage.key(i);
          out[k] = window.localStorage.getItem(k);
        }
        return out;
      });
      if (kv && Object.keys(kv).length) {
        result[origin] = { ...(result[origin] || {}), ...kv };
      }
    } catch {
      // frame cross-origin sin acceso, o ya navegó a otra cosa — se ignora, no es crítico
    }
  }
  return result;
}

async function main() {
  console.log(`Conectando a Chrome en ${CDP_ENDPOINT} ...`);
  const browser = await chromium.connectOverCDP(CDP_ENDPOINT);
  const context = browser.contexts()[0];
  if (!context) {
    throw new Error("Chrome está conectado pero no tiene ninguna pestaña abierta.");
  }

  const page = context.pages().find((p) => p.url().includes("suaporte.com.co")) || context.pages()[0];
  if (!page) {
    throw new Error("No encontré ninguna pestaña de suaporte.com.co. Navegá ahí primero (por VNC).");
  }
  console.log(`Leyendo la pestaña actual: ${page.url()}`);

  const url = page.url();
  const loggedInByUrl = url.includes("/tablero/") || url.includes("/gestion/");
  let loggedInByHeader = false;
  try {
    loggedInByHeader = await page.locator(".access-User strong").first().isVisible({ timeout: 2000 });
  } catch {
    // si no se puede leer, no es señal de nada — se sigue con lo que se sepa por URL
  }

  if (loggedInByUrl || loggedInByHeader) {
    console.error(
      "\n⚠️  Esta pestaña terminó con una sesión INICIADA (URL o encabezado de usuario) —\n" +
        "   probablemente ya había una sesión abierta de antes. NO se va a guardar como\n" +
        "   plantilla compartida. Cerrá sesión en el sitio y corré este script de nuevo.\n"
    );
    process.exitCode = 1;
    return;
  }

  const cookies = await context.cookies();
  if (!cookies.length) {
    console.error("\nNo se generó ninguna cookie — algo no cargó bien la home.\n");
    process.exitCode = 1;
    return;
  }

  const merged = mergeAndSaveTemplateCookies(cookies);
  console.log(`Sumadas ${cookies.length} cookie(s) de esta pestaña (${merged.length} en total) en ${TEMPLATE_FILE}`);

  const localStorageByOrigin = await captureLocalStorageByOrigin(page);
  const origins = Object.keys(localStorageByOrigin);
  if (origins.length) {
    mergeAndSaveTemplateLocalStorage(localStorageByOrigin);
    console.log(
      `Guardado localStorage de ${origins.length} origen(es) (${origins.join(", ")}) en ${TEMPLATE_LOCALSTORAGE_FILE}`
    );
  } else {
    console.log("No encontré localStorage para guardar (no es necesariamente un problema).");
  }

  console.log("Listo. Se va a usar automáticamente en cada corrida del script.");
}

main()
  .catch((err) => {
    console.error("Error:", err.message);
    process.exitCode = 1;
  })
  .then(() => process.exit(process.exitCode || 0));
