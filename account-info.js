// Lee los datos de "Mi perfil" (nombre completo, contacto, dirección)
// desde https://www.suaporte.com.co/gestion/#/account, en una PESTAÑA
// APARTE (no la principal, que sigue con la navegación a planillas), para
// no interferir con el resto del flujo.
//
// Selectores confirmados a partir de HTML real de esa página, compartido
// por el usuario (code_example/family_user_info.html, 2026-08-07). Todos
// los campos son <input>/<select> de un formulario Angular reactivo — los
// valores viven en la propiedad JS del elemento, no en el atributo HTML
// (mismo patrón que la paginación de la tabla de planillas, ver
// ../FINDINGS.md), así que se leen con .inputValue() / selectedIndex, no
// con getAttribute.

const ACCOUNT_URL = "https://www.suaporte.com.co/gestion/#/account";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function inputValue(page, formcontrolname) {
  try {
    const raw = await page.locator(`[formcontrolname="${formcontrolname}"]`).first().inputValue({ timeout: 3000 });
    const trimmed = raw.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

async function selectedOptionText(page, formcontrolname) {
  try {
    const text = await page
      .locator(`[formcontrolname="${formcontrolname}"]`)
      .first()
      .evaluate((el) => {
        const opt = el.options && el.options[el.selectedIndex];
        return opt ? opt.textContent.trim() : null;
      });
    if (!text || text === "Selecciona una opción") return null;
    return text;
  } catch {
    return null;
  }
}

/**
 * Abre /gestion/#/account en una pestaña nueva del mismo contexto, lee los
 * campos y cierra la pestaña. Nunca lanza (devuelve null si algo falla) —
 * esto es información complementaria, no debe tumbar la descarga de
 * comprobantes si por algo no se pudo leer.
 * @param {import('playwright').BrowserContext} context
 * @param {(line: string) => void} log
 * @returns {Promise<object|null>}
 */
async function extractAccountInfo(context, log) {
  let page = null;
  try {
    page = await context.newPage();
    await page.goto(ACCOUNT_URL, { waitUntil: "domcontentloaded" });
    await page.locator('[formcontrolname="name"]').first().waitFor({ state: "visible", timeout: 15000 });
    await sleep(500); // deja que Angular termine de rellenar el formulario con los datos reales

    const info = {
      primerNombre: await inputValue(page, "name"),
      segundoNombre: await inputValue(page, "segundoNombre"),
      primerApellido: await inputValue(page, "primerApellido"),
      segundoApellido: await inputValue(page, "segundoApellido"),
      correoElectronico: await inputValue(page, "correoElectronico"),
      correoElectronicoAdicional: await inputValue(page, "additionalEmail"),
      telefonoFijo: await inputValue(page, "phone"),
      fax: await inputValue(page, "fax"),
      numeroCelular: await inputValue(page, "cellphone"),
      departamento: await selectedOptionText(page, "province"),
      municipio: await selectedOptionText(page, "town"),
      tipoVia: await selectedOptionText(page, "roadPoint"),
      numeroVial: await inputValue(page, "numeroVial"),
      letraVial: await inputValue(page, "letraVial"),
      cuadrante: await selectedOptionText(page, "tipoCuadranteId"),
      numeroPlaca: await inputValue(page, "numeroPlaca"),
      cuadranteViaGeneradora: await inputValue(page, "cuadranteViaGeneradora"),
      numeroViaGeneradora: await inputValue(page, "numeroViaGeneradora"),
      informacionAdicional: await inputValue(page, "informacionAdicional"),
      direccionIngresada: await inputValue(page, "direccionCompleta"),
    };

    log("Información de la cuenta (/account) leída correctamente.");
    return info;
  } catch (err) {
    log(`No pude leer la información de la cuenta (/account): ${err.message}`);
    return null;
  } finally {
    if (page) await page.close().catch(() => {});
  }
}

module.exports = { extractAccountInfo };
