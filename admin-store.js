// Configuración editable desde el panel de administración (ruta secreta,
// ver ADMIN_SECRET_PATH en ecosystem.config.js), guardada en config.json
// (no en git). Campos:
//   - domain: usado para mostrar el enlace completo en el propio panel
//     (el dominio en sí lo apunta aaPanel/DNS, esto es solo para
//     referencia y para que el usuario no tenga que acordarse).
//   - maxComprobantes: tope GLOBAL de cuántos comprobantes se descargan
//     por corrida (null/0 = sin límite, todos los PAGADA). Aplica a
//     TODA sesión de CUALQUIER familiar por igual — no es por persona,
//     ver run-automation.js/download-pagos.js.
// Queda listo para agregar más ajustes acá sin tocar el resto del código.

const fs = require("node:fs");
const path = require("node:path");

const CONFIG_FILE = path.join(__dirname, "config.json");
const DEFAULTS = { domain: "", maxComprobantes: null };

function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return { ...DEFAULTS };
  try {
    const data = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    return { ...DEFAULTS, ...data };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveConfig(partial) {
  const current = loadConfig();
  const next = { ...current, ...partial, actualizado: new Date().toISOString() };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), "utf8");
  return next;
}

module.exports = { loadConfig, saveConfig, CONFIG_FILE };
