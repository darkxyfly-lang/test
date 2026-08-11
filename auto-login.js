// Inicia sesión automáticamente en SuAporte con las credenciales que se le
// pasan (no lee un archivo fijo — cada corrida puede ser de una persona
// distinta de la familia).
//
// Misma lógica confirmada funcionando en host_ver / la versión de
// escritorio (ver ../FINDINGS.md en better-suaporte para el detalle
// completo de cómo se descubrió cada cosa):
//   - Al entrar "fresco" a "/" puede aparecer primero una pantalla
//     "Bienvenido a Enlace Operativo" con dos opciones; hay que elegir
//     "¡Ya estoy registrado en Enlace Operativo!".
//   - "Tipo de identificación" es un <select> NATIVO -> selectOption({label}).
//   - El PIN se introduce con un teclado numérico virtual EN ORDEN
//     ALEATORIO, y el dígito NO es texto en el DOM (se dibuja por CSS) ->
//     se busca por el atributo `numbers`, ej. <span numbers="7">.
//   - Tras "Ingresar" corre un reCAPTCHA v2 invisible.
//   - Entre pantallas aparece un overlay "Estamos procesando tu solicitud"
//     que hay que esperar a que desaparezca antes de interactuar.
//
// Por seguridad esto NUNCA reintenta un PIN automáticamente: si el login no
// se completa solo, se detiene (riesgo de bloqueo de cuenta si se reintenta
// a ciegas).

const HUMAN_WAIT_MS = 120000;
const STEP_TIMEOUT_MS = 20000;
const OVERLAY_TIMEOUT_MS = 20000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(minMs, maxMs) {
  return minMs + Math.random() * (maxMs - minMs);
}

async function humanPause(minMs, maxMs) {
  await sleep(randomBetween(minMs, maxMs));
}

// EXPERIMENTO (2026-08-10, sin confirmar): el usuario notó que un login
// que había fallado con "No pudimos procesar su solicitud" pasó a andar
// justo después de mover el mouse a mano por VNC (input real de X11, no
// CDP). Esto crea un "paseo" de mouse EN SEGUNDO PLANO que corre todo el
// tiempo que dura el login (no solo un par de momentos puntuales) —
// mezcla de círculos, cruces (de un punto a otro) y puntos sueltos, con
// pausas al azar entre movimientos. Se puede pausar (`.pause()`) justo
// antes de un clic/tecleo real y reanudar (`.resume()`) después, para
// que nunca compita con una interacción de verdad (dos `mouse.move()` a
// la vez podrían hacer que un clic real caiga en el lugar equivocado).
// Si con el tiempo se ve que no cambia nada para el sitio, se puede
// quitar sin tocar el resto del flujo (queda todo detrás de esta única
// función + sus llamados a pause/resume/stop).
function createMouseWanderer(page) {
  let stopped = false;
  let paused = false;
  let timer = null;

  async function circle() {
    const viewport = page.viewportSize() || { width: 1280, height: 800 };
    const cx = randomBetween(150, Math.max(151, viewport.width - 150));
    const cy = randomBetween(120, Math.max(121, viewport.height - 120));
    const radius = randomBetween(30, 110);
    const clockwise = Math.random() < 0.5;
    const steps = Math.floor(randomBetween(8, 16));
    for (let i = 0; i <= steps; i++) {
      if (paused || stopped) return;
      const angle = (i / steps) * Math.PI * 2 * (clockwise ? 1 : -1);
      await page.mouse.move(cx + radius * Math.cos(angle), cy + radius * Math.sin(angle), { steps: 2 }).catch(() => {});
      await sleep(randomBetween(25, 70));
    }
  }

  async function cross() {
    const viewport = page.viewportSize() || { width: 1280, height: 800 };
    for (let i = 0; i < 2; i++) {
      if (paused || stopped) return;
      const x = randomBetween(50, Math.max(51, viewport.width - 50));
      const y = randomBetween(50, Math.max(51, viewport.height - 50));
      await page.mouse.move(x, y, { steps: Math.floor(randomBetween(6, 14)) }).catch(() => {});
      await sleep(randomBetween(60, 150));
    }
  }

  async function randomPoint() {
    const viewport = page.viewportSize() || { width: 1280, height: 800 };
    const x = randomBetween(40, Math.max(41, viewport.width - 40));
    const y = randomBetween(40, Math.max(41, viewport.height - 40));
    await page.mouse.move(x, y, { steps: Math.floor(randomBetween(4, 10)) }).catch(() => {});
  }

  async function tick() {
    if (stopped) return;
    if (!paused) {
      try {
        const roll = Math.random();
        if (roll < 0.34) await circle();
        else if (roll < 0.67) await cross();
        else await randomPoint();
      } catch {
        // la página pudo haber navegado/cerrado justo en este momento — no es crítico
      }
    }
    if (!stopped) timer = setTimeout(tick, randomBetween(400, 1400));
  }

  tick();

  return {
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

// Ejecuta `fn` con el paseo de mouse en pausa (para que no compita con un
// clic/tecleo real) y lo reanuda al terminar, pase lo que pase.
async function withWandererPaused(wanderer, fn) {
  wanderer.pause();
  try {
    return await fn();
  } finally {
    wanderer.resume();
  }
}

// El tipo de documento es un dato de autenticación: debe elegirse de forma
// determinista. Aceptamos tanto el código corto que usa nuestro frontend
// ("CC", "CE", etc.) como el texto visible guardado en login.json.
async function selectDocumentTypeLikeHuman(_page, select, requestedType) {
  const target = String(requestedType || "").trim();
  const options = await select.locator("option").evaluateAll((nodes) =>
    nodes.map((option) => ({
      value: String(option.value || "").trim(),
      label: String(option.textContent || "").trim(),
    }))
  );
  const wanted = options.find(
    (option) => option.value.toLocaleLowerCase() === target.toLocaleLowerCase() || option.label === target
  );

  if (!wanted || !wanted.value) {
    throw new Error(`No encontré la opción "${requestedType}" en el selector de tipo de documento.`);
  }

  await select.selectOption({ value: wanted.value }, { timeout: 8000 });
  await humanPause(150, 350);

  const selected = await select.locator("option:checked").evaluate((option) => ({
    value: String(option.value || "").trim(),
    label: String(option.textContent || "").trim(),
  }));
  if (selected.value !== wanted.value) {
    throw new Error(
      `El selector dejó "${selected.label}" (${selected.value}) en vez de "${wanted.label}" (${wanted.value}).`
    );
  }
}

async function typeLikeHuman(locator, text, { minDelay = 90, maxDelay = 220 } = {}) {
  await locator.click();
  await locator.fill("");
  for (const char of String(text)) {
    await locator.pressSequentially(char, { delay: 0 });
    await sleep(randomBetween(minDelay, maxDelay));
  }
}

function isLoggedInUrl(url) {
  return url.includes("/tablero/") || url.includes("/gestion/");
}

async function waitForAnyVisible(page, checks, timeout = STEP_TIMEOUT_MS) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (isLoggedInUrl(page.url())) return "logged-in";
    for (const [name, locator] of Object.entries(checks)) {
      if (await locator.first().isVisible().catch(() => false)) return name;
    }
    await sleep(200);
  }
  return null;
}

async function waitForProcessingOverlayGone(page, timeout = OVERLAY_TIMEOUT_MS) {
  const overlay = page.getByText("Estamos procesando tu solicitud", { exact: false }).first();
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const visible = await overlay.isVisible().catch(() => false);
    if (!visible) return true;
    await sleep(250);
  }
  return false;
}

function pinDigitLocator(page, digit) {
  return page.locator(`#teclado-virtual [numbers="${digit}"]`).first();
}

async function clickPinDigit(page, digit) {
  await pinDigitLocator(page, digit).click({ timeout: 5000 });
}

// Cuando el login falla, el sitio muestra el mensaje en
// <p id="error-login">...</p> (confirmado en vivo, 2026-08-07, probando
// UNA vez con datos incorrectos a propósito en una ventana incógnito
// aparte — no se prueba esto contra la cuenta real para no arriesgar un
// bloqueo). Aparece tanto si el tipo/número de documento no coincide
// (paso 1, antes de llegar siquiera al teclado de PIN) como -
// probablemente, no confirmado - si el PIN es incorrecto (paso 2). Se
// deja además una lista de selectores genéricos como respaldo por si el
// sitio cambia de marcado.
async function extractLoginErrorText(page) {
  const selectors = [
    "#error-login",
    ".alert-danger",
    ".alert.alert-danger",
    ".text-danger",
    ".invalid-feedback",
    '[role="alert"]',
    ".toast-message",
    ".mensaje-error",
    ".msg-error",
    ".error-message",
    ".smscontainer-advertency",
    ".smscontainer",
  ];
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    if (await loc.count().catch(() => 0)) {
      const visible = await loc.isVisible().catch(() => false);
      if (visible) {
        const text = (await loc.innerText().catch(() => "")).trim();
        if (text) return text;
      }
    }
  }
  return null;
}

/**
 * Se asegura de que `page` termine en una sesión iniciada, usando las
 * credenciales de la persona que apretó el botón esta vez.
 * @param {import('playwright').Page} page
 * @param {{ tipoDocumento: string, numeroDocumento: string, pin: string }} credentials
 * @param {{ onNeedsHuman?: () => void }} [options]
 */
async function ensureLoggedIn(page, credentials, { onNeedsHuman } = {}) {
  if (!credentials || !credentials.tipoDocumento || !credentials.numeroDocumento || !credentials.pin) {
    throw new Error("Faltan credenciales (tipoDocumento/numeroDocumento/pin).");
  }

  if (isLoggedInUrl(page.url())) return "already-logged-in";

  // Un "paseo" de mouse en segundo plano para TODA esta ventana/sesión —
  // se pausa justo antes de cada clic/tecleo real (ver withWandererPaused
  // más abajo) y se reanuda después, así nunca compite con una
  // interacción de verdad. Se para pase lo que pase (éxito o error).
  const wanderer = createMouseWanderer(page);

  try {
    await page.goto("https://www.suaporte.com.co/", { waitUntil: "domcontentloaded" });
    await waitForProcessingOverlayGone(page);
    await humanPause(400, 900);

    let state = await waitForAnyVisible(page, {
      chooser: page.getByText("Ya estoy registrado", { exact: false }),
      form: page.getByPlaceholder("Número de identificación"),
    });

    if (state === "logged-in") return "already-logged-in";

    if (state === "chooser") {
      await humanPause(300, 700);
      await withWandererPaused(wanderer, () =>
        page.getByText("Ya estoy registrado", { exact: false }).first().click({ timeout: 8000 })
      );
      await waitForProcessingOverlayGone(page);
      state = await waitForAnyVisible(page, {
        form: page.getByPlaceholder("Número de identificación"),
      });
    }

    if (state !== "form") {
      throw new Error(
        `No reconocí la pantalla de login (estado detectado: ${state || "ninguno"}). ` +
          "El sitio pudo haber cambiado su interfaz; revisa manualmente."
      );
    }
    await humanPause(400, 900);

    const select = page.locator("select").first();
    await withWandererPaused(wanderer, () => selectDocumentTypeLikeHuman(page, select, credentials.tipoDocumento));
    await humanPause(300, 700);

    const numeroInput = page.getByPlaceholder("Número de identificación").first();
    await withWandererPaused(wanderer, () => typeLikeHuman(numeroInput, credentials.numeroDocumento));
    await humanPause(400, 900);

    await withWandererPaused(wanderer, () => page.getByText("Continuar", { exact: false }).first().click({ timeout: 8000 }));
    await waitForProcessingOverlayGone(page);

    // El tipo/número de documento puede ser rechazado aquí mismo, antes de
    // llegar al teclado de PIN (confirmado en vivo: <p id="error-login">).
    // Se detecta explícitamente en vez de esperar los 20s completos para
    // luego fallar con un mensaje genérico.
    const pinState = await waitForAnyVisible(page, {
      keypad: page.getByText("Borrar", { exact: true }),
      error: page.locator("#error-login"),
    });
    if (pinState === "error") {
      const errorText = await extractLoginErrorText(page);
      throw new Error(
        errorText
          ? `El sitio rechazó el ingreso: "${errorText}"`
          : "El sitio rechazó el tipo/número de documento."
      );
    }
    if (pinState !== "keypad") {
      throw new Error(
        `Tras "Continuar" no apareció el teclado de PIN (estado: ${pinState || "ninguno"}). ` +
          "Puede que el tipo/número de documento sea incorrecto o la pantalla cambió."
      );
    }
    await humanPause(500, 1100);

    for (const digit of String(credentials.pin)) {
      await withWandererPaused(wanderer, () => clickPinDigit(page, digit));
      await humanPause(180, 480);
    }
    await humanPause(300, 700);
    await withWandererPaused(wanderer, () => page.getByText("Ingresar", { exact: true }).first().click({ timeout: 8000 }));
    await waitForProcessingOverlayGone(page);

    const autoDeadline = Date.now() + 15000;
    while (Date.now() < autoDeadline) {
      if (isLoggedInUrl(page.url())) return "logged-in";
      const earlyError = await extractLoginErrorText(page);
      if (earlyError) {
        throw new Error(`El sitio rechazó el ingreso: "${earlyError}"`);
      }
      await sleep(500);
    }

    if (onNeedsHuman) await onNeedsHuman();

    const humanDeadline = Date.now() + HUMAN_WAIT_MS;
    while (Date.now() < humanDeadline) {
      if (isLoggedInUrl(page.url())) return "logged-in-after-human";
      await sleep(1000);
    }

    const lateError = await extractLoginErrorText(page);
    throw new Error(
      lateError
        ? `El sitio rechazó el ingreso: "${lateError}"`
        : "El login no se completó. Puede haber un captcha visible sin resolver o el PIN puede ser incorrecto."
    );
  } finally {
    wanderer.stop();
  }
}

module.exports = { ensureLoggedIn, waitForProcessingOverlayGone };
