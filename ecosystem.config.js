// Configuración de PM2:
//   1. chrome-host-family -> UN Chrome real bajo Xvfb (perfil
//      `.chrome-family-profile`). Corre siempre. Se precalienta a mano
//      UNA vez por VNC (login real + logout, ver README-DEPLOY-FAMILY.md
//      §6) y de ahí en más el script nunca lo toca directamente — solo
//      lee de él para armar la plantilla compartida
//      (capture-template-cookies.js). Cada corrida automática usa su
//      propio `newContext()` aislado (ver run-automation.js), así que UN
//      solo Chrome real alcanza para cualquier cantidad de familiares en
//      paralelo — si algún día hiciera falta repartir carga entre más de
//      un Chrome real, se puede agregar otro bloque igual a este con
//      CHROME_DISPLAY/CDP_PORT/CHROME_PROFILE_NAME distintos y sumar su
//      puerto, separado por coma, a CDP_ENDPOINTS abajo (no es necesario
//      para que la concurrencia funcione, solo para más capacidad).
//   2. web-server-family -> la página con el formulario + endpoint que
//      corre la automatización.
//
// Uso: pm2 start ecosystem.config.js   (dentro de esta carpeta)

module.exports = {
  apps: [
    {
      name: "chrome-host-family",
      script: "./start-chrome-host.sh",
      interpreter: "bash",
      autorestart: true,
      restart_delay: 3000,
      max_restarts: 20,
      env: {
        CHROME_DISPLAY: ":98",
        CDP_PORT: "9223",
      },
    },
    {
      name: "web-server-family",
      script: "./server.js",
      interpreter: "node",
      autorestart: true,
      restart_delay: 2000,
      env: {
        PORT: "3050",
        HOST: "0.0.0.0",
        CDP_ENDPOINTS: "http://localhost:9223",
        // Ruta secreta de la panel de administración (antes /panel — un
        // nombre adivinable). Cambiá este valor por lo que quieras (solo
        // letras/números/guiones) y la panel se sirve en
        // https://tu-dominio/ESTE-VALOR/ en vez de /panel. No lo
        // publiques en ningún sitio ni lo compartas fuera de la familia.
        ADMIN_SECRET_PATH: "1e717cc2bc50737792d9bfaf",
        // Bot de Telegram para el reporte a la contadora (ver
        // README-DEPLOY-FAMILY.md §5.1) — sin esto el comprobante que sube
        // la familia en /pago/ igual se guarda en people/<doc>/reportes-contador/,
        // solo no se avisa automático. Completar antes de publicar, o
        // dejar vacío y usar telegram-config.local.json en su lugar.
        TELEGRAM_BOT_TOKEN: "",
        TELEGRAM_CHAT_ID: "",
      },
    },
  ],
};
