#!/usr/bin/env bash
# ==============================================================================
# WindyDash - Systemd Service & Deployment Manager
# Handles installation, auto-detection, syntax verification, reload, and updates.
# ==============================================================================

set -e

# Terminal Colors
C_RESET="\033[0m"
C_BOLD="\033[1m"
C_AMBER="\033[38;5;214m"
C_GREEN="\033[38;5;34m"
C_RED="\033[38;5;196m"
C_CYAN="\033[38;5;75m"
C_DIM="\033[2m"

# Project Paths
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_NAME="windydash.service"
SYSTEMD_DEST="/etc/systemd/system/${SERVICE_NAME}"

print_banner() {
    echo -e "${C_AMBER}${C_BOLD}"
    echo "  ╔═════════════════════════════════════════════════════════════╗"
    echo "  ║         WINDYDASH - LINUX TELEMETRY SYSTEM DAEMON           ║"
    echo "  ╚═════════════════════════════════════════════════════════════╝"
    echo -e "${C_RESET}"
}

# --- 1. Python Interpreter Auto-Detection ---
detect_python() {
    # Check for local virtual environments first
    if [ -f "${SCRIPT_DIR}/.venv/bin/python" ]; then
        echo "${SCRIPT_DIR}/.venv/bin/python"
    elif [ -f "${SCRIPT_DIR}/venv/bin/python" ]; then
        echo "${SCRIPT_DIR}/venv/bin/python"
    else
        command -v python3
    fi
}

PYTHON_BIN="$(detect_python)"

# --- 1b. Ensure Dependencies (Server VM Friendly) ---
ensure_dependencies() {
    if "${PYTHON_BIN}" -c "import fastapi, uvicorn, psutil, icmplib" > /dev/null 2>&1; then
        return 0
    fi

    echo -e "${C_AMBER}⚠ Required Python packages (fastapi, uvicorn, psutil, icmplib) not found for ${PYTHON_BIN}.${C_RESET}"
    local create_venv="y"
    if [ -t 0 ] && [ "${AUTO_YES:-0}" -eq 0 ]; then
        read -r -p "Create local .venv and install requirements.txt? [Y/n]: " create_venv
        create_venv="${create_venv:-y}"
    fi

    if [[ "${create_venv}" =~ ^[Yy]$ ]]; then
        echo -e "${C_CYAN}➤ Creating virtual environment at ${SCRIPT_DIR}/.venv...${C_RESET}"
        python3 -m venv "${SCRIPT_DIR}/.venv"
        PYTHON_BIN="${SCRIPT_DIR}/.venv/bin/python"
        echo -e "${C_CYAN}➤ Installing dependencies from requirements.txt...${C_RESET}"
        "${PYTHON_BIN}" -m pip install --upgrade pip > /dev/null
        "${PYTHON_BIN}" -m pip install -r "${SCRIPT_DIR}/requirements.txt"
        echo -e "${C_GREEN}✔ Virtual environment ready: ${PYTHON_BIN}${C_RESET}"
    else
        echo -e "${C_RED}✖ Missing required Python dependencies. Aborting.${C_RESET}"
        exit 1
    fi
}

# --- 1c. Interactive Environment & VM Configuration ---
get_env_val() {
    local key="$1"
    local default_val="$2"
    if [ -f "${SCRIPT_DIR}/.env" ]; then
        local val
        val=$(grep -E "^${key}=" "${SCRIPT_DIR}/.env" | tail -n 1 | cut -d'=' -f2- | tr -d ' "' || true)
        if [ -n "${val}" ]; then
            echo "${val}"
            return
        fi
    fi
    echo "${default_val}"
}

set_env_val() {
    local key="$1"
    local val="$2"
    local env_file="${SCRIPT_DIR}/.env"
    if [ -f "${env_file}" ] && grep -qE "^#?\s*${key}=" "${env_file}"; then
        sed -i "s|^#*\s*${key}=.*|${key}=${val}|" "${env_file}"
    else
        echo "${key}=${val}" >> "${env_file}"
    fi
}

configure_env() {
    local cur_host cur_port cur_interval cur_rate_limit cur_rate_window cur_user
    cur_host="$(get_env_val "SYSMON_HOST" "127.0.0.1")"
    cur_port="$(get_env_val "SYSMON_PORT" "4242")"
    cur_interval="$(get_env_val "SYSMON_INTERVAL" "1.0")"
    cur_rate_limit="$(get_env_val "RATE_LIMIT" "25")"
    cur_rate_window="$(get_env_val "RATE_WINDOW" "5.0")"
    cur_user="${WINDYDASH_USER:-root}"

    if [ ! -f "${SCRIPT_DIR}/.env" ] && [ -f "${SCRIPT_DIR}/.env.example" ]; then
        cp "${SCRIPT_DIR}/.env.example" "${SCRIPT_DIR}/.env"
    elif [ ! -f "${SCRIPT_DIR}/.env" ]; then
        touch "${SCRIPT_DIR}/.env"
    fi

    if [ -t 0 ] && [ "${AUTO_YES:-0}" -eq 0 ]; then
        echo -e "${C_CYAN}➤ Deployment & Server Configuration (press Enter to keep default):${C_RESET}"
        echo -e "${C_DIM}  Tip: Use 0.0.0.0 for remote access on a server/VM, or 127.0.0.1 for local/tunnel only.${C_RESET}"

        read -r -p "  Bind Host IP [${cur_host}]: " in_host
        cur_host="${in_host:-$cur_host}"

        read -r -p "  Listen Port [${cur_port}]: " in_port
        cur_port="${in_port:-$cur_port}"

        read -r -p "  Telemetry Poll Rate in seconds [${cur_interval}]: " in_interval
        cur_interval="${in_interval:-$cur_interval}"

        read -r -p "  Rate Limit (max requests per window) [${cur_rate_limit}]: " in_rate_limit
        cur_rate_limit="${in_rate_limit:-$cur_rate_limit}"

        read -r -p "  Rate Limit Window in seconds [${cur_rate_window}]: " in_rate_window
        cur_rate_window="${in_rate_window:-$cur_rate_window}"

        read -r -p "  Systemd Service User (root recommended for full hardware/ICMP) [${cur_user}]: " in_user
        cur_user="${in_user:-$cur_user}"
    fi

    WINDYDASH_USER="${cur_user}"
    set_env_val "SYSMON_HOST" "${cur_host}"
    set_env_val "SYSMON_PORT" "${cur_port}"
    set_env_val "SYSMON_INTERVAL" "${cur_interval}"
    set_env_val "RATE_LIMIT" "${cur_rate_limit}"
    set_env_val "RATE_WINDOW" "${cur_rate_window}"

    echo -e "${C_GREEN}✔ Configuration saved to ${SCRIPT_DIR}/.env (${cur_host}:${cur_port}, poll=${cur_interval}s, user=${WINDYDASH_USER})${C_RESET}"
}

# --- 2. Syntax & Integrity Pre-Check ---
verify_syntax() {
    echo -e "${C_CYAN}➤ Verifying Python module integrity...${C_RESET}"
    if ! "${PYTHON_BIN}" -m py_compile "${SCRIPT_DIR}"/*.py > /dev/null 2>&1; then
        echo -e "${C_RED}✖ Syntax check failed! Please fix the errors before reloading the daemon.${C_RESET}"
        "${PYTHON_BIN}" -m py_compile "${SCRIPT_DIR}"/*.py
        exit 1
    fi
    echo -e "${C_GREEN}✔ All Python modules verified successfully.${C_RESET}"
}

# --- 3. Generate Optimized Service Unit File ---
generate_service_unit() {
    SERVICE_USER="${WINDYDASH_USER:-root}"
    local PORT
    PORT="$(get_env_val "SYSMON_PORT" "4242")"
    local CAP_LINES=""
    if [ "${SERVICE_USER}" != "root" ] && [ "${PORT}" -lt 1024 ] 2>/dev/null; then
        CAP_LINES=$'\n# Allow non-root user to bind privileged ports (< 1024)\nAmbientCapabilities=CAP_NET_BIND_SERVICE\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE'
    fi

    echo -e "${C_CYAN}➤ Configuring ${SERVICE_NAME} (User: ${SERVICE_USER})...${C_RESET}"
    
    cat <<EOF > "${SCRIPT_DIR}/${SERVICE_NAME}"
[Unit]
Description=WindyDash Retro Telemetry Daemon & Web Dashboard
Documentation=file:${SCRIPT_DIR}/README.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
WorkingDirectory=${SCRIPT_DIR}
ExecStart="${PYTHON_BIN}" sysmon.py
Restart=always
RestartSec=3${CAP_LINES}

# Safe environment loading
EnvironmentFile=-${SCRIPT_DIR}/.env

# Clean shutdown
KillSignal=SIGTERM
TimeoutStopSec=10
KillMode=mixed

[Install]
WantedBy=multi-user.target
EOF

    echo -e "${C_GREEN}✔ Service file generated with Python: ${PYTHON_BIN}${C_RESET}"
}

# --- 4. Install / Replace Systemd Service ---
install_service() {
    ensure_dependencies
    configure_env
    verify_syntax
    generate_service_unit

    SERVICE_USER="${WINDYDASH_USER:-root}"
    if [ "${SERVICE_USER}" != "root" ]; then
        if ! id "${SERVICE_USER}" >/dev/null 2>&1; then
            echo -e "${C_AMBER}⚠ User '${SERVICE_USER}' does not exist; creating system user '${SERVICE_USER}'...${C_RESET}"
            if [ "$EUID" -ne 0 ]; then
                sudo useradd -r -s /usr/sbin/nologin "${SERVICE_USER}"
            else
                useradd -r -s /usr/sbin/nologin "${SERVICE_USER}"
            fi
        fi

        if [[ "${SCRIPT_DIR}" == /root/* ]]; then
            echo -e "${C_AMBER}⚠ Warning: ${SCRIPT_DIR} is inside /root/, which is usually mode 0700 (inaccessible to '${SERVICE_USER}').${C_RESET}"
            echo -e "${C_DIM}  Consider moving WindyDash to /opt/WindyDash if systemd fails with CHDIR/Permission denied.${C_RESET}"
        fi

        if [ -d "/etc/sudoers.d" ]; then
            echo -e "${C_CYAN}➤ Setting up passwordless dmidecode permissions for user ${SERVICE_USER}...${C_RESET}"
            SUDOERS_FILE="/etc/sudoers.d/windydash"
            SUDOERS_LINE="${SERVICE_USER} ALL=(ALL) NOPASSWD: /usr/sbin/dmidecode, /usr/bin/lshw"
            if [ "$EUID" -ne 0 ]; then
                echo "${SUDOERS_LINE}" | sudo tee "${SUDOERS_FILE}" > /dev/null
                sudo chmod 0440 "${SUDOERS_FILE}"
            else
                echo "${SUDOERS_LINE}" > "${SUDOERS_FILE}"
                chmod 0440 "${SUDOERS_FILE}"
            fi
            echo -e "${C_GREEN}✔ Sudoers permission drop-in configured at ${SUDOERS_FILE}${C_RESET}"
        else
            echo -e "${C_DIM}ℹ /etc/sudoers.d not found (minimal VM without sudo); skipping dmidecode sudoers drop-in.${C_RESET}"
        fi

        # Enable unprivileged ICMP ping for non-root service user
        if [ -w /proc/sys/net/ipv4/ping_group_range ] || [ "$EUID" -ne 0 ]; then
            echo -e "${C_CYAN}➤ Enabling unprivileged ICMP sockets (net.ipv4.ping_group_range)...${C_RESET}"
            if [ "$EUID" -ne 0 ]; then
                sudo sysctl -w net.ipv4.ping_group_range="0 2147483647" > /dev/null 2>&1 || true
                if [ -d "/etc/sysctl.d" ]; then
                    echo 'net.ipv4.ping_group_range = 0 2147483647' | sudo tee /etc/sysctl.d/99-windydash-icmp.conf > /dev/null 2>&1 || true
                fi
            else
                sysctl -w net.ipv4.ping_group_range="0 2147483647" > /dev/null 2>&1 || true
                if [ -d "/etc/sysctl.d" ]; then
                    echo 'net.ipv4.ping_group_range = 0 2147483647' > /etc/sysctl.d/99-windydash-icmp.conf 2>/dev/null || true
                fi
            fi
        fi
    fi

    echo -e "${C_CYAN}➤ Installing service to ${SYSTEMD_DEST}...${C_RESET}"
    if [ "$EUID" -ne 0 ]; then
        sudo cp "${SCRIPT_DIR}/${SERVICE_NAME}" "${SYSTEMD_DEST}"
        sudo systemctl daemon-reload
        sudo systemctl enable --now "${SERVICE_NAME}"
    else
        cp "${SCRIPT_DIR}/${SERVICE_NAME}" "${SYSTEMD_DEST}"
        systemctl daemon-reload
        systemctl enable --now "${SERVICE_NAME}"
    fi

    echo -e "${C_GREEN}✔ ${SERVICE_NAME} installed, enabled, and started!${C_RESET}"
    show_status
}

# --- 5. Reload / Update Daemon ---
reload_service() {
    verify_syntax

    echo -e "${C_CYAN}➤ Reloading and restarting ${SERVICE_NAME}...${C_RESET}"
    if [ "$EUID" -ne 0 ]; then
        # Re-copy in case service parameters changed
        if [ -f "${SCRIPT_DIR}/${SERVICE_NAME}" ]; then
            sudo cp "${SCRIPT_DIR}/${SERVICE_NAME}" "${SYSTEMD_DEST}"
        fi
        sudo systemctl daemon-reload
        sudo systemctl restart "${SERVICE_NAME}"
    else
        if [ -f "${SCRIPT_DIR}/${SERVICE_NAME}" ]; then
            cp "${SCRIPT_DIR}/${SERVICE_NAME}" "${SYSTEMD_DEST}"
        fi
        systemctl daemon-reload
        systemctl restart "${SERVICE_NAME}"
    fi

    # Check health
    sleep 1
    if systemctl is-active --quiet "${SERVICE_NAME}" 2>/dev/null; then
        echo -e "${C_GREEN}✔ ${SERVICE_NAME} reloaded successfully and is ACTIVE.${C_RESET}"
        show_status
    else
        echo -e "${C_RED}✖ Service failed to start. Showing recent journal logs:${C_RESET}"
        journalctl -u "${SERVICE_NAME}" -n 25 --no-pager
        exit 1
    fi
}

# --- 6. Show Status & Access URL ---
show_status() {
    local PORT HOST DISPLAY_HOST
    PORT="$(get_env_val "SYSMON_PORT" "4242")"
    HOST="$(get_env_val "SYSMON_HOST" "127.0.0.1")"
    DISPLAY_HOST="${HOST}"
    if [ "${HOST}" = "0.0.0.0" ]; then
        DISPLAY_HOST="$(hostname -I 2>/dev/null | awk '{print $1}')"
        DISPLAY_HOST="${DISPLAY_HOST:-<server-ip>}"
    fi

    echo ""
    echo -e "${C_AMBER}${C_BOLD}SERVICE STATUS:${C_RESET}"
    systemctl status "${SERVICE_NAME}" --no-pager -l || true
    echo ""
    echo -e "${C_GREEN}${C_BOLD}WindyDash is live at: ${C_CYAN}http://${DISPLAY_HOST}:${PORT}${C_RESET}"
    if [ "${HOST}" = "0.0.0.0" ]; then
        echo -e "${C_DIM}Note: Ensure TCP port ${PORT} is open in your VM firewall/security group if accessing remotely.${C_RESET}"
    fi
    echo ""
}

# --- 7. Live Logs ---
show_logs() {
    echo -e "${C_CYAN}➤ Streaming live logs for ${SERVICE_NAME} (Ctrl+C to exit)...${C_RESET}"
    journalctl -u "${SERVICE_NAME}" -f -n 50
}

# --- 8. Stop Service ---
stop_service() {
    echo -e "${C_AMBER}➤ Stopping ${SERVICE_NAME}...${C_RESET}"
    if [ "$EUID" -ne 0 ]; then
        sudo systemctl stop "${SERVICE_NAME}"
    else
        systemctl stop "${SERVICE_NAME}"
    fi
    echo -e "${C_GREEN}✔ Service stopped.${C_RESET}"
}

# --- CLI Router ---
print_banner

ACTION="${1:-}"
AUTO_YES=0
for arg in "$@"; do
    if [ "${arg}" = "--yes" ] || [ "${arg}" = "-y" ]; then
        AUTO_YES=1
    fi
done

case "${ACTION}" in
    install|setup)
        install_service
        ;;
    configure|config)
        configure_env
        ;;
    reload|restart|update|refresh)
        reload_service
        ;;
    status)
        show_status
        ;;
    logs|log)
        show_logs
        ;;
    stop)
        stop_service
        ;;
    help|--help|-h)
        echo "Usage: ./service.sh [COMMAND] [--yes|-y]"
        echo ""
        echo "Commands:"
        echo "  install / setup       Configure .env, install dependencies if needed, and enable windydash.service"
        echo "  configure / config    Interactively update .env (host, port, poll rate, rate limit, user)"
        echo "  reload / update       Verify Python syntax, reload systemd, and refresh the daemon"
        echo "  status                Display current systemd status and dashboard URL"
        echo "  logs                  Follow real-time journal logs"
        echo "  stop                  Stop the running service"
        echo ""
        echo "Options:"
        echo "  --yes, -y             Non-interactive mode (accept defaults / existing .env)"
        echo ""
        echo "Tip: Run './service.sh update' whenever you modify Python files or HTML/JS/CSS."
        ;;
    *)
        # Default behavior: if service file already exists in /etc/systemd/system, reload it; otherwise install it!
        if [ -f "${SYSTEMD_DEST}" ]; then
            echo -e "${C_AMBER}Detected existing service. Updating and refreshing...${C_RESET}"
            reload_service
        else
            echo -e "${C_AMBER}Setting up and installing new service...${C_RESET}"
            install_service
        fi
        ;;
esac
