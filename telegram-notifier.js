// Envía el comprobante de pago (ver reportes-contador-store.js) a la
// contadora de la familia por Telegram — un bot + un chat, igual que en
// la referencia legacy (frontend/includes/telegram-notifier.php,
// sendPaymentProofToTelegram) pero reimplementado acá con fetch/FormData
// nativos de Node (no hace falta axios/form-data como dependencia).
//
// El archivo YA está guardado en disco antes de que se llame a nada de
// acá (ver server.js, POST /pago/comprobante) — si esto falla o no está
// configurado, el comprobante no se pierde, solo no se avisa
// automáticamente todavía (ver reportes-contador-store.js:
// updateReportTelegramStatus, "failed"/"pending" quedan igual en
// reportes.json para poder reintentar más adelante).
//
// Config: variables de entorno TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID
// (ver ecosystem.config.js), o si no están seteadas, un archivo LOCAL
// (NO se sube a git, ver .gitignore) telegram-config.local.json en la
// raíz del proyecto — mismo patrón que la referencia PHP. Ver
// telegram-config.example.json para el formato esperado.

const fs = require("node:fs");
const path = require("node:path");

const LOCAL_CONFIG_FILE = path.join(__dirname, "telegram-config.local.json");
const CAPTION_MAX_LENGTH = 1024; // límite de Telegram para el caption de sendDocument

function readLocalConfigFile() {
  if (!fs.existsSync(LOCAL_CONFIG_FILE)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(LOCAL_CONFIG_FILE, "utf8"));
    return {
      botToken: String(data.botToken || data.bot_token || "").trim(),
      chatId: String(data.chatId || data.chat_id || "").trim(),
    };
  } catch {
    return null;
  }
}

function getTelegramConfig() {
  const envToken = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const envChatId = String(process.env.TELEGRAM_CHAT_ID || "").trim();
  if (envToken || envChatId) return { botToken: envToken, chatId: envChatId };
  return readLocalConfigFile() || { botToken: "", chatId: "" };
}

function isValidConfig(config) {
  const { botToken, chatId } = config || {};
  return /^\d+:[A-Za-z0-9_-]+$/.test(botToken || "") && /^-?\d+$/.test(chatId || "");
}

function formatCOP(amount) {
  const n = Number(amount);
  return Number.isFinite(n) ? n.toLocaleString("es-CO") : "No indicado";
}

// "CC70577370" (tal cual sale del PDF, ver receipt-parser.js) -> "CC 70577370",
// solo para que se lea mejor en el mensaje a la contadora — el dato guardado
// en reportes.json queda intacto en su formato original.
function formatDocumentLabel(documentLabel) {
  if (!documentLabel) return null;
  const match = /^([A-Za-z]+)\s*(\d+)$/.exec(documentLabel.trim());
  return match ? `${match[1]} ${match[2]}` : documentLabel;
}

// Formato pedido por la familia para el mensaje a la contadora — SOLO
// nombre, documento, monto y tipo de pago. Nunca el PIN (ver server.js,
// nunca se lo pasa a createReportRecord) ni el número/período de la
// planilla (esos quedan igual en reportes.json para uso interno, ver
// reportes-contador-store.js, pero no hace falta mandárselos a la
// contadora). El nombre del archivo lo muestra Telegram solo, al ser un
// documento adjunto — no hace falta repetirlo acá.
function buildCaption(record) {
  const lines = [
    `Nombre: ${record.fullName || "No indicado"}`,
    formatDocumentLabel(record.documentLabel) || "Documento no indicado",
    `Monto: ${formatCOP(record.amount)} COP`,
    `Tipo de pago: ${record.paymentType || "No indicado"}`,
  ];
  return lines.join("\n").slice(0, CAPTION_MAX_LENGTH);
}

/**
 * @param {object} record Mismo objeto que devuelve createReportRecord() (ver reportes-contador-store.js).
 * @param {string} filePath Ruta ABSOLUTA al archivo ya guardado en disco (req.file.path de multer).
 * @returns {Promise<{ok:boolean, error?:string, httpStatus?:number, messageId?:number|null}>}
 */
async function sendReportToBookkeeper(record, filePath) {
  const config = getTelegramConfig();
  if (!isValidConfig(config)) {
    return { ok: false, error: "telegram_config_missing" };
  }
  if (!fs.existsSync(filePath)) {
    // No debería pasar nunca (se llama siempre después de que multer ya escribió el archivo),
    // pero si pasara, mejor decirlo explícitamente que fallar en silencio.
    return { ok: false, error: "proof_file_unavailable" };
  }

  const caption = buildCaption(record);
  const url = `https://api.telegram.org/bot${config.botToken}/sendDocument`;

  let lastError = "telegram_request_failed";
  let lastStatus = 0;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const fileBuffer = fs.readFileSync(filePath);
      const form = new FormData();
      form.append("chat_id", config.chatId);
      form.append("caption", caption);
      form.append(
        "document",
        new Blob([fileBuffer], { type: record.mimeType || "application/octet-stream" }),
        record.originalName || path.basename(filePath)
      );

      const response = await fetch(url, { method: "POST", body: form });
      const data = await response.json().catch(() => null);
      if (response.ok && data && data.ok) {
        return { ok: true, messageId: data.result?.message_id ?? null };
      }
      lastStatus = response.status;
      lastError = (data && data.description) || `telegram_http_${response.status}`;
    } catch (err) {
      lastError = err.message || "telegram_network_error";
    }
  }
  return { ok: false, error: lastError, httpStatus: lastStatus };
}

module.exports = { getTelegramConfig, isValidConfig, sendReportToBookkeeper };
