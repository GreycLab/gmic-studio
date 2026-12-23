#!/usr/bin/env bash
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: This script must be run as root (e.g. sudo $0)."
  exit 1
fi

cd "$(dirname "$0")"

if [ ! -f "backend/requirements.txt" ] || [ ! -f "frontend/package.json" ]; then
  echo "ERROR: Please run this script from inside the 'gmic-studio' project directory."
  exit 1
fi

# Détermine l'utilisateur propriétaire du dossier projet (pour ne pas laisser root propriétaire de .venv / node_modules)
PROJECT_UID="$(stat -c '%u' .)"
PROJECT_GID="$(stat -c '%g' .)"
PROJECT_USER="$(stat -c '%U' .)"
if [ "$PROJECT_UID" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
  PROJECT_USER="${SUDO_USER}"
  PROJECT_UID="$(id -u "${SUDO_USER}")"
  PROJECT_GID="$(id -g "${SUDO_USER}")"
fi

run_as_project_owner() {
  if [ "$PROJECT_UID" -ne 0 ]; then
    su -s /bin/bash "${PROJECT_USER}" -c "$*"
  else
    bash -c "$*"
  fi
}

echo "=== 1. Installing system packages (Debian / Ubuntu) ==="
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y \
  ca-certificates \
  curl \
  gnupg \
  python3 \
  python3-venv \
  python3-pip \
  bubblewrap \
  nodejs \
  npm

# Vérifie que Node.js >= 18 (requis pour Vite 6)
NODE_MAJOR=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -v | sed -E 's/^v([0-9]+).*/\1/' || echo 0)"
fi

if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "=== Node.js < 18 detected (v${NODE_MAJOR}), installing Node.js 20 LTS via NodeSource ==="
  mkdir -p /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_20.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt-get update
  apt-get install -y nodejs
fi

echo "-> Python : $(python3 --version)"
echo "-> Node   : $(node -v) / npm $(npm -v)"
echo "-> bwrap  : $(bwrap --version 2>/dev/null || echo 'installed')"

echo "=== 2. Configuring AppArmor for bubblewrap (Ubuntu 24.04+) ==="
if [ -d "/sys/kernel/security/apparmor" ] && [ -d "/etc/apparmor.d" ] && command -v apparmor_parser >/dev/null 2>&1; then
  if [ -f "/proc/sys/kernel/apparmor_restrict_unprivileged_userns" ] && \
     [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = "1" ]; then
    cat << 'EOF' > /etc/apparmor.d/bwrap
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
EOF
    apparmor_parser -r /etc/apparmor.d/bwrap || systemctl reload apparmor || true
    echo "-> AppArmor profile /etc/apparmor.d/bwrap loaded."
  else
    echo "-> Unprivileged userns not restricted by AppArmor, skipping profile."
  fi
else
  echo "-> AppArmor not active, skipping bwrap profile."
fi

echo "=== 3. Setting up Python virtual environment (backend/.venv) ==="
mkdir -p data/thumbnails workspace
chown -R "${PROJECT_UID}:${PROJECT_GID}" data workspace

if [ ! -x "backend/.venv/bin/python" ]; then
  run_as_project_owner "python3 -m venv backend/.venv"
fi
run_as_project_owner "backend/.venv/bin/python -m pip install --upgrade pip"
run_as_project_owner "backend/.venv/bin/python -m pip install -r backend/requirements.txt"

echo "=== 4. Installing Frontend dependencies & building production bundle ==="
if [ -f "frontend/package-lock.json" ]; then
  run_as_project_owner "cd frontend && npm ci"
else
  run_as_project_owner "cd frontend && npm install"
fi
run_as_project_owner "cd frontend && npm run build"

echo "=== 5. Verifying runtime assets & sandbox ==="
MISSING=0
if [ ! -f "data/gmic_studio.json" ]; then
  echo "[WARN] Missing data/gmic_studio.json"
  MISSING=1
fi
if [ ! -x "data/gmic" ]; then
  echo "[WARN] Missing or non-executable data/gmic"
  MISSING=1
else
  if command -v ldd >/dev/null 2>&1; then
    MISSING_LIBS="$(ldd data/gmic 2>/dev/null | grep 'not found' || true)"
    if [ -n "$MISSING_LIBS" ]; then
      echo "[WARN] Missing shared libraries for data/gmic:"
      echo "$MISSING_LIBS"
      MISSING=1
    else
      echo "[OK] data/gmic shared library dependencies satisfied."
    fi
  fi
fi

if run_as_project_owner "bwrap --ro-bind / / --unshare-net true" >/dev/null 2>&1; then
  echo "[OK] bubblewrap sandbox works as user '${PROJECT_USER}'."
else
  echo "[WARN] bubblewrap test failed as '${PROJECT_USER}' (backend will fall back to direct execution)."
fi

echo ""
echo "======================================================================"
echo " Installation complete!"
if [ "$MISSING" -eq 1 ]; then
  echo " Note: check the [WARN] messages above before starting."
fi
echo "----------------------------------------------------------------------"
echo " Development mode : ./run.sh"
echo " Production mode  : backend/.venv/bin/python -m uvicorn main:app \\"
echo "                      --app-dir backend --host 0.0.0.0 --port 8000"
echo "======================================================================"