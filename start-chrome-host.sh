#!/usr/bin/env bash
# Igual que host_ver/start-chrome-host.sh: abre un Chrome REAL (no el
# Chromium embebido de Playwright, que el sitio bloquea) con puerto de
# depuración remota, bajo Xvfb (pantalla virtual, sin monitor físico).
#
# Pensado para correr como proceso PM2 (ver ecosystem.config.js), que lo
# reinicia solo si se cae.

set -euo pipefail
cd "$(dirname "$0")"

DISPLAY_NUM="${CHROME_DISPLAY:-:99}"
# Nombre de carpeta (no ruta absoluta, para no depender de dónde se
# desplegó el proyecto) — cada slot del pool usa la suya, ver
# ecosystem.config.js.
PROFILE_DIR="$(pwd)/${CHROME_PROFILE_NAME:-.chrome-family-profile}"
PORT="${CDP_PORT:-9222}"

mkdir -p "$PROFILE_DIR"

echo "Iniciando Xvfb en $DISPLAY_NUM ..."
Xvfb "$DISPLAY_NUM" -screen 0 1920x1080x24 &
XVFB_PID=$!
trap 'kill $XVFB_PID 2>/dev/null || true' EXIT

sleep 1
export DISPLAY="$DISPLAY_NUM"

CHROME_BIN=""
for candidate in google-chrome-stable google-chrome chromium-browser chromium; do
  if command -v "$candidate" >/dev/null 2>&1; then
    CHROME_BIN="$candidate"
    break
  fi
done

if [ -z "$CHROME_BIN" ]; then
  echo "No encontré Chrome/Chromium instalado. Instala google-chrome-stable." >&2
  exit 1
fi

echo "Lanzando $CHROME_BIN con puerto de depuración $PORT (perfil: $PROFILE_DIR) ..."
exec "$CHROME_BIN" \
  --remote-debugging-port="$PORT" \
  --remote-debugging-address=127.0.0.1 \
  --user-data-dir="$PROFILE_DIR" \
  --no-sandbox \
  --disable-gpu \
  --disable-dev-shm-usage \
  --disable-blink-features=AutomationControlled \
  --window-size=1920,1080 \
  --no-first-run \
  --no-default-browser-check \
  "https://www.suaporte.com.co/"
