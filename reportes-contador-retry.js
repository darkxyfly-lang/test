// Red de seguridad extra sobre lo que ya garantiza el orden de escritura
// en server.js (archivo a disco ANTES de avisar a Telegram, ver
// reportes-contador-store.js): si el aviso a la contadora falló en el
// momento (bot mal configurado, Telegram caído, sin internet un rato),
// ACÁ se reintenta solo, cada tanto, hasta que quede "sent" — sin que
// nadie tenga que darse cuenta ni reenviar nada a mano. El comprobante
// en sí NUNCA estuvo en riesgo (ya está en people/<doc>/reportes-contador/
// desde el momento en que se subió); esto es solo para que el AVISO
// tampoco se quede perdido en un "failed" silencioso para siempre.

const path = require("node:path");
const { filesDir, listAllPendingReports, updateReportTelegramStatus } = require("./reportes-contador-store");
const { sendReportToBookkeeper } = require("./telegram-notifier");

const RETRY_INTERVAL_MS = 10 * 60 * 1000; // cada 10 minutos alcanza de sobra para esto — no es urgente, solo no debe olvidarse
const MAX_AUTO_ATTEMPTS = 50; // ~8 días reintentando cada 10' — pasado esto, se deja de insistir solo (el archivo sigue ahí, revisar reportes.json a mano)

async function retryPendingReports(log = console.log) {
  const pending = listAllPendingReports();
  for (const { numeroDocumento, record } of pending) {
    if ((record.telegram?.attempts || 0) >= MAX_AUTO_ATTEMPTS) continue;
    const filePath = path.join(filesDir(numeroDocumento), record.storedFilename);
    const result = await sendReportToBookkeeper(record, filePath);
    updateReportTelegramStatus(numeroDocumento, record.id, {
      status: result.ok ? "sent" : "failed",
      attempts: (record.telegram?.attempts || 0) + 1,
      lastError: result.ok ? null : result.error || "telegram_request_failed",
      lastAttemptAt: new Date().toISOString(),
      messageId: result.ok ? result.messageId ?? null : null,
    });
    if (result.ok) {
      log(`[reportes-contador] reintento OK: ${numeroDocumento}/${record.id} avisado a la contadora.`);
    }
  }
}

function startReportRetrySweeper(log = console.log) {
  setInterval(() => {
    retryPendingReports(log).catch((err) => log(`[reportes-contador] error en reintento automático: ${err.message}`));
  }, RETRY_INTERVAL_MS);
}

module.exports = { retryPendingReports, startReportRetrySweeper };
