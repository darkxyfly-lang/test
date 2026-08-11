// Guarda los datos de cada persona en SU PROPIA carpeta, para que nunca se
// puedan mezclar entre familiares:
//
//   people/
//     <numeroDocumento>/
//       login.json          <- tipoDocumento/numeroDocumento/pin/nombre +
//                               nombreDetectado/ultimoLogin (confirmados
//                               por el sitio, ver run-automation.js)
//       account-info.json   <- datos de "Mi perfil" (nombre completo,
//                               contacto, dirección) leídos de
//                               /gestion/#/account, ver account-info.js
//       cookies.json        <- "pasaporte de cookies" de ESTA persona
//                               (ver run-automation.js): el Chrome del
//                               servidor es compartido entre toda la
//                               familia, así que antes de cada corrida se
//                               limpia TODO y se cargan solo las cookies
//                               guardadas de quien va a entrar esta vez —
//                               dos objetivos a la vez: nadie hereda la
//                               sesión de otro (se limpia todo primero) y
//                               cada persona conserva su propio historial
//                               de confianza entre visitas (en vez de
//                               entrar siempre con un perfil en blanco).
//
// Nada de esto se sube a git (ver .gitignore). Son archivos planos sin
// cifrar: aceptable acá porque el servidor entero no tiene acceso desde
// fuera de la red local (ver README-FAMILY.md). No copiar este patrón a
// un proyecto expuesto a internet sin cifrar los archivos.

const fs = require("node:fs");
const path = require("node:path");

const PEOPLE_DIR = path.join(__dirname, "people");

function personDir(numeroDocumento) {
  return path.join(PEOPLE_DIR, String(numeroDocumento));
}

function loginFile(numeroDocumento) {
  return path.join(personDir(numeroDocumento), "login.json");
}

function accountInfoFile(numeroDocumento) {
  return path.join(personDir(numeroDocumento), "account-info.json");
}

function cookiesFile(numeroDocumento) {
  return path.join(personDir(numeroDocumento), "cookies.json");
}

function readJsonSafe(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Datos de login de UNA persona (o null si nunca entró antes). */
function loadProfile(numeroDocumento) {
  return readJsonSafe(loginFile(numeroDocumento));
}

/** Lista todos los perfiles (login.json de cada carpeta en people/). */
function loadProfiles() {
  if (!fs.existsSync(PEOPLE_DIR)) return [];
  const result = [];
  for (const numeroDocumento of fs.readdirSync(PEOPLE_DIR)) {
    const data = readJsonSafe(loginFile(numeroDocumento));
    if (data) result.push(data);
  }
  return result;
}

/**
 * ÚNICO punto de escritura de login.json en todo el flujo de login (ver
 * run-automation.js) — se llama SOLO cuando SuAporte YA confirmó el
 * ingreso de verdad (nombre real leído del tablero tras el login, ver
 * ensureLoggedIn). Si el login falla (PIN mal tipeado, captcha, lo que
 * sea), esta función NUNCA se llama — así un intento fallido jamás pisa
 * un login.json bueno que ya existiera de una entrada anterior exitosa:
 * lo guardado siempre es "el último login que de verdad funcionó", nunca
 * "lo último que alguien tipeó". Antes esto se hacía en dos pasos
 * (guardar credenciales ANTES de intentar entrar + confirmar nombre
 * DESPUÉS) — el primer paso ya pisaba el PIN guardado con uno posiblemente
 * malo incluso si el login fallaba después; unificado acá en un solo
 * escritura atómica, solo tras éxito confirmado.
 * @param {{ nombre?: string, tipoDocumento: string, numeroDocumento: string, pin: string, nombreDetectado: string }} datos
 */
function recordSuccessfulLogin({ nombre, tipoDocumento, numeroDocumento, pin, nombreDetectado }) {
  const dir = personDir(numeroDocumento);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const entry = {
    nombre: (nombre || "").trim() || numeroDocumento,
    tipoDocumento,
    numeroDocumento,
    pin,
    actualizado: now,
    nombreDetectado,
    ultimoLogin: now,
  };
  fs.writeFileSync(loginFile(numeroDocumento), JSON.stringify(entry, null, 2), "utf8");
  return entry;
}

/**
 * Guarda los datos de "Mi perfil" (ver account-info.js) en un JSON
 * SEPARADO del login, dentro de la misma carpeta de la persona.
 */
function saveAccountInfo(numeroDocumento, info) {
  const dir = personDir(numeroDocumento);
  fs.mkdirSync(dir, { recursive: true });
  const entry = { ...info, actualizado: new Date().toISOString() };
  fs.writeFileSync(accountInfoFile(numeroDocumento), JSON.stringify(entry, null, 2), "utf8");
  return entry;
}

function loadAccountInfo(numeroDocumento) {
  return readJsonSafe(accountInfoFile(numeroDocumento));
}

/** Cookies guardadas de una persona (array en formato Playwright), o null si nunca entró antes. */
function loadCookies(numeroDocumento) {
  const saved = readJsonSafe(cookiesFile(numeroDocumento));
  return Array.isArray(saved) ? saved : null;
}

/** Sobrescribe las cookies guardadas de una persona tras un login exitoso. */
function saveCookies(numeroDocumento, cookies) {
  const dir = personDir(numeroDocumento);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(cookiesFile(numeroDocumento), JSON.stringify(cookies, null, 2), "utf8");
}

/**
 * Borra por completo la carpeta de una persona (login + account-info).
 * Usado desde el panel de administración para "olvidar" a alguien.
 */
function deletePerson(numeroDocumento) {
  const dir = personDir(numeroDocumento);
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

module.exports = {
  loadProfile,
  loadProfiles,
  recordSuccessfulLogin,
  saveAccountInfo,
  loadAccountInfo,
  loadCookies,
  saveCookies,
  deletePerson,
  PEOPLE_DIR,
};
