/**
 * WindyDash - Frontend Application & Telemetry Visualizer
 * Optimized for low client CPU/RAM usage with modern animations and network tools:
 * - Smart chart updating: only renders charts on the active, visible tab
 * - Pauses canvas repaints when browser tab is hidden/minimized
 * - Interactive real-time process search/filter
 * - Storage filesystem capacity meters with color-coded warning thresholds
 * - DNS record resolution & TCP port reachability tools
 * - Fixed peripherals rendering (displays, USB, and Thunderbolt)
 * - Secured target management & instant target recheck
 */

// --- Authentication & Handshake ---
let authToken = localStorage.getItem("dash_token") || sessionStorage.getItem("dash_token") || "";
let currentOperator = localStorage.getItem("dash_operator") || sessionStorage.getItem("dash_operator") || "";
let isSetupMode = false;

const protocol = window.location.protocol === "https:" ? "wss://" : "ws://";
const host = window.location.host || "127.0.0.1:4040";
const MAX_POINTS = 60;
let ws, retryTimer, latest = null;
let activeTab = "overview";
let procFilterTerm = "";

const history = {
    cpu: [], mem: [], swap: [], rx: [], tx: [], read: [], write: [], load: [], time: []
};

// --- DOM & Formatting Utilities ---
const $ = id => document.getElementById(id);

const fmtBytes = (n = 0) => {
    const u = ["B", "KB", "MB", "GB", "TB"];
    if (!n || n <= 0) return "0 B";
    let i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), u.length - 1);
    return `${(n / (1024 ** i)).toFixed(i ? 1 : 0)} ${u[i]}`;
};

const fmtRate = n => `${fmtBytes(n)}/s`;
const fmtPct = n => `${Number(n || 0).toFixed(1)}%`;
const fmtTemp = n => `${Number(n || 0).toFixed(1)} °C`;

const esc = s => String(s ?? "").replace(/[&<>"']/g, m => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
}[m]));

function push(a, v) {
    a.push(Number(v) || 0);
    if (a.length > MAX_POINTS) a.shift();
}

function labels() {
    return history.time.map((_, i) => i - history.time.length + 1);
}

// --- Chart Initialization & Factory ---
function chart(id, label, datasets, unit = "") {
    const el = $(id);
    if (!el) return null;
    return new Chart(el, {
        type: "line",
        data: {
            labels: labels(),
            datasets: datasets.map(d => ({
                label: d.label,
                data: d.data,
                borderColor: d.borderColor,
                backgroundColor: d.backgroundColor || "transparent",
                fill: false,
                tension: 0.35,
                pointRadius: 0,
                borderWidth: 2
            }))
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            animation: false,
            plugins: { legend: { display: datasets.length > 1 } },
            scales: {
                x: { display: false },
                y: {
                    beginAtZero: true,
                    ticks: { callback: v => unit ? `${v}${unit}` : v },
                    grid: { color: "rgba(127,140,160,.12)" }
                }
            }
        }
    });
}

let charts = {};

function initCharts() {
    charts.ovCpu = chart("overviewCpuChart", "CPU %", [{ label: "CPU", data: history.cpu, borderColor: "#df5a35" }], "%");
    charts.ovMem = chart("overviewMemChart", "Memory %", [{ label: "Memory", data: history.mem, borderColor: "#5cd4a8" }], "%");
    
    const coreEl = $("coreChart");
    if (coreEl) {
        charts.core = new Chart(coreEl, {
            type: "bar",
            data: { labels: [], datasets: [{ label: "Usage %", data: [], backgroundColor: "#df5a35", borderRadius: 3 }] },
            options: { responsive: true, maintainAspectRatio: false, animation: false, scales: { y: { beginAtZero: true, max: 100 } } }
        });
    }

    charts.freq = chart("freqChart", "MHz", [{ label: "Frequency", data: [], borderColor: "#f2b744" }], "");
    
    const memEl = $("memoryChart");
    if (memEl) {
        charts.memory = new Chart(memEl, {
            type: "doughnut",
            data: { labels: ["Used", "Available"], datasets: [{ data: [0, 100], backgroundColor: ["#5cd4a8", "rgba(255, 255, 255, 0.08)"], borderWidth: 0 }] },
            options: { responsive: true, maintainAspectRatio: false, animation: false }
        });
    }

    charts.swap = chart("swapChart", "Swap %", [{ label: "Swap", data: history.swap, borderColor: "#ef4444" }], "%");
    charts.load = chart("loadChart", "Load", [{ label: "1m", data: history.load, borderColor: "#df5a35" }]);
    charts.net = chart("networkChart", "Network", [
        { label: "RX", data: history.rx, borderColor: "#5cd4a8" },
        { label: "TX", data: history.tx, borderColor: "#f2b744" }
    ], "");
    charts.disk = chart("diskChart", "Disk", [
        { label: "Read", data: history.read, borderColor: "#5cd4a8" },
        { label: "Write", data: history.write, borderColor: "#df5a35" }
    ], "");
}

function updateChart(c) {
    if (!c || document.hidden) return;
    c.data.labels = labels();
    c.update("none");
}

function refreshActiveTabCharts() {
    if (document.hidden) return;
    const allChannels = ["cpu", "mem", "processes", "net", "disk", "sensors", "overview", "system", "gpu", "battery", "peripherals"];
    const allHeld = allChannels.every(c => pauseState[c]);

    if (activeTab === "overview") {
        if (!pauseState.overview && !pauseState.cpu) updateChart(charts.ovCpu);
        if (!pauseState.overview && !pauseState.mem) updateChart(charts.ovMem);
    } else if (activeTab === "processor" && latest) {
        if (!pauseState.cpu) {
            const c = latest.cpu || {};
            if (charts.core) {
                charts.core.data.labels = (c.per_core_percent || []).map((_, i) => `C${i}`);
                charts.core.data.datasets[0].data = c.per_core_percent || [];
                charts.core.update("none");
            }
            if (charts.freq) {
                charts.freq.data.labels = (c.per_core_freq_mhz || []).map((_, i) => `C${i}`);
                charts.freq.data.datasets[0].data = c.per_core_freq_mhz || [];
                charts.freq.update("none");
            }
            updateChart(charts.cpu);
        }
    } else if (activeTab === "memory" && latest) {
        if (!pauseState.mem) {
            const m = latest.memory || {};
            if (charts.memory) {
                charts.memory.data.datasets[0].data = [m.used || 0, m.available || 0];
                charts.memory.update("none");
            }
            updateChart(charts.swap);
            updateChart(charts.mem);
        }
    } else if (activeTab === "system") {
        if (!pauseState.system && !allHeld) updateChart(charts.load);
    } else if (activeTab === "network") {
        if (!pauseState.net) updateChart(charts.net);
    } else if (activeTab === "storage") {
        if (!pauseState.disk) updateChart(charts.disk);
    }
}

// --- Theme Management ---
function updateThemeVisuals() {
    const isLight = localStorage.getItem("sysmon-theme") === "light";
    document.documentElement.classList.toggle("light", isLight);
    if ($("themeIcon")) {
        $("themeIcon").textContent = isLight ? "☾" : "☼";
    }
    Object.values(charts).forEach(c => { if (c) c.update("none"); });
    if (window.drawBackgroundSketch) {
        window.drawBackgroundSketch();
    }
}

if ($("themeToggle")) {
    $("themeToggle").onclick = () => {
        const currentIsLight = document.documentElement.classList.contains("light");
        localStorage.setItem("sysmon-theme", currentIsLight ? "dark" : "light");
        updateThemeVisuals();
    };
}
updateThemeVisuals();

// --- Telemetry Channel Hold & Per-Page Freeze System ---
function getChannelForTab(tab) {
    switch (tab) {
        case "processor": return "cpu";
        case "memory": return "mem";
        case "processes": return "processes";
        case "network": return "net";
        case "storage": return "disk";
        case "sensors": return "sensors";
        case "overview": return "overview";
        case "system": return "system";
        case "gpu": return "gpu";
        case "battery": return "battery";
        case "peripherals": return "peripherals";
        case "diagnostics": return "net";
        default: return "overview";
    }
}

const pauseState = {
    global: false,
    cpu: false,
    mem: false,
    processes: false,
    net: false,
    disk: false,
    sensors: false,
    overview: false,
    system: false,
    gpu: false,
    battery: false,
    peripherals: false
};
let lastPauseTime = null;

function syncHoldsToBackend() {
    if (ws && ws.readyState === WebSocket.OPEN) {
        try {
            ws.send(JSON.stringify({
                type: "hold_update",
                holds: pauseState
            }));
        } catch (e) {
            console.error("Failed to sync holds to backend:", e);
        }
    }
}

function updatePauseUI() {
    const primaryChannels = ["cpu", "mem", "processes", "net", "disk", "sensors"];
    const allChannels = ["cpu", "mem", "processes", "net", "disk", "sensors", "overview", "system", "gpu", "battery", "peripherals"];
    const allHeld = allChannels.every(ch => pauseState[ch]);
    const anyHeld = allChannels.some(ch => pauseState[ch]);
    const heldCount = allChannels.filter(ch => pauseState[ch]).length;
    
    // Page-specific Live/Hold Button in Header (operates strictly on current activeTab)
    const currentChannel = getChannelForTab(activeTab);
    const isCurrentPageHeld = !!pauseState[currentChannel];
    const tabLabel = activeTab.charAt(0).toUpperCase() + activeTab.slice(1);

    const masterBtn = $("masterPauseBtn");
    const masterText = $("masterPauseText");
    if (masterBtn && masterText) {
        masterBtn.classList.toggle("is-paused", isCurrentPageHeld);
        masterText.textContent = isCurrentPageHeld ? "HOLD" : "LIVE";
        masterBtn.title = isCurrentPageHeld 
            ? `${tabLabel} telemetry frozen. Click to resume this page (Shift+Space)` 
            : `${tabLabel} telemetry streaming live. Click to freeze this page (Shift+Space)`;
    }

    // Drawer Master Snapshot Button (All Channels)
    const globalBtn = $("btnHoldGlobal");
    if (globalBtn) {
        globalBtn.classList.toggle("is-held", allHeld);
        globalBtn.textContent = allHeld ? "HELD-ALL" : (anyHeld ? `HELD-${heldCount}` : "LIVE");
    }

    // Drawer Individual channel buttons and rows
    primaryChannels.forEach(ch => {
        const isPaused = !!pauseState[ch];
        const btn = $(`btnHold${ch.charAt(0).toUpperCase() + ch.slice(1)}`);
        const row = document.querySelector(`[data-row="${ch}"]`);
        if (btn) {
            btn.classList.toggle("is-held", isPaused);
            btn.textContent = isPaused ? "HELD" : "LIVE";
        }
        if (row) {
            row.classList.toggle("is-paused", isPaused);
        }
    });

    if ($("daemonStatusText")) {
        if (allHeld) {
            $("daemonStatusText").textContent = "Connected (All Held)";
        } else if (anyHeld) {
            $("daemonStatusText").textContent = `Connected (${heldCount} Held)`;
        } else {
            $("daemonStatusText").textContent = "Connected";
        }
    }
    if ($("lastUpdate") && allHeld) {
        $("lastUpdate").textContent = `Frozen at ${lastPauseTime || "Paused"}`;
    }
}

function toggleCurrentPagePause() {
    const ch = getChannelForTab(activeTab);
    toggleChannel(ch);
}

function toggleMasterPause() {
    const allChannels = ["cpu", "mem", "processes", "net", "disk", "sensors", "overview", "system", "gpu", "battery", "peripherals"];
    const allHeld = allChannels.every(c => pauseState[c]);
    const targetState = !allHeld;

    pauseState.global = targetState;
    allChannels.forEach(c => {
        pauseState[c] = targetState;
    });

    if (targetState) {
        lastPauseTime = new Date().toLocaleTimeString();
    } else {
        refreshActiveTabCharts();
        if (activeTab === "processes" && latest) {
            renderProcessTable(latest.processes || []);
        }
    }
    updatePauseUI();
    syncHoldsToBackend();
}

function toggleChannel(ch) {
    if (!pauseState.hasOwnProperty(ch)) return;

    // Toggle target channel
    pauseState[ch] = !pauseState[ch];

    // Recalculate global state: true only if every channel is held
    const allChannels = ["cpu", "mem", "processes", "net", "disk", "sensors", "overview", "system", "gpu", "battery", "peripherals"];
    const allHeld = allChannels.every(c => pauseState[c]);
    pauseState.global = allHeld;

    if (!pauseState[ch]) {
        // Channel was released / resumed: immediately refresh views
        if (ch === "processes" && activeTab === "processes" && latest) {
            renderProcessTable(latest.processes || []);
        }
        refreshActiveTabCharts();
    } else {
        lastPauseTime = new Date().toLocaleTimeString();
    }

    updatePauseUI();
    syncHoldsToBackend();
}

function resumeAllChannels() {
    pauseState.global = false;
    const allChannels = ["cpu", "mem", "processes", "net", "disk", "sensors", "overview", "system", "gpu", "battery", "peripherals"];
    allChannels.forEach(k => { pauseState[k] = false; });
    refreshActiveTabCharts();
    if (activeTab === "processes" && latest) {
        renderProcessTable(latest.processes || []);
    }
    updatePauseUI();
    syncHoldsToBackend();
}

function pauseAllChannels() {
    lastPauseTime = new Date().toLocaleTimeString();
    pauseState.global = true;
    const allChannels = ["cpu", "mem", "processes", "net", "disk", "sensors", "overview", "system", "gpu", "battery", "peripherals"];
    allChannels.forEach(k => { pauseState[k] = true; });
    updatePauseUI();
    syncHoldsToBackend();
}

function initPauseControls() {
    const masterBtn = $("masterPauseBtn");
    if (masterBtn) {
        masterBtn.onclick = () => toggleCurrentPagePause();
    }

    const drawerToggle = $("channelPauseToggleBtn");
    const drawer = $("pauseDrawer");
    const closeBtn = $("closePauseDrawer");

    if (drawerToggle && drawer) {
        drawerToggle.onclick = (e) => {
            e.stopPropagation();
            const isOpen = drawer.style.display !== "none";
            drawer.style.display = isOpen ? "none" : "flex";
            drawerToggle.style.borderColor = isOpen ? "var(--border)" : "var(--accent)";
        };
    }
    if (closeBtn && drawer) {
        closeBtn.onclick = () => {
            drawer.style.display = "none";
            if (drawerToggle) drawerToggle.style.borderColor = "var(--border)";
        };
    }

    document.addEventListener("click", (e) => {
        if (drawer && drawer.style.display !== "none") {
            if (!drawer.contains(e.target) && e.target !== drawerToggle && !drawerToggle.contains(e.target)) {
                drawer.style.display = "none";
                if (drawerToggle) drawerToggle.style.borderColor = "var(--border)";
            }
        }
    });

    const channelButtons = document.querySelectorAll(".channel-toggle-btn");
    channelButtons.forEach(btn => {
        btn.onclick = (e) => {
            e.stopPropagation();
            const ch = btn.dataset.channel;
            if (ch === "global") {
                toggleMasterPause();
            } else {
                toggleChannel(ch);
            }
        };
    });

    if ($("resumeAllChannelsBtn")) {
        $("resumeAllChannelsBtn").onclick = () => resumeAllChannels();
    }
    if ($("pauseAllChannelsBtn")) {
        $("pauseAllChannelsBtn").onclick = () => pauseAllChannels();
    }

    window.addEventListener("keydown", (e) => {
        if (e.shiftKey && e.code === "Space" && e.target.tagName !== "INPUT" && e.target.tagName !== "TEXTAREA") {
            e.preventDefault();
            toggleCurrentPagePause();
        }
        if (e.key === "Escape" && drawer && drawer.style.display !== "none") {
            drawer.style.display = "none";
            if (drawerToggle) drawerToggle.style.borderColor = "var(--border)";
        }
    });

    updatePauseUI();
}
initPauseControls();

// --- Japanese Torii Gate & Mt. Fuji Ink Sketch (0.00% Idle CPU Background Canvas) ---
function initBackgroundSketch() {
    const canvas = $("bg-sketch-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");

    function render() {
        if (!canvas) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = window.innerWidth;
        const h = window.innerHeight;

        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.position = "fixed";
        canvas.style.top = "0";
        canvas.style.left = "0";
        canvas.style.width = "100vw";
        canvas.style.height = "100vh";
        canvas.style.pointerEvents = "none";
        canvas.style.zIndex = "0";

        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, w, h);

        const isLight = document.documentElement.classList.contains("light");

        // Scale sketch so it remains delicate and proportional across displays
        const scale = Math.min(w / 1200, h / 800, 1.0);
        const s = Math.max(0.65, Math.min(scale, 1.15));

        // Center composition in the background middle behind everything
        const cx = Math.round(w * 0.5);
        const baseY = Math.round(h * 0.50 + 85 * s);

        // 1. Celestial Sun/Moon Disc (Enso glow behind Mt. Fuji)
        const peakY = baseY - 180 * s;
        const sunRadius = 72 * s;
        const sunY = peakY + 22 * s;

        const sunGrad = ctx.createRadialGradient(cx, sunY, 0, cx, sunY, sunRadius);
        if (isLight) {
            sunGrad.addColorStop(0, "rgba(223, 90, 53, 0.20)");
            sunGrad.addColorStop(0.55, "rgba(223, 90, 53, 0.08)");
            sunGrad.addColorStop(1, "rgba(223, 90, 53, 0)");
        } else {
            sunGrad.addColorStop(0, "rgba(223, 90, 53, 0.18)");
            sunGrad.addColorStop(0.60, "rgba(223, 90, 53, 0.06)");
            sunGrad.addColorStop(1, "rgba(223, 90, 53, 0)");
        }
        ctx.fillStyle = sunGrad;
        ctx.beginPath();
        ctx.arc(cx, sunY, sunRadius, 0, Math.PI * 2);
        ctx.fill();

        // 2. Distant Soaring Cranes (丹頂鶴)
        function drawCrane(x, y, size, angle) {
            ctx.save();
            ctx.translate(x, y);
            ctx.rotate(angle);
            ctx.fillStyle = isLight ? "rgba(44, 37, 31, 0.38)" : "rgba(255, 255, 255, 0.38)";
            ctx.beginPath();
            // Left wing
            ctx.moveTo(0, 0);
            ctx.quadraticCurveTo(-size * 0.5, -size * 0.55, -size, -size * 0.3);
            ctx.quadraticCurveTo(-size * 0.4, -size * 0.08, 0, 0);
            // Right wing
            ctx.quadraticCurveTo(size * 0.4, -size * 0.08, size, -size * 0.3);
            ctx.quadraticCurveTo(size * 0.5, -size * 0.55, 0, 0);
            // Body / Head
            ctx.lineTo(0, size * 0.35);
            ctx.lineTo(-size * 0.08, 0);
            ctx.fill();
            ctx.restore();
        }

        drawCrane(cx + 95 * s, peakY - 32 * s, 11 * s, -0.15);
        drawCrane(cx + 122 * s, peakY - 48 * s, 8.5 * s, -0.22);
        drawCrane(cx + 74 * s, peakY - 18 * s, 7 * s, -0.08);

        // 3. Mt. Fuji (富士山) Silhouette
        const craterW = 44 * s;
        ctx.beginPath();
        ctx.moveTo(cx - 240 * s, baseY);
        // Left volcanic slope
        ctx.bezierCurveTo(cx - 130 * s, baseY - 25 * s, cx - 65 * s, peakY + 45 * s, cx - craterW * 0.5, peakY);
        // Crater dip
        ctx.lineTo(cx - craterW * 0.15, peakY + 1.8 * s);
        ctx.lineTo(cx + craterW * 0.15, peakY + 1.8 * s);
        ctx.lineTo(cx + craterW * 0.5, peakY);
        // Right volcanic slope
        ctx.bezierCurveTo(cx + 65 * s, peakY + 45 * s, cx + 130 * s, baseY - 25 * s, cx + 240 * s, baseY);
        ctx.closePath();

        const fujiGrad = ctx.createLinearGradient(cx, peakY, cx, baseY);
        if (isLight) {
            fujiGrad.addColorStop(0, "rgba(55, 45, 38, 0.09)");
            fujiGrad.addColorStop(0.65, "rgba(55, 45, 38, 0.04)");
            fujiGrad.addColorStop(1, "rgba(55, 45, 38, 0.01)");
        } else {
            fujiGrad.addColorStop(0, "rgba(255, 255, 255, 0.06)");
            fujiGrad.addColorStop(0.65, "rgba(255, 255, 255, 0.025)");
            fujiGrad.addColorStop(1, "rgba(255, 255, 255, 0.005)");
        }
        ctx.fillStyle = fujiGrad;
        ctx.fill();

        ctx.strokeStyle = isLight ? "rgba(55, 45, 38, 0.14)" : "rgba(255, 255, 255, 0.07)";
        ctx.lineWidth = 0.85;
        ctx.stroke();

        // 4. Mt. Fuji Snow Cap (雪冠)
        ctx.beginPath();
        ctx.moveTo(cx - 56 * s, peakY + 48 * s);
        // Serrated snow tongues
        const snowOffsets = [
            [-45, 42], [-37, 54], [-27, 40], [-17, 57], [-8, 43],
            [0, 61], [8, 42], [17, 58], [27, 41], [37, 53], [45, 40]
        ];
        snowOffsets.forEach(([px, py]) => {
            ctx.lineTo(cx + px * s, peakY + py * s);
        });
        ctx.lineTo(cx + 56 * s, peakY + 48 * s);
        // Right slope up to crater
        ctx.bezierCurveTo(cx + 38 * s, peakY + 28 * s, cx + 28 * s, peakY + 12 * s, cx + craterW * 0.5, peakY);
        ctx.lineTo(cx + craterW * 0.15, peakY + 1.8 * s);
        ctx.lineTo(cx - craterW * 0.15, peakY + 1.8 * s);
        ctx.lineTo(cx - craterW * 0.5, peakY);
        // Left slope down to snow start
        ctx.bezierCurveTo(cx - 28 * s, peakY + 12 * s, cx - 38 * s, peakY + 28 * s, cx - 56 * s, peakY + 48 * s);
        ctx.closePath();

        if (isLight) {
            ctx.fillStyle = "rgba(255, 255, 255, 0.88)";
            ctx.fill();
            ctx.strokeStyle = "rgba(55, 45, 38, 0.15)";
            ctx.lineWidth = 0.8;
            ctx.stroke();
        } else {
            ctx.fillStyle = "rgba(255, 255, 255, 0.15)";
            ctx.shadowColor = "rgba(255, 255, 255, 0.22)";
            ctx.shadowBlur = 10 * s;
            ctx.fill();
            ctx.shadowBlur = 0;
            ctx.strokeStyle = "rgba(255, 255, 255, 0.10)";
            ctx.lineWidth = 0.8;
            ctx.stroke();
        }

        // 5. Kasumi Mist Bands (霞)
        function drawMistBand(y, xStart, xEnd, height) {
            const grad = ctx.createLinearGradient(xStart, y, xEnd, y);
            const mistColor = isLight ? "250, 247, 242" : "255, 255, 255";
            const maxAlpha = isLight ? 0.38 : 0.07;
            grad.addColorStop(0, `rgba(${mistColor}, 0)`);
            grad.addColorStop(0.25, `rgba(${mistColor}, ${maxAlpha})`);
            grad.addColorStop(0.75, `rgba(${mistColor}, ${maxAlpha})`);
            grad.addColorStop(1, `rgba(${mistColor}, 0)`);

            ctx.fillStyle = grad;
            ctx.beginPath();
            const bw = xEnd - xStart;
            const rad = height * 0.5;
            if (ctx.roundRect) {
                ctx.roundRect(xStart, y - rad, bw, height, rad);
            } else {
                ctx.rect(xStart, y - rad, bw, height);
            }
            ctx.fill();
        }

        drawMistBand(baseY - 45 * s, cx - 180 * s, cx + 130 * s, 14 * s);
        drawMistBand(baseY - 85 * s, cx - 60 * s, cx + 200 * s, 12 * s);
        drawMistBand(baseY - 125 * s, cx - 140 * s, cx - 10 * s, 9 * s);

        // 6. Traditional Torii Gate (鳥居)
        const gateY = baseY + 12 * s;
        const gateColor = isLight ? "rgba(202, 62, 38, 0.82)" : "rgba(223, 90, 53, 0.72)";
        const capColor = isLight ? "rgba(42, 36, 32, 0.92)" : "rgba(25, 23, 30, 0.95)";
        const stoneColor = isLight ? "rgba(95, 85, 80, 0.38)" : "rgba(200, 210, 225, 0.28)";

        // Stone plinths (Daiishi 台石)
        ctx.fillStyle = stoneColor;
        const plinthW = 12 * s;
        const plinthH = 5 * s;
        ctx.fillRect(cx - 26 * s - plinthW * 0.5, gateY - plinthH, plinthW, plinthH);
        ctx.fillRect(cx + 26 * s - plinthW * 0.5, gateY - plinthH, plinthW, plinthH);

        // Pillars (Hashira 柱) - Slight inward incline
        ctx.fillStyle = gateColor;
        ctx.beginPath();
        // Left pillar
        ctx.moveTo(cx - 23.5 * s, gateY - 62 * s);
        ctx.lineTo(cx - 17.5 * s, gateY - 62 * s);
        ctx.lineTo(cx - 22.5 * s, gateY - plinthH);
        ctx.lineTo(cx - 29.5 * s, gateY - plinthH);
        ctx.closePath();
        // Right pillar
        ctx.moveTo(cx + 17.5 * s, gateY - 62 * s);
        ctx.lineTo(cx + 23.5 * s, gateY - 62 * s);
        ctx.lineTo(cx + 29.5 * s, gateY - plinthH);
        ctx.lineTo(cx + 22.5 * s, gateY - plinthH);
        ctx.closePath();
        ctx.fill();

        // Horizontal Tie-Beam (Nuki 貫)
        const nukiY = gateY - 48 * s;
        const nukiW = 76 * s;
        const nukiH = 5.2 * s;
        ctx.fillRect(cx - nukiW * 0.5, nukiY, nukiW, nukiH);

        // Small wedge pegs (Kusabi 楔) on outer edges of pillars
        ctx.fillStyle = capColor;
        ctx.fillRect(cx - 28.5 * s, nukiY - 1 * s, 2 * s, nukiH + 2 * s);
        ctx.fillRect(cx + 26.5 * s, nukiY - 1 * s, 2 * s, nukiH + 2 * s);

        // Central Vertical Strut / Tablet (Gakuzuka 額束)
        ctx.fillStyle = gateColor;
        const gakuzukaW = 5.5 * s;
        ctx.fillRect(cx - gakuzukaW * 0.5, gateY - 62 * s, gakuzukaW, 14 * s);

        // Sub-Lintel (Shimaki 島木)
        const shimakiW = 98 * s;
        const shimakiH = 5 * s;
        ctx.fillRect(cx - shimakiW * 0.5, gateY - 67 * s, shimakiW, shimakiH);

        // Top Lintel (Kasagi 笠木) with graceful curved upward wing tips (Sori 反り)
        const kasagiSpan = 56 * s;
        ctx.beginPath();
        ctx.moveTo(cx - kasagiSpan, gateY - 73 * s);
        ctx.quadraticCurveTo(cx, gateY - 68 * s, cx + kasagiSpan, gateY - 73 * s);
        ctx.lineTo(cx + kasagiSpan - 2 * s, gateY - 67 * s);
        ctx.quadraticCurveTo(cx, gateY - 62.5 * s, cx - kasagiSpan + 2 * s, gateY - 67 * s);
        ctx.closePath();
        ctx.fill();

        // Roof Cap on Kasagi (protective copper/black capping)
        ctx.fillStyle = capColor;
        ctx.beginPath();
        ctx.moveTo(cx - kasagiSpan - 1 * s, gateY - 74 * s);
        ctx.quadraticCurveTo(cx, gateY - 69 * s, cx + kasagiSpan + 1 * s, gateY - 74 * s);
        ctx.lineTo(cx + kasagiSpan, gateY - 72 * s);
        ctx.quadraticCurveTo(cx, gateY - 67 * s, cx - kasagiSpan, gateY - 72 * s);
        ctx.closePath();
        ctx.fill();

        // 7. Authentic Red Hanko Seal (落款印 - "風" for Wind / WindyDash)
        const sealX = cx + 175 * s;
        const sealY = baseY - 24 * s;
        const sealSize = 16 * s;
        const sealRad = 2.2 * s;

        ctx.fillStyle = "rgba(215, 52, 38, 0.75)";
        ctx.beginPath();
        if (ctx.roundRect) {
            ctx.roundRect(sealX, sealY, sealSize, sealSize, sealRad);
        } else {
            ctx.rect(sealX, sealY, sealSize, sealSize);
        }
        ctx.fill();

        // Stylized "風" seal inscription
        ctx.strokeStyle = isLight ? "#ffffff" : "rgba(255, 255, 255, 0.95)";
        ctx.lineWidth = Math.max(1, 1.1 * s);
        ctx.beginPath();
        // Outer enclosure stroke
        ctx.moveTo(sealX + sealSize * 0.22, sealY + sealSize * 0.25);
        ctx.lineTo(sealX + sealSize * 0.78, sealY + sealSize * 0.25);
        ctx.lineTo(sealX + sealSize * 0.78, sealY + sealSize * 0.78);
        ctx.lineTo(sealX + sealSize * 0.70, sealY + sealSize * 0.72);
        // Left down stroke
        ctx.moveTo(sealX + sealSize * 0.22, sealY + sealSize * 0.25);
        ctx.lineTo(sealX + sealSize * 0.22, sealY + sealSize * 0.78);
        // Inner character marks
        ctx.moveTo(sealX + sealSize * 0.42, sealY + sealSize * 0.40);
        ctx.lineTo(sealX + sealSize * 0.58, sealY + sealSize * 0.40);
        ctx.moveTo(sealX + sealSize * 0.50, sealY + sealSize * 0.40);
        ctx.lineTo(sealX + sealSize * 0.50, sealY + sealSize * 0.65);
        ctx.stroke();

        ctx.restore();
    }

    window.drawBackgroundSketch = render;
    render();

    let resizeTimer = null;
    window.addEventListener("resize", () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(render, 120);
    }, { passive: true });
}
initBackgroundSketch();

// --- Maple Leaves Particle Simulation (Canvas) ---
function initMapleLeavesCanvas() {
    const canvas = $("maple-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");

    let width = canvas.width = window.innerWidth;
    let height = canvas.height = window.innerHeight;

    window.addEventListener("resize", () => {
        width = canvas.width = window.innerWidth;
        height = canvas.height = window.innerHeight;
    }, { passive: true });

    let leavesEnabled = localStorage.getItem("windydash-leaves") !== "off";
    const toggleBtn = $("toggleLeavesBtn");
    if (toggleBtn) {
        toggleBtn.style.opacity = leavesEnabled ? "1" : "0.45";
        toggleBtn.title = leavesEnabled ? "Falling leaves active (Click to pause)" : "Falling leaves paused (Click to start)";
        toggleBtn.onclick = () => {
            leavesEnabled = !leavesEnabled;
            localStorage.setItem("windydash-leaves", leavesEnabled ? "on" : "off");
            toggleBtn.style.opacity = leavesEnabled ? "1" : "0.45";
            toggleBtn.title = leavesEnabled ? "Falling leaves active (Click to pause)" : "Falling leaves paused (Click to start)";
            if (!leavesEnabled) ctx.clearRect(0, 0, width, height);
        };
    }

    // Palette calibrated for dark mode (Ronin Slate & Charcoal)
    const DARK_LEAF_COLORS = [
        "rgba(223, 90, 53, 0.85)",   // Maple Red
        "rgba(242, 114, 79, 0.80)",  // Bright Vermilion
        "rgba(245, 183, 68, 0.82)",  // Autumn Amber Gold
        "rgba(211, 62, 56, 0.85)",   // Deep Crimson
        "rgba(184, 45, 39, 0.85)",   // Rust Red
        "rgba(92, 212, 168, 0.65)"   // Anemo Mint Breeze
    ];

    // Palette calibrated for light mode (Rice Paper & Warm Linen)
    const LIGHT_LEAF_COLORS = [
        "rgba(194, 65, 12, 0.85)",   // Terracotta Maple
        "rgba(217, 119, 6, 0.85)",   // Amber Gold
        "rgba(185, 28, 28, 0.85)",   // Crimson Sumi
        "rgba(153, 27, 27, 0.85)",   // Deep Rust
        "rgba(223, 90, 53, 0.85)",   // Rich Maple Orange
        "rgba(21, 128, 61, 0.70)"    // Jade Wind
    ];

    class Leaf {
        constructor() {
            this.colorIdx = Math.floor(Math.random() * 6);
            this.reset(true);
        }

        reset(initial = false) {
            this.x = Math.random() * width;
            this.y = initial ? Math.random() * height : -30;
            this.size = 10 + Math.random() * 13;
            this.speedY = 0.75 + Math.random() * 1.35;
            this.speedX = -0.6 + Math.random() * 1.3;
            this.angle = Math.random() * Math.PI * 2;
            this.rotationSpeed = (Math.random() - 0.5) * 0.035;
            this.oscillationSpeed = 0.018 + Math.random() * 0.03;
            this.colorIdx = Math.floor(Math.random() * 6);
        }

        update() {
            this.y += this.speedY;
            this.x += this.speedX + Math.sin(this.y * this.oscillationSpeed) * 0.85;
            this.angle += this.rotationSpeed;

            if (this.y > height + 40 || this.x < -40 || this.x > width + 40) {
                this.reset();
            }
        }

        draw() {
            const isLight = document.documentElement.classList.contains("light");
            const palette = isLight ? LIGHT_LEAF_COLORS : DARK_LEAF_COLORS;
            const color = palette[this.colorIdx % palette.length];

            ctx.save();
            ctx.translate(this.x, this.y);
            ctx.rotate(this.angle);

            ctx.fillStyle = color;
            ctx.beginPath();
            // Stylized 3-point maple silhouette with organic curvature
            const s = this.size;
            ctx.moveTo(0, -s);
            ctx.bezierCurveTo(s * 0.8, -s * 0.5, s * 0.9, s * 0.3, 0, s);
            ctx.bezierCurveTo(-s * 0.9, s * 0.3, -s * 0.8, -s * 0.5, 0, -s);
            ctx.fill();

            // Delicate leaf spine vein
            ctx.strokeStyle = isLight ? "rgba(255, 255, 255, 0.45)" : "rgba(255, 245, 230, 0.3)";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(0, -s * 0.7);
            ctx.lineTo(0, s * 0.7);
            ctx.stroke();

            ctx.restore();
        }
    }

    const leaves = Array.from({ length: 34 }, () => new Leaf());

    function renderLeaves() {
        if (leavesEnabled) {
            ctx.clearRect(0, 0, width, height);
            for (let i = 0; i < leaves.length; i++) {
                leaves[i].update();
                leaves[i].draw();
            }
        }
        requestAnimationFrame(renderLeaves);
    }
    renderLeaves();
}
initMapleLeavesCanvas();

// --- Tab Switching with Performance Hooks ---
document.querySelectorAll(".tab").forEach(b => {
    b.onclick = () => {
        document.querySelectorAll(".tab, .tab-panel").forEach(x => x.classList.remove("active"));
        b.classList.add("active");
        activeTab = b.dataset.tab || "overview";
        const target = $(activeTab);
        if (target) target.classList.add("active");
        refreshActiveTabCharts();
        
        if (activeTab === "processes" && latest) {
            renderProcessTable(latest.processes || []);
        }
        if (activeTab === "diagnostics") {
            animateDiagnosticsEntrance();
        }
        updatePauseUI();
    };
});

document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
        refreshActiveTabCharts();
    }
});

function stats(id, items) {
    const el = $(id);
    if (el) el.innerHTML = items.map(([k, v]) => `<div class="stat"><label>${esc(k)}</label><b>${esc(v)}</b></div>`).join("");
}

function rows(id, obj, suffix = "") {
    const el = $(id);
    if (!el) return;
    const a = Object.entries(obj || {});
    el.innerHTML = a.length
        ? a.map(([k, v]) => `<div class="sensor-row"><div>${esc(k)}<small>${esc(v.description || "")}</small></div><span class="value">${esc(v.value ?? v)}${suffix}</span></div>`).join("")
        : `<div class="empty">No sensors reported.</div>`;
}

// --- Real-time Process Filtering & Sorting ---
let procSortKey = "cpu_percent";
let procSortAsc = false;

function formatMemBytes(bytes) {
    if (!bytes || bytes <= 0) return "0 KB";
    const gb = bytes / (1024 ** 3);
    if (gb >= 1) return `${gb.toFixed(2)} GB`;
    const mb = bytes / (1024 ** 2);
    if (mb >= 1) return `${mb.toFixed(1)} MB`;
    return `${(bytes / 1024).toFixed(0)} KB`;
}

function renderProcessTable(p) {
    const table = $("processTable");
    if (!table) return;

    let filtered = p;
    if (procFilterTerm) {
        filtered = p.filter(x => {
            const name = String(x.name || "").toLowerCase();
            const user = String(x.username || "").toLowerCase();
            const pid = String(x.pid || "");
            const status = String(x.status || "").toLowerCase();
            return name.includes(procFilterTerm) || user.includes(procFilterTerm) || pid.includes(procFilterTerm) || status.includes(procFilterTerm);
        });
    }

    const sorted = [...filtered].sort((a, b) => {
        const va = a[procSortKey];
        const vb = b[procSortKey];
        let cmp = 0;
        if (typeof va === "number" || typeof vb === "number") {
            cmp = (Number(va) || 0) - (Number(vb) || 0);
        } else {
            cmp = String(va || "").localeCompare(String(vb || ""));
        }
        return procSortAsc ? cmp : -cmp;
    });

    if ($("processCount")) {
        $("processCount").textContent = procFilterTerm
            ? `${sorted.length} of ${p.length}`
            : (pauseState.proc_all ? `All (${p.length})` : `Top ${p.length}`);
    }

    if (!sorted.length) {
        table.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:24px; color:var(--muted);">No processes matching "${esc(procFilterTerm)}"</td></tr>`;
        return;
    }

    table.innerHTML = sorted.map(x => `
        <tr>
            <td><strong>${x.pid}</strong></td>
            <td>${esc(x.username || "—")}</td>
            <td><b>${esc(x.name || "—")}</b></td>
            <td><span class="badge" style="color:var(--accent);">${Number(x.cpu_percent || 0).toFixed(1)}%</span></td>
            <td>${formatMemBytes(x.memory_bytes)}</td>
            <td>${x.num_threads || 0}</td>
            <td><span class="badge">${esc(x.status)}</span></td>
        </tr>`).join("");
}

if ($("procLimitSelect")) {
    $("procLimitSelect").onchange = (e) => {
        pauseState.proc_all = (e.target.value === "all");
        if (ws && ws.readyState === WebSocket.OPEN) {
            try {
                ws.send(JSON.stringify({ type: "set_holds", holds: pauseState }));
            } catch (err) {
                console.error("Failed to sync proc limit:", err);
            }
        }
    };
}

document.querySelectorAll("#processes th[data-sort]").forEach(th => {
    th.onclick = () => {
        const key = th.dataset.sort;
        if (procSortKey === key) {
            procSortAsc = !procSortAsc;
        } else {
            procSortKey = key;
            procSortAsc = (key === "username" || key === "name" || key === "status");
        }
        document.querySelectorAll("#processes th[data-sort]").forEach(h => {
            const base = h.textContent.replace(/ [▲▼]$/, "");
            h.textContent = h.dataset.sort === procSortKey ? `${base} ${procSortAsc ? "▲" : "▼"}` : base;
        });
        if (latest) renderProcessTable(latest.processes || []);
    };
});

if ($("procSearch")) {
    $("procSearch").oninput = (e) => {
        procFilterTerm = e.target.value.trim().toLowerCase();
        if ($("clearProcSearch")) {
            $("clearProcSearch").style.display = procFilterTerm ? "inline-block" : "none";
        }
        if (latest) renderProcessTable(latest.processes || []);
    };
}
if ($("clearProcSearch")) {
    $("clearProcSearch").onclick = () => {
        $("procSearch").value = "";
        procFilterTerm = "";
        $("clearProcSearch").style.display = "none";
        if (latest) renderProcessTable(latest.processes || []);
    };
}

const OS_ICONS = {
    ubuntu: "M17.61.455a3.41 3.41 0 0 0-3.41 3.41 3.41 3.41 0 0 0 3.41 3.41 3.41 3.41 0 0 0 3.41-3.41 3.41 3.41 0 0 0-3.41-3.41zM12.92.8C8.923.777 5.137 2.941 3.148 6.451a4.5 4.5 0 0 1 .26-.007 4.92 4.92 0 0 1 2.585.737A8.316 8.316 0 0 1 12.688 3.6 4.944 4.944 0 0 1 13.723.834 11.008 11.008 0 0 0 12.92.8zm9.226 4.994a4.915 4.915 0 0 1-1.918 2.246 8.36 8.36 0 0 1-.273 8.303 4.89 4.89 0 0 1 1.632 2.54 11.156 11.156 0 0 0 .559-13.089zM3.41 7.932A3.41 3.41 0 0 0 0 11.342a3.41 3.41 0 0 0 3.41 3.409 3.41 3.41 0 0 0 3.41-3.41 3.41 3.41 0 0 0-3.41-3.41zm2.027 7.866a4.908 4.908 0 0 1-2.915.358 11.1 11.1 0 0 0 7.991 6.698 11.234 11.234 0 0 0 2.422.249 4.879 4.879 0 0 1-.999-2.85 8.484 8.484 0 0 1-.836-.136 8.304 8.304 0 0 1-5.663-4.32zm11.405.928a3.41 3.41 0 0 0-3.41 3.41 3.41 3.41 0 0 0 3.41 3.41 3.41 3.41 0 0 0 3.41-3.41 3.41 3.41 0 0 0-3.41-3.41z",
    debian: "M13.88 12.685c-.4 0 .08.2.601.28.14-.1.27-.22.39-.33a3.001 3.001 0 01-.99.05m2.14-.53c.23-.33.4-.69.47-1.06-.06.27-.2.5-.33.73-.75.47-.07-.27 0-.56-.8 1.01-.11.6-.14.89m.781-2.05c.05-.721-.14-.501-.2-.221.07.04.13.5.2.22M12.38.31c.2.04.45.07.42.12.23-.05.28-.1-.43-.12m.43.12l-.15.03.14-.01V.43m6.633 9.944c.02.64-.2.95-.38 1.5l-.35.181c-.28.54.03.35-.17.78-.44.39-1.34 1.22-1.62 1.301-.201 0 .14-.25.19-.34-.591.4-.481.6-1.371.85l-.03-.06c-2.221 1.04-5.303-1.02-5.253-3.842-.03.17-.07.13-.12.2a3.551 3.552 0 012.001-3.501 3.361 3.362 0 013.732.48 3.341 3.342 0 00-2.721-1.3c-1.18.01-2.281.76-2.651 1.57-.6.38-.67 1.47-.93 1.661-.361 2.601.66 3.722 2.38 5.042.27.19.08.21.12.35a4.702 4.702 0 01-1.53-1.16c.23.33.47.66.8.91-.55-.18-1.27-1.3-1.48-1.35.93 1.66 3.78 2.921 5.261 2.3a6.203 6.203 0 01-2.33-.28c-.33-.16-.77-.51-.7-.57a5.802 5.803 0 005.902-.84c.44-.35.93-.94 1.07-.95-.2.32.04.16-.12.44.44-.72-.2-.3.46-1.24l.24.33c-.09-.6.74-1.321.66-2.262.19-.3.2.3 0 .97.29-.74.08-.85.15-1.46.08.2.18.42.23.63-.18-.7.2-1.2.28-1.6-.09-.05-.28.3-.32-.53 0-.37.1-.2.14-.28-.08-.05-.26-.32-.38-.861.08-.13.22.33.34.34-.08-.42-.2-.75-.2-1.08-.34-.68-.12.1-.4-.3-.34-1.091.3-.25.34-.74.54.77.84 1.96.981 2.46-.1-.6-.28-1.2-.49-1.76.16.07-.26-1.241.21-.37A7.823 7.824 0 0017.702 1.6c.18.17.42.39.33.42-.75-.45-.62-.48-.73-.67-.61-.25-.65.02-1.06 0C15.082.73 14.862.8 13.8.4l.05.23c-.77-.25-.9.1-1.73 0-.05-.04.27-.14.53-.18-.741.1-.701-.14-1.431.03.17-.13.36-.21.55-.32-.6.04-1.44.35-1.18.07C9.6.68 7.847 1.3 6.867 2.22L6.838 2c-.45.54-1.96 1.611-2.08 2.311l-.131.03c-.23.4-.38.85-.57 1.261-.3.52-.45.2-.4.28-.6 1.22-.9 2.251-1.16 3.102.18.27 0 1.65.07 2.76-.3 5.463 3.84 10.776 8.363 12.006.67.23 1.65.23 2.49.25-.99-.28-1.12-.15-2.08-.49-.7-.32-.85-.7-1.34-1.13l.2.35c-.971-.34-.57-.42-1.361-.67l.21-.27c-.31-.03-.83-.53-.97-.81l-.34.01c-.41-.501-.63-.871-.61-1.161l-.111.2c-.13-.21-1.52-1.901-.8-1.511-.13-.12-.31-.2-.5-.55l.14-.17c-.35-.44-.64-1.02-.62-1.2.2.24.32.3.45.33-.88-2.172-.93-.12-1.601-2.202l.15-.02c-.1-.16-.18-.34-.26-.51l.06-.6c-.63-.74-.18-3.102-.09-4.402.07-.54.53-1.1.88-1.981l-.21-.04c.4-.71 2.341-2.872 3.241-2.761.43-.55-.09 0-.18-.14.96-.991 1.26-.7 1.901-.88.7-.401-.6.16-.27-.151 1.2-.3.85-.7 2.421-.85.16.1-.39.14-.52.26 1-.49 3.151-.37 4.562.27 1.63.77 3.461 3.011 3.531 5.132l.08.02c-.04.85.13 1.821-.17 2.711l.2-.42M9.54 13.236l-.05.28c.26.35.47.73.8 1.01-.24-.47-.42-.66-.75-1.3m.62-.02c-.14-.15-.22-.34-.31-.52.08.32.26.6.43.88l-.12-.36m10.945-2.382l-.07.15c-.1.76-.34 1.511-.69 2.212.4-.73.65-1.541.75-2.362M12.45.12c.27-.1.66-.05.95-.12-.37.03-.74.05-1.1.1l.15.02M3.006 5.142c.07.57-.43.8.11.42.3-.66-.11-.18-.1-.42m-.64 2.661c.12-.39.15-.62.2-.84-.35.44-.17.53-.2.83",
    arch: "M11.39.605C10.376 3.092 9.764 4.72 8.635 7.132c.693.734 1.543 1.589 2.923 2.554-1.484-.61-2.496-1.224-3.252-1.86C6.86 10.842 4.596 15.138 0 23.395c3.612-2.085 6.412-3.37 9.021-3.862a6.61 6.61 0 01-.171-1.547l.003-.115c.058-2.315 1.261-4.095 2.687-3.973 1.426.12 2.534 2.096 2.478 4.409a6.52 6.52 0 01-.146 1.243c2.58.505 5.352 1.787 8.914 3.844-.702-1.293-1.33-2.459-1.929-3.57-.943-.73-1.926-1.682-3.933-2.713 1.38.359 2.367.772 3.137 1.234-6.09-11.334-6.582-12.84-8.67-17.74zM22.898 21.36v-.623h-.234v-.084h.562v.084h-.234v.623h.331v-.707h.142l.167.5.034.107a2.26 2.26 0 01.038-.114l.17-.493H24v.707h-.091v-.593l-.206.593h-.084l-.205-.602v.602h-.091",
    fedora: "M12.001 0C5.376 0 .008 5.369.004 11.992H.002v9.287h.002A2.726 2.726 0 0 0 2.73 24h9.275c6.626-.004 11.993-5.372 11.993-11.997C23.998 5.375 18.628 0 12 0zm2.431 4.94c2.015 0 3.917 1.543 3.917 3.671 0 .197.001.395-.03.619a1.002 1.002 0 0 1-1.137.893 1.002 1.002 0 0 1-.842-1.175 2.61 2.61 0 0 0 .013-.337c0-1.207-.987-1.672-1.92-1.672-.934 0-1.775.784-1.777 1.672.016 1.027 0 2.046 0 3.07l1.732-.012c1.352-.028 1.368 2.009.016 1.998l-1.748.013c-.004.826.006.677.002 1.093 0 0 .015 1.01-.016 1.776-.209 2.25-2.124 4.046-4.424 4.046-2.438 0-4.448-1.993-4.448-4.437.073-2.515 2.078-4.492 4.603-4.469l1.409-.01v1.996l-1.409.013h-.007c-1.388.04-2.577.984-2.6 2.47a2.438 2.438 0 0 0 2.452 2.439c1.356 0 2.441-.987 2.441-2.437l-.001-7.557c0-.14.005-.252.02-.407.23-1.848 1.883-3.256 3.754-3.256z",
    redhat: "M16.009 13.386c1.577 0 3.86-.326 3.86-2.202a1.765 1.765 0 0 0-.04-.431l-.94-4.08c-.216-.898-.406-1.305-1.982-2.093-1.223-.625-3.888-1.658-4.676-1.658-.733 0-.947.946-1.822.946-.842 0-1.467-.706-2.255-.706-.757 0-1.25.515-1.63 1.576 0 0-1.06 2.99-1.197 3.424a.81.81 0 0 0-.028.245c0 1.162 4.577 4.974 10.71 4.974m4.101-1.435c.218 1.032.218 1.14.218 1.277 0 1.765-1.984 2.745-4.593 2.745-5.895.004-11.06-3.451-11.06-5.734a2.326 2.326 0 0 1 .19-.925C2.746 9.415 0 9.794 0 12.217c0 3.969 9.405 8.861 16.851 8.861 5.71 0 7.149-2.582 7.149-4.62 0-1.605-1.387-3.425-3.887-4.512",
    centos: "M12.076.066L8.883 3.28H3.348v5.434L0 12.01l3.349 3.298v5.39h5.374l3.285 3.236 3.285-3.236h5.43v-5.374L24 12.026l-3.232-3.252V3.321H15.31zm0 .749l2.49 2.506h-1.69v6.441l-.8.805-.81-.815V3.28H9.627zm-8.2 2.991h4.483L6.485 5.692l4.253 4.279v.654H9.94L5.674 6.423l-1.798 1.77zm5.227 0h1.635v5.415l-3.509-3.53zm4.302.043h1.687l1.83 1.842-3.517 3.539zm2.431 0h4.404v4.394l-1.83-1.842-4.241 4.267h-.764v-.69l4.261-4.287zm2.574 3.3l1.83 1.843v1.676h-5.327zm-12.735.013l3.515 3.462H3.876v-1.69zM3.348 9.454v1.697h6.377l.871.858-.782.77H3.35v1.786L.753 12.01zm17.42.068l2.488 2.503-2.533 2.55v-1.796h-6.41l-.75-.754.825-.83h6.38zm-9.502.978l.81.815.186-.188.614-.618v.686h.768l-.825.83.75.754h-.719v.808l-.842-.83-.741.73v-.707h-.7l.781-.77-.188-.186-.682-.672h.788zm-7.39 2.807h5.402l-3.603 3.55-1.798-1.772zm6.154 0h.708v.7l-4.404 4.338 1.852 1.824h-4.31v-4.342l1.798 1.77zm3.348 0h.715l4.317 4.343.186-.187 1.599-1.61v4.316h-4.366l1.853-1.825-.188-.185-4.116-4.054zm1.46 0h5.357v1.798l-1.785 1.796zm-2.83.191l.842.829v6.37h1.691l-2.532 2.495-2.533-2.495h1.79V14.23zm-1.27 1.251v5.42H8.939l-1.852-1.823zm2.64.097l3.552 3.499-1.853 1.825h-1.7z",
    rocky: "M23.332 15.957c.433-1.239.668-2.57.668-3.957 0-6.627-5.373-12-12-12S0 5.373 0 12c0 3.28 1.315 6.251 3.447 8.417L15.62 8.245l3.005 3.005zm-2.192 3.819l-5.52-5.52L6.975 22.9c1.528.706 3.23 1.1 5.025 1.1 3.661 0 6.94-1.64 9.14-4.224z",
    almalinux: "M23.994 15.133c.079 1.061-.668 1.927-1.69 2.005a1.8 1.8 0 0 1-1.928-1.651c-.078-1.062.63-1.849 1.691-1.967 1.023-.078 1.849.59 1.927 1.613zm-12.623 4.955c-.944 0-1.73.786-1.73 1.809 0 1.14.747 1.848 1.887 1.848.904-.04 1.691-.865 1.691-1.809 0-.983-.904-1.848-1.848-1.848zm1.061-9.675c-.039-.865-.078-1.73.08-2.556.156-.944.314-1.887.904-2.674.707-.983 1.809-.944 2.399.118.314.511.432 1.062.471 1.652 0 .354.158.432.472.393.944-.157 1.888-.157 2.792.197.118.039.236.118.394 0 .314-.276.393-1.652.196-2.006-.354-.63-.904-.55-1.455-.55-.629.039-1.18-.158-1.612-.67-.393-.471-.511-1.06-.59-1.65-.04-.276-.079-.512-.315-.709-.55-.55-1.809-.432-2.477.118-2.556 2.045-2.989 5.467-1.534 8.18.04.118.118.236.275.157zm7.984 3.658c.354-.511.865-.747 1.415-.983a.973.973 0 0 0 .59-.472c.354-.669-.078-1.81-.747-2.36-2.595-2.006-5.938-1.612-8.18.433-.118.078-.157.196-.078.314.786-.236 1.612-.472 2.477-.51.905-.08 1.848-.158 2.753.235 1.14.472 1.337 1.534.472 2.36-.393.393-.905.668-1.455.825-.315.08-.354.236-.236.551.354.865.59 1.77.472 2.753-.04.157-.079.275.078.393.354.236 1.691 0 1.967-.275.511-.472.314-1.023.196-1.534-.157-.63-.078-1.219.276-1.73zm-7.197-2.045c-.118-.079-.197-.118-.315 0 .472.708.905 1.455 1.259 2.241.314.866.668 1.73.55 2.714-.118 1.18-1.1 1.69-2.123 1.101-.511-.275-.905-.669-1.22-1.14-.196-.276-.393-.276-.629-.08-.747.63-1.533 1.102-2.516 1.26-.158 0-.315 0-.394.157-.118.393.472 1.612.826 1.809.59.354 1.062 0 1.534-.276.55-.314 1.101-.432 1.73-.236.59.197.983.63 1.337 1.102.158.196.315.353.63.432.747.197 1.77-.59 2.084-1.376 1.18-3.028-.157-6.135-2.753-7.708zm-2.556 2.438c.472-.669.826-1.416.983-2.202-.157-.04-.197.04-.315.078-.904.944-1.848 1.849-3.067 2.478-.472.236-.983.433-1.534.433-.865 0-1.376-.551-1.298-1.416a2.92 2.92 0 0 1 .787-1.849c.236-.275.236-.432-.04-.668-.786-.55-1.494-1.22-1.848-2.124-.078-.275-.275-.275-.51-.157a4.293 4.293 0 0 0-.434.236c-1.022.63-1.14 1.416-.275 2.28.63.63.944 1.338.708 2.203-.118.433-.354.747-.63 1.101a.95.95 0 0 0-.235.787c.079.747.826 1.494 1.73 1.573 2.517.236 4.562-.63 5.978-2.753zm-4.68-5.152c1.376 1.18 3.067 1.455 4.837 1.377.157 0 .315 0 .354-.118.04-.197-.157-.197-.275-.236-.826-.354-1.691-.63-2.438-1.14S6.848 8.25 6.534 7.266c-.236-.747.078-1.415.825-1.651.669-.236 1.337-.236 1.967 0 .393.157.55.078.629-.354.118-.747.354-1.455.826-2.085.55-.786.55-.865-.354-1.376-.04 0-.04-.04-.079-.04-.865-.471-1.534-.196-1.848.709-.472 1.376-1.377 1.887-2.832 1.612-.196-.04-.393-.079-.472-.079-.747.118-1.18.55-1.297 1.14-.158 1.81.786 3.107 2.084 4.17zm-2.32 3.658c-.079-.944-1.023-1.652-2.045-1.534-.905.079-1.691 1.022-1.613 1.966.08.983 1.023 1.77 1.967 1.652 1.14-.079 1.73-1.18 1.69-2.084zm15.18-8.298c.943-.079 1.73-.983 1.651-1.927-.078-.983-1.022-1.77-2.005-1.691-1.023.079-1.73.983-1.652 1.966s.983 1.73 2.006 1.652zm-12.27-.826c1.062-.157 1.77-1.023 1.652-2.045C8.107.897 7.163.149 6.18.267c-1.062.118-1.691.944-1.573 2.085.118.865 1.061 1.612 1.966 1.494z",
    mint: "M5.438 5.906v8.438c0 2.06 1.69 3.75 3.75 3.75h5.625c2.06 0 3.75-1.69 3.75-3.75V9.656a2.827 2.827 0 0 0-2.813-2.812 2.8 2.8 0 0 0-1.875.737A2.8 2.8 0 0 0 12 6.844a2.827 2.827 0 0 0-2.812 2.812v4.688h1.875V9.656c0-.529.408-.937.937-.937s.938.408.938.937v4.688h1.875V9.656c0-.529.408-.937.937-.937s.938.408.938.937v4.688a1.86 1.86 0 0 1-1.875 1.875H9.188a1.86 1.86 0 0 1-1.875-1.875V5.906ZM12 0C5.384 0 0 5.384 0 12s5.384 12 12 12 12-5.384 12-12S18.616 0 12 0m0 1.875A10.11 10.11 0 0 1 22.125 12 10.11 10.11 0 0 1 12 22.125 10.11 10.11 0 0 1 1.875 12 10.11 10.11 0 0 1 12 1.875",
    suse: "M10.724 0a12 12 0 0 0-9.448 4.623c1.464.391 2.5.727 2.81.832.005-.19.037-1.893.037-1.893s.004-.04.025-.06c.026-.026.065-.018.065-.018.385.056 8.602 1.274 12.066 3.292.427.25.638.517.902.786.958.99 2.223 5.108 2.359 5.957.005.033-.036.07-.054.083a5.177 5.177 0 0 1-.313.228c-.82.55-2.708 1.872-5.13 1.656-2.176-.193-5.018-1.44-8.445-3.699.336.79.668 1.58 1 2.371.497.258 5.287 2.7 7.651 2.651 1.904-.04 3.941-.968 4.756-1.458 0 0 .179-.108.257-.048.085.066.061.167.041.27-.05.234-.164.66-.242.863l-.065.165c-.093.25-.183.482-.356.625-.48.436-1.246.784-2.446 1.305-1.855.812-4.865 1.328-7.66 1.31-1.001-.022-1.968-.133-2.817-.232-1.743-.197-3.161-.357-4.026.269A12 12 0 0 0 10.724 24a12 12 0 0 0 12-12 12 12 0 0 0-12-12zM13.4 6.963a3.503 3.503 0 0 0-2.521.942 3.498 3.498 0 0 0-1.114 2.449 3.528 3.528 0 0 0 3.39 3.64 3.48 3.48 0 0 0 2.524-.946 3.504 3.504 0 0 0 1.114-2.446 3.527 3.527 0 0 0-3.393-3.64zm-.03 1.035a2.458 2.458 0 0 1 2.368 2.539 2.43 2.43 0 0 1-.774 1.706 2.456 2.456 0 0 1-1.762.659 2.461 2.461 0 0 1-2.364-2.542c.02-.655.3-1.26.777-1.707a2.419 2.419 0 0 1 1.756-.655zm.402 1.23c-.602 0-1.087.325-1.087.727 0 .4.485.725 1.087.725.6 0 1.088-.326 1.088-.725 0-.402-.487-.726-1.088-.726Z",
    alpine: "M5.998 1.607L0 12l5.998 10.393h12.004L24 12 18.002 1.607H5.998zM9.965 7.12L12.66 9.9l1.598 1.595.002-.002 2.41 2.363c-.2.14-.386.252-.563.344a3.756 3.756 0 01-.496.217 2.702 2.702 0 01-.425.111c-.131.023-.25.034-.358.034-.13 0-.242-.014-.338-.034a1.317 1.317 0 01-.24-.072.95.95 0 01-.2-.113l-1.062-1.092-3.039-3.041-1.1 1.053-3.07 3.072a.974.974 0 01-.2.111 1.274 1.274 0 01-.237.073c-.096.02-.209.033-.338.033-.108 0-.227-.009-.358-.031a2.7 2.7 0 01-.425-.114 3.748 3.748 0 01-.496-.217 5.228 5.228 0 01-.563-.343l6.803-6.727zm4.72.785l4.579 4.598 1.382 1.353a5.24 5.24 0 01-.564.344 3.73 3.73 0 01-.494.217 2.697 2.697 0 01-.426.111c-.13.023-.251.034-.36.034-.129 0-.241-.014-.337-.034a1.285 1.285 0 01-.385-.146c-.033-.02-.05-.036-.053-.04l-1.232-1.218-2.111-2.111-.334.334L12.79 9.8l1.896-1.897zm-5.966 4.12v2.529a2.128 2.128 0 01-.356-.035 2.765 2.765 0 01-.422-.116 3.708 3.708 0 01-.488-.214 5.217 5.217 0 01-.555-.34l1.82-1.825Z",
    manjaro: "M2.182 0A2.177 2.177 0 0 0 0 2.182v19.636C0 23.027.973 24 2.182 24h4.363V6.545h8.728V0Zm15.273 0v24h4.363A2.177 2.177 0 0 0 24 21.818V2.182A2.177 2.177 0 0 0 21.818 0ZM8.727 8.727V24h6.546V8.727Z",
    kali: "M12.778 5.943s-1.97-.13-5.327.92c-3.42 1.07-5.36 2.587-5.36 2.587s5.098-2.847 10.852-3.008zm7.351 3.095l.257-.017s-1.468-1.78-4.278-2.648c1.58.642 2.954 1.493 4.021 2.665zm.42.74c.039-.068.166.217.263.337.004.024.01.039-.045.027-.005-.025-.013-.032-.013-.032s-.135-.08-.177-.137c-.041-.057-.049-.157-.028-.195zm3.448 8.479s.312-3.578-5.31-4.403a18.277 18.277 0 0 0-2.524-.187c-4.506.06-4.67-5.197-1.275-5.462 1.407-.116 3.087.643 4.73 1.408-.007.204.002.385.136.552.134.168.648.35.813.445.164.094.691.43 1.014.85.07-.131.654-.512.654-.512s-.14.003-.465-.119c-.326-.122-.713-.49-.722-.511-.01-.022-.015-.055.06-.07.059-.049-.072-.207-.13-.265-.058-.058-.445-.716-.454-.73-.009-.016-.012-.031-.04-.05-.085-.027-.46.04-.46.04s-.575-.283-.774-.893c.003.107-.099.224 0 .469-.3-.127-.558-.344-.762-.88-.12.305 0 .499 0 .499s-.707-.198-.82-.85c-.124.293 0 .469 0 .469s-1.153-.602-3.069-.61c-1.283-.118-1.55-2.374-1.43-2.754 0 0-1.85-.975-5.493-1.406-3.642-.43-6.628-.065-6.628-.065s6.45-.31 11.617 1.783c.176.785.704 2.094.989 2.723-.815.563-1.733 1.092-1.876 2.97-.143 1.878 1.472 3.53 3.474 3.58 1.9.102 3.214.116 4.806.942 1.52.84 2.766 3.4 2.89 5.703.132-1.709-.509-5.383-3.5-6.498 4.181.732 4.549 3.832 4.549 3.832zM12.68 5.663l-.15-.485s-2.484-.441-5.822-.204C3.37 5.211 0 6.38 0 6.38s6.896-1.735 12.68-.717Z",
    popos: "M12 0C5.372 0 0 5.373 0 12c0 6.628 5.372 12 12 12 6.627 0 12-5.372 12-12 0-6.627-5.373-12-12-12ZM9.64 2.918c1.091-.026 1.548.229 2.182.635a4.459 4.459 0 0 1 1.902 2.764c.254 1.141.178 2.029-.127 2.664v.05c-.609 1.294-1.622 2.335-3.043 2.842l1.217 3.172c.228.583.432 1.192.254 1.75-.177.558-.989.736-1.572.127-1.116-1.192-4.871-8.702-5.15-9.26-.279-.558-.584-1.016-.584-1.574.026-.837 1.318-1.7 1.953-2.131.634-.431 1.877-1.014 2.968-1.039Zm-.996 2.311c-.789.022-.358 1.669-.197 2.129.178.507.661 1.572 1.193 2.105.127.127.254.229.407.254.152.027.457-.127.584-.33a.932.932 0 0 0 .15-.559 3.232 3.232 0 0 0-.049-1.216c-.228-.787-.711-1.548-1.346-2.055-.127-.102-.279-.229-.457-.279a.901.901 0 0 0-.285-.049Zm8.414 2.027a2.283 2.283 0 0 1 1.588.636c.305.279.33.582.229.963-.102.38-.457 1.194-.736 1.777l-.709 1.344c-1.37 2.435-1.649 2.689-2.03 2.537-.456-.178-.304-2.614.127-5.582.127-.812.329-1.217.557-1.42.171-.152.6-.248.975-.254l-.001-.001Zm-1.859 8.332c.554.011.789.7.656 1.232a.861.861 0 0 1-.379.559c-.203.127-.685.127-.965-.102-.278-.228-.33-.609-.254-.914.076-.304.331-.635.686-.736a.757.757 0 0 1 .256-.039Zm-8.604 2.805h10.809c.52 0 .938.419.938.939v.074c0 .52-.418.94-.938.94H6.595a.936.936 0 0 1-.937-.94v-.074c0-.52.417-.939.937-.939Z",
    nixos: "M7.352 1.592l-1.364.002L5.32 2.75l1.557 2.713-3.137-.008-1.32 2.34H14.11l-1.353-2.332-3.192-.006-2.214-3.865zm6.175 0l-2.687.025 5.846 10.127 1.341-2.34-1.59-2.765 2.24-3.85-.683-1.182h-1.336l-1.57 2.705-1.56-2.72zm6.887 4.195l-5.846 10.125 2.696-.008 1.601-2.76 4.453.016.682-1.183-.666-1.157-3.13-.008L21.778 8.1l-1.365-2.313zM9.432 8.086l-2.696.008-1.601 2.76-4.453-.016L0 12.02l.666 1.157 3.13.008-1.575 2.71 1.365 2.315L9.432 8.086zM7.33 12.25l-.006.01-.002-.004-1.342 2.34 1.59 2.765-2.24 3.85.684 1.182H7.35l.004-.006h.001l1.567-2.698 1.558 2.72 2.688-.026-.004-.006h.01L7.33 12.25zm2.55 3.93l1.354 2.332 3.192.006 2.215 3.865 1.363-.002.668-1.156-1.557-2.713 3.137.008 1.32-2.34H9.881Z",
    gentoo: "M9.94 0a7.31 7.31 0 00-1.26.116c-4.344.795-7.4 4.555-7.661 7.031-.126 1.215.53 2.125.89 2.526.977 1.085 2.924 1.914 4.175 2.601-1.81 1.543-2.64 2.296-3.457 3.154C1.403 16.712.543 18.125.54 19.138c0 .325-.053 1.365.371 2.187.16.309.613 1.338 1.98 2.109.874.494 2.119.675 3.337.501 3.772-.538 8.823-3.737 12.427-6.716 2.297-1.9 3.977-3.739 4.462-4.644.39-.731.434-2.043.207-2.866-.645-2.337-5.887-7.125-10.172-9.051A7.824 7.824 0 009.94 0zm-.008.068a7.4 7.4 0 013.344.755c3.46 1.7 9.308 6.482 9.739 8.886.534 2.972-9.931 11.017-16.297 12.272-2.47.485-4.576.618-5.537-1.99-.832-2.262.783-3.916 3.16-6.09a92.546 92.546 0 012.96-2.576c.065-.069-5.706-2.059-5.89-4.343C1.221 4.634 4.938.3 9.697.076c.08-.004.157-.007.235-.008zm-.112.52a5.647 5.647 0 00-.506.032c-2.337.245-2.785.547-4.903 2.149-.71.537-2.016 1.844-2.35 3.393-.128.59.024 1.1.448 1.458 1.36 1.144 3.639 2.072 5.509 2.97.547.263.185.74-.698 1.505-2.227 1.928-5.24 4.276-5.45 6.066-.099.842.19 1.988 1.213 2.574 1.195.685 3.676.238 5.333-.379 2.422-.902 5.602-2.892 8.127-4.848 2.625-2.034 5.067-4.617 5.188-5.038.148-.517.133-.996-.154-1.546-.448-.862-1.049-1.503-1.694-2.22-1.732-1.825-3.563-3.43-5.754-4.658C12.694 1.242 11.417.564 9.82.588zm1.075 3.623c.546 0 1.176.173 1.853.5 1.688.817 3.422 2.961-.015 4.195-.935.336-3.9-.824-3.81-2.407.09-1.57.854-2.289 1.972-2.288zm.285 1.367c-.317-.002-.575.079-.694.263-.557.861-.303 1.472.212 1.862.192-.457 2.156.043 2.148.472a.32.32 0 00.055-.032c1.704-1.282-.472-2.557-1.72-2.565z",
    raspberrypi: "m19.8955 10.8961-.1726-.3028c.0068-2.1746-1.0022-3.061-2.1788-3.7348.356-.0938.7237-.1711.8245-.6182.6118-.1566.7397-.4398.8011-.7398.16-.1066.6955-.4061.6394-.9211.2998-.2069.4669-.4725.3819-.8487.3222-.3515.407-.6419.2702-.9096.3868-.4805.2152-.7295.05-.9817.2897-.5254.0341-1.0887-.7758-.9944-.3221-.4733-1.0244-.3659-1.133-.3637-.1215-.1519-.2819-.2821-.7755-.219-.3197-.2851-.6771-.2364-1.0458-.0964-.4378-.3403-.7275-.0675-1.0584.0356-.53-.1706-.6513.0631-.9117.1583-.5781-.1203-.7538.1416-1.0309.4182l-.3224-.0063c-.8719.5061-1.305 1.5366-1.4585 2.0664-.1536-.5299-.5858-1.5604-1.4575-2.0664l-.3223.0063C9.942.5014 9.7663.2394 9.1883.3597 8.9279.2646 8.807.0309 8.2766.2015c-.2172-.0677-.417-.2084-.6522-.2012l.0004.0002C7.5017.0041 7.369.049 7.2185.166c-.3688-.1401-.7262-.1887-1.0459.0964-.4936-.0631-.654.0671-.7756.219C5.2887.4791 4.5862.3717 4.264.845c-.8096-.0943-1.0655.4691-.7756.9944-.1653.2521-.3366.5013.05.9819-.1367.2677-.0519.5581.2703.9096-.085.3763.0822.6418.3819.8487-.0561.515.4795.8144.6394.9211.0614.3001.1894.5832.8011.7398.1008.4472.4685.5244.8245.6183-1.1766.6737-2.1856 1.56-2.1788 3.7348l-.1724.3028c-1.3491.8082-2.5629 3.4056-.6648 5.5167.124.6609.3319 1.1355.5171 1.6609.2769 2.117 2.0841 3.1082 2.5608 3.2255.6984.524 1.4423 1.0212 2.449 1.3696.949.964 1.977 1.3314 3.0107 1.3308.0152 0 .0306.0002.0457 0 1.0337.0006 2.0618-.3668 3.0107-1.3308 1.0067-.3483 1.7506-.8456 2.4491-1.3696.4766-.1173 2.2838-1.1085 2.5607-3.2255.1851-.5253.3931-1 .517-1.6609 1.8981-2.1113.6843-4.7089-.6649-5.517zm-1.0386-.3715c-.0704.8759-4.6354-3.0504-3.8472-3.1808 2.1391-.3558 3.9191.896 3.8472 3.1808zm-2.0155 4.3649c-1.1481.7409-2.8025.2626-3.6953-1.0681-.8928-1.3306-.6858-3.0101.4623-3.7509 1.1481-.7409 2.8025-.2627 3.6953 1.068.8927 1.3307.6858 3.0101-.4623 3.751zM13.6591 1.3721c.0396.1967.0843.321.1354.3577.2537-.272.4611-.5506.7878-.8123.0011.1537-.0776.3205.1169.4425.1752-.2356.4119-.4459.7263-.6244-.1514.2611-.026.3404.0554.4486.24-.2059.4681-.4144.9109-.5759-.121.1474-.2902.2914-.1108.4607.2473-.1544.496-.3086 1.0833-.4183-.1323.1475-.4059.295-.2401.4426.3104-.1186.6539-.2047 1.034-.2546-.182.1496-.3337.2963-.1846.4122.3323-.1022.7899-.2398 1.2372-.1212l-.2832.2849c-.0314.0382.6623.0297 1.1202.0364-.167.2321-.3375.4562-.437.8548.0454.0459.2723.0204.4862 0-.2194.4618-.6004.5783-.6893.776.134.1015.32.075.5232.006-.158.3254-.4892.5484-.7509.8123.0662.047.1818.075.4555.0425-.2418.257-.5339.492-.8802.7032.0614.0708.2722.0681.4678.0727-.3136.3069-.7173.466-1.0955.6668.1885.1288.3234.0988.4678.097-.2676.2198-.7225.3342-1.1448.4668.0803.1249.1607.1589.3324.194-.447.2473-1.0873.1343-1.2679.2607.0435.1243.1665.2053.3139.2728-.7197.0418-2.6879-.0262-3.0652-1.5156.7367-.8094 2.0813-1.7593 4.394-2.934-1.7994.6022-3.4229 1.405-4.7817 2.5096-1.5978-.7436-.4965-2.6197.283-3.3645zm-1.6126 5.3718c1.1329-.0123 2.5356.8325 2.53 1.6286-.005.7027-.9851 1.2715-2.5213 1.2607-1.5043-.0177-2.5172-.7148-2.5137-1.3957.003-.5603 1.2282-1.5263 2.505-1.4936zm-5.7646-.6006c.1717-.0351.252-.0692.3323-.194-.4223-.1327-.8772-.247-1.1448-.4668.1444.0018.2792.0318.4678-.097-.3783-.2008-.782-.3599-1.0956-.6668.1955-.0048.4064-.002.4677-.0728-.3462-.2113-.6383-.4463-.8801-.7033.2738.0325.3893.0045.4555-.0425-.2617-.264-.593-.487-.7509-.8123.2032.069.3892.0954.5232-.006-.089-.1977-.47-.3142-.6894-.776.214.0204.4409.0459.4863 0-.0994-.3985-.2698-.6226-.4369-.8547.4579-.0067 1.1516.0018 1.1202-.0364l-.2831-.2849c.4472-.1186.9049.019 1.2371.1213.1492-.1159-.0026-.2626-.1847-.4123.3801.05.7236.1361 1.034.2547.1659-.1476-.1076-.2951-.24-.4426.5872.1097.8361.2639 1.0833.4183.1794-.1694.0103-.3133-.1108-.4607.4428.1615.6709.37.911.5759.0814-.1082.2068-.1875.0554-.4486.3143.1785.5511.3888.7263.6244.1945-.122.1159-.2888.1169-.4426.3267.2618.534.5404.7879.8124.0511-.0366.0959-.161.1354-.3577.7794.7448 1.8807 2.6208.2831 3.3646-1.3589-1.1039-2.9817-1.9064-4.78-2.5086 2.3115 1.174 3.6556 2.1239 4.392 2.9328-.3773 1.4895-2.3455 1.5575-3.0651 1.5157.1473-.0676.2703-.1485.3139-.2728-.1806-.1264-.8209-.0134-1.2679-.2607zm2.8175 1.1334c.7881.1304-3.7769 4.0567-3.8472 3.1809-.0719-2.2846 1.7079-3.5367 3.8472-3.1809zm-4.847 8.7567c-1.1094-.8789-1.4668-3.4529.5901-4.6097 1.2394-.3273.4184 5.051-.5901 4.6097zm4.2656 4.5989c-.6257.3719-2.1452.2187-3.2252-1.3095-.7283-1.2823-.6345-2.5872-.123-2.9705.7648-.4589 1.9464.1609 2.8559 1.2003.7923.9405 1.1536 2.5927.4923 3.0797zm-1.2415-5.6086c-1.1481-.7409-1.3551-2.4203-.4623-3.7511.8928-1.3307 2.5472-1.8089 3.6952-1.068 1.1481.7409 1.3551 2.4203.4623 3.7509-.8926 1.3308-2.5471 1.809-3.6952 1.0682zm4.7948 8.2279c-1.3763.0584-2.7258-1.1105-2.7081-1.5157-.0206-.594 1.6758-1.0578 2.782-1.0306 1.1131-.0479 2.6068.3531 2.6097.8851.0184.5166-1.3547 1.6838-2.6836 1.6612zm2.7584-5.8578c.0081 1.3899-1.226 2.5225-2.7562 2.5299-1.5302.0073-2.7773-1.1135-2.7854-2.5033v-.0265c-.008-1.3899 1.2259-2.5226 2.7562-2.5299 1.5302-.0073 2.7773 1.1134 2.7853 2.5033a.7794.7794 0 0 1 .0001.0265zm3.855 2.0029c-1.186 1.6208-2.7916 1.684-3.3896 1.2325-.6255-.5811-.148-2.3854.7094-3.3747v-.0003c.9812-1.0912 2.0302-1.8037 2.7609-1.2469.4919.4828.7805 2.3008-.0807 3.3894zm1.0724-3.4301c-1.0086.4413-1.8298-4.9372-.5901-4.61 2.0568 1.1569 1.6994 3.731.5901 4.61zm-.0256-8.3279h.2985v-.5304h.2986c.1502 0 .2053.0624.2262.2052.0152.1088.0113.2395.0477.3253h.2984c-.0533-.0763-.0515-.2358-.0571-.3213-.0097-.1373-.0513-.2796-.1977-.3176v-.0037c.1502-.061.2149-.1807.2149-.341 0-.2048-.1539-.3738-.3974-.3738h-.732v1.3573zm.2985-1.1255h.3269c.1333 0 .2054.0573.2054.188 0 .1369-.0721.1942-.2054.1942H20.03v-.3822zm-1.0337.4633c0 .7009.5682 1.2694 1.2695 1.2694s1.2695-.5684 1.2695-1.2694c0-.7013-.5683-1.2697-1.2695-1.2697-.7013 0-1.2695.5684-1.2695 1.2697zm2.3275 0c0 .5845-.4737 1.058-1.058 1.058s-1.058-.4735-1.058-1.058c0-.5849.4737-1.058 1.058-1.058s1.058.4731 1.058 1.058z",
    void: "M15.818 12a3.82 3.82 0 0 1-3.82 3.82A3.82 3.82 0 0 1 8.178 12a3.82 3.82 0 0 1 3.82-3.82 3.82 3.82 0 0 1 3.82 3.82Zm3.179 9.73-2.726-2.725A8.212 8.212 0 0 1 12 20.212 8.212 8.212 0 0 1 3.788 12a8.212 8.212 0 0 1 1.209-4.269l-2.73-2.73A12 12 0 0 0 0 12c0 6.627 5.373 12 12 12a12 12 0 0 0 6.997-2.27zM12 0a12 12 0 0 0-6.997 2.27L7.73 4.994A8.212 8.212 0 0 1 12 3.788 8.212 8.212 0 0 1 20.212 12a8.212 8.212 0 0 1-1.209 4.269l2.73 2.73A12 12 0 0 0 24 12c0-6.627-5.373-12-12-12Z",
    freebsd: "M23.682 2.406c-.001-.149-.097-.187-.24-.189h-.25v.659h.108v-.282h.102l.17.282h.122l-.184-.29c.102-.012.175-.065.172-.18zm-.382.096v-.193h.13c.06-.002.145.011.143.089.005.09-.08.107-.153.103h-.12zM21.851 1.49c1.172 1.171-2.077 6.319-2.626 6.869-.549.548-1.944.044-3.115-1.128-1.172-1.171-1.676-2.566-1.127-3.115.549-.55 5.697-3.798 6.868-2.626zM1.652 6.61C.626 4.818-.544 2.215.276 1.395c.81-.81 3.355.319 5.144 1.334A11.003 11.003 0 0 0 1.652 6.61zm18.95.418a10.584 10.584 0 0 1 1.368 5.218c0 5.874-4.762 10.636-10.637 10.636C5.459 22.882.697 18.12.697 12.246.697 6.371 5.459 1.61 11.333 1.61c1.771 0 3.441.433 4.909 1.199-.361.201-.69.398-.969.574-.428-.077-.778-.017-.998.202-.402.402-.269 1.245.263 2.2.273.539.701 1.124 1.25 1.674.103.104.208.202.315.297 1.519 1.446 3.205 2.111 3.829 1.486.267-.267.297-.728.132-1.287.167-.27.35-.584.538-.927zm2.814-5.088c-.322 0-.584.266-.584.595s.261.595.584.595c.323 0 .584-.266.584-.595s-.261-.595-.584-.595zm0 1.087c-.252 0-.457-.22-.457-.492s.204-.492.457-.492c.252 0 .457.22.457.492s-.204.492-.457.492z",
    apple: "M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701",
    windows: "M0,0H11.377V11.372H0ZM12.623,0H24V11.372H12.623ZM0,12.623H11.377V24H0Zm12.623,0H24V24H12.623",
    linux: "M12.504 0c-.155 0-.315.008-.48.021-4.226.333-3.105 4.807-3.17 6.298-.076 1.092-.3 1.953-1.05 3.02-.885 1.051-2.127 2.75-2.716 4.521-.278.832-.41 1.684-.287 2.489a.424.424 0 00-.11.135c-.26.268-.45.6-.663.839-.199.199-.485.267-.797.4-.313.136-.658.269-.864.68-.09.189-.136.394-.132.602 0 .199.027.4.055.536.058.399.116.728.04.97-.249.68-.28 1.145-.106 1.484.174.334.535.47.94.601.81.2 1.91.135 2.774.6.926.466 1.866.67 2.616.47.526-.116.97-.464 1.208-.946.587-.003 1.23-.269 2.26-.334.699-.058 1.574.267 2.577.2.025.134.063.198.114.333l.003.003c.391.778 1.113 1.132 1.884 1.071.771-.06 1.592-.536 2.257-1.306.631-.765 1.683-1.084 2.378-1.503.348-.199.629-.469.649-.853.023-.4-.2-.811-.714-1.376v-.097l-.003-.003c-.17-.2-.25-.535-.338-.926-.085-.401-.182-.786-.492-1.046h-.003c-.059-.054-.123-.067-.188-.135a.357.357 0 00-.19-.064c.431-1.278.264-2.55-.173-3.694-.533-1.41-1.465-2.638-2.175-3.483-.796-1.005-1.576-1.957-1.56-3.368.026-2.152.236-6.133-3.544-6.139zm.529 3.405h.013c.213 0 .396.062.584.198.19.135.33.332.438.533.105.259.158.459.166.724 0-.02.006-.04.006-.06v.105a.086.086 0 01-.004-.021l-.004-.024a1.807 1.807 0 01-.15.706.953.953 0 01-.213.335.71.71 0 00-.088-.042c-.104-.045-.198-.064-.284-.133a1.312 1.312 0 00-.22-.066c.05-.06.146-.133.183-.198.053-.128.082-.264.088-.402v-.02a1.21 1.21 0 00-.061-.4c-.045-.134-.101-.2-.183-.333-.084-.066-.167-.132-.267-.132h-.016c-.093 0-.176.03-.262.132a.8.8 0 00-.205.334 1.18 1.18 0 00-.09.4v.019c.002.089.008.179.02.267-.193-.067-.438-.135-.607-.202a1.635 1.635 0 01-.018-.2v-.02a1.772 1.772 0 01.15-.768c.082-.22.232-.406.43-.533a.985.985 0 01.594-.2zm-2.962.059h.036c.142 0 .27.048.399.135.146.129.264.288.344.465.09.199.14.4.153.667v.004c.007.134.006.2-.002.266v.08c-.03.007-.056.018-.083.024-.152.055-.274.135-.393.2.012-.09.013-.18.003-.267v-.015c-.012-.133-.04-.2-.082-.333a.613.613 0 00-.166-.267.248.248 0 00-.183-.064h-.021c-.071.006-.13.04-.186.132a.552.552 0 00-.12.27.944.944 0 00-.023.33v.015c.012.135.037.2.08.334.046.134.098.2.166.268.01.009.02.018.034.024-.07.057-.117.07-.176.136a.304.304 0 01-.131.068 2.62 2.62 0 01-.275-.402 1.772 1.772 0 01-.155-.667 1.759 1.759 0 01.08-.668 1.43 1.43 0 01.283-.535c.128-.133.26-.2.418-.2zm1.37 1.706c.332 0 .733.065 1.216.399.293.2.523.269 1.052.468h.003c.255.136.405.266.478.399v-.131a.571.571 0 01.016.47c-.123.31-.516.643-1.063.842v.002c-.268.135-.501.333-.775.465-.276.135-.588.292-1.012.267a1.139 1.139 0 01-.448-.067 3.566 3.566 0 01-.322-.198c-.195-.135-.363-.332-.612-.465v-.005h-.005c-.4-.246-.616-.512-.686-.71-.07-.268-.005-.47.193-.6.224-.135.38-.271.483-.336.104-.074.143-.102.176-.131h.002v-.003c.169-.202.436-.47.839-.601.139-.036.294-.065.466-.065zm2.8 2.142c.358 1.417 1.196 3.475 1.735 4.473.286.534.855 1.659 1.102 3.024.156-.005.33.018.513.064.646-1.671-.546-3.467-1.089-3.966-.22-.2-.232-.335-.123-.335.59.534 1.365 1.572 1.646 2.757.13.535.16 1.104.021 1.67.067.028.135.06.205.067 1.032.534 1.413.938 1.23 1.537v-.043c-.06-.003-.12 0-.18 0h-.016c.151-.467-.182-.825-1.065-1.224-.915-.4-1.646-.336-1.77.465-.008.043-.013.066-.018.135-.068.023-.139.053-.209.064-.43.268-.662.669-.793 1.187-.13.533-.17 1.156-.205 1.869v.003c-.02.334-.17.838-.319 1.35-1.5 1.072-3.58 1.538-5.348.334a2.645 2.645 0 00-.402-.533 1.45 1.45 0 00-.275-.333c.182 0 .338-.03.465-.067a.615.615 0 00.314-.334c.108-.267 0-.697-.345-1.163-.345-.467-.931-.995-1.788-1.521-.63-.4-.986-.87-1.15-1.396-.165-.534-.143-1.085-.015-1.645.245-1.07.873-2.11 1.274-2.763.107-.065.037.135-.408.974-.396.751-1.14 2.497-.122 3.854a8.123 8.123 0 01.647-2.876c.564-1.278 1.743-3.504 1.836-5.268.048.036.217.135.289.202.218.133.38.333.59.465.21.201.477.335.876.335.039.003.075.006.11.006.412 0 .73-.134.997-.268.29-.134.52-.334.74-.4h.005c.467-.135.835-.402 1.044-.7zm2.185 8.958c.037.6.343 1.245.882 1.377.588.134 1.434-.333 1.791-.765l.211-.01c.315-.007.577.01.847.268l.003.003c.208.199.305.53.391.876.085.4.154.78.409 1.066.486.527.645.906.636 1.14l.003-.007v.018l-.003-.012c-.015.262-.185.396-.498.595-.63.401-1.746.712-2.457 1.57-.618.737-1.37 1.14-2.036 1.191-.664.053-1.237-.2-1.574-.898l-.005-.003c-.21-.4-.12-1.025.056-1.69.176-.668.428-1.344.463-1.897.037-.714.076-1.335.195-1.814.12-.465.308-.797.641-.984l.045-.022zm-10.814.049h.01c.053 0 .105.005.157.014.376.055.706.333 1.023.752l.91 1.664.003.003c.243.533.754 1.064 1.189 1.637.434.598.77 1.131.729 1.57v.006c-.057.744-.48 1.148-1.125 1.294-.645.135-1.52.002-2.395-.464-.968-.536-2.118-.469-2.857-.602-.369-.066-.61-.2-.723-.4-.11-.2-.113-.602.123-1.23v-.004l.002-.003c.117-.334.03-.752-.027-1.118-.055-.401-.083-.71.043-.94.16-.334.396-.4.69-.533.294-.135.64-.202.915-.47h.002v-.002c.256-.268.445-.601.668-.838.19-.201.38-.336.663-.336zm7.159-9.074c-.435.201-.945.535-1.488.535-.542 0-.97-.267-1.28-.466-.154-.134-.28-.268-.373-.335-.164-.134-.144-.333-.074-.333.109.016.129.134.199.2.096.066.215.2.36.333.292.2.68.467 1.167.467.485 0 1.053-.267 1.398-.466.195-.135.445-.334.648-.467.156-.136.149-.267.279-.267.128.016.034.134-.147.332a8.097 8.097 0 01-.69.468zm-1.082-1.583V5.64c-.006-.02.013-.042.029-.05.074-.043.18-.027.26.004.063 0 .16.067.15.135-.006.049-.085.066-.135.066-.055 0-.092-.043-.141-.068-.052-.018-.146-.008-.163-.065zm-.551 0c-.02.058-.113.049-.166.066-.047.025-.086.068-.14.068-.05 0-.13-.02-.136-.068-.01-.066.088-.133.15-.133.08-.031.184-.047.259-.005.019.009.036.03.03.05v.02h.003z",
};

function getOsIconSvg(sysDet, s, size = 30) {
    if (!sysDet && (!s || !s.os)) {
        return `<svg class="os-svg-icon" viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" aria-hidden="true"><path d="${OS_ICONS.linux}"/></svg>`;
    }
    const id = (sysDet && sysDet.distro_id ? sysDet.distro_id : "").toLowerCase();
    const name = (sysDet && sysDet.distro_name ? sysDet.distro_name : "").toLowerCase();
    const pretty = (sysDet && sysDet.pretty_name ? sysDet.pretty_name : "").toLowerCase();
    const idLike = (sysDet && sysDet.id_like ? sysDet.id_like : "").toLowerCase();
    const os = (s && s.os ? s.os : "").toLowerCase();
    const sys = (sysDet && sysDet.system ? sysDet.system : "").toLowerCase();

    let key = "linux";
    if (id.includes("ubuntu") || name.includes("ubuntu") || pretty.includes("ubuntu") || os.includes("ubuntu")) key = "ubuntu";
    else if (id.includes("debian") || name.includes("debian") || pretty.includes("debian") || os.includes("debian")) key = "debian";
    else if (id.includes("arch") || name.includes("arch") || pretty.includes("arch") || os.includes("arch")) key = "arch";
    else if (id.includes("fedora") || name.includes("fedora") || pretty.includes("fedora")) key = "fedora";
    else if (id.includes("pop") || name.includes("pop!_os") || pretty.includes("pop!_os") || os.includes("pop")) key = "popos";
    else if (id.includes("mint") || name.includes("mint") || pretty.includes("mint") || os.includes("mint")) key = "mint";
    else if (id.includes("manjaro") || name.includes("manjaro") || os.includes("manjaro")) key = "manjaro";
    else if (id.includes("suse") || name.includes("suse") || pretty.includes("suse") || os.includes("suse")) key = "suse";
    else if (id.includes("rhel") || id.includes("redhat") || name.includes("red hat") || os.includes("red hat")) key = "redhat";
    else if (id.includes("centos") || name.includes("centos") || os.includes("centos")) key = "centos";
    else if (id.includes("rocky") || name.includes("rocky") || os.includes("rocky")) key = "rocky";
    else if (id.includes("alma") || name.includes("alma") || os.includes("alma")) key = "almalinux";
    else if (id.includes("alpine") || name.includes("alpine") || os.includes("alpine")) key = "alpine";
    else if (id.includes("kali") || name.includes("kali") || os.includes("kali")) key = "kali";
    else if (id.includes("nix") || name.includes("nixos") || pretty.includes("nix")) key = "nixos";
    else if (id.includes("gentoo") || name.includes("gentoo") || os.includes("gentoo")) key = "gentoo";
    else if (id.includes("void") || name.includes("void") || os.includes("void")) key = "void";
    else if (id.includes("raspbian") || id.includes("raspberry") || name.includes("raspbian")) key = "raspberrypi";
    else if (id.includes("freebsd") || name.includes("freebsd") || sys.includes("freebsd") || os.includes("freebsd")) key = "freebsd";
    else if (id.includes("darwin") || sys.includes("darwin") || os.includes("darwin") || pretty.includes("macos") || os.includes("mac")) key = "apple";
    else if (id.includes("windows") || sys.includes("windows") || os.includes("windows")) key = "windows";
    else if (idLike.includes("ubuntu")) key = "ubuntu";
    else if (idLike.includes("debian")) key = "debian";
    else if (idLike.includes("arch")) key = "arch";
    else if (idLike.includes("rhel") || idLike.includes("fedora")) key = "fedora";
    else if (idLike.includes("suse")) key = "suse";

    const path = OS_ICONS[key] || OS_ICONS.linux;
    return `<svg class="os-svg-icon" viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" aria-label="${key}"><path d="${path}"/></svg>`;
}

// --- Main Telemetry Handler ---
function updateHardware(d) {
    latest = d;
    const c = d.cpu || {}, m = d.memory || {}, s = d.system || {}, n = d.network || {}, disk = d.disk || {};
    const sysDet = s.details || {};

    const channels = ["cpu", "mem", "processes", "net", "disk", "sensors"];
    const allHeld = channels.every(ch => pauseState[ch]);
    const anyHeld = channels.some(ch => pauseState[ch]);
    const heldCount = channels.filter(ch => pauseState[ch]).length;

    if (!pauseState.cpu) push(history.cpu, c.global_percent);
    if (!pauseState.mem) {
        push(history.mem, m.percent);
        push(history.swap, m.swap_total ? ((m.swap_total - m.swap_free) / m.swap_total * 100) : 0);
    }
    if (!pauseState.net) {
        push(history.rx, n.rx_bytes_per_sec);
        push(history.tx, n.tx_bytes_per_sec);
    }
    if (!pauseState.disk) {
        push(history.read, disk.read_bytes_per_sec);
        push(history.write, disk.write_bytes_per_sec);
    }
    if (!allHeld) {
        push(history.load, s.load1);
        push(history.time, Date.now());
    }

    // Update connection status
    const statusEl = $("daemonStatus");
    if (statusEl) {
        statusEl.className = "status connected";
    }
    if ($("daemonStatusText")) {
        $("daemonStatusText").textContent = allHeld ? "Connected (Held)" : (anyHeld ? `Connected (${heldCount} Held)` : "Connected");
    }
    if ($("lastUpdate")) {
        if (allHeld) {
            $("lastUpdate").textContent = `Frozen at ${lastPauseTime || "Paused"}`;
        } else {
            $("lastUpdate").textContent = `Updated ${new Date().toLocaleTimeString()}`;
        }
    }
    if (!allHeld && $("hostInfo")) $("hostInfo").textContent = `${s.hostname || "Linux"} • kernel ${s.kernel || "—"} • uptime ${s.uptime_human || "—"}`;

    // Overview Hero Cards
    if (!pauseState.overview) {
        if (!pauseState.cpu) {
            if ($("ovCpu")) $("ovCpu").textContent = fmtPct(c.global_percent);
            if ($("ovCpuFreq")) $("ovCpuFreq").textContent = `${(c.freq_current_mhz || 0).toFixed(0)} MHz • ${c.logical_cores || 0} cores`;
        }
        if (!pauseState.mem) {
            if ($("ovMem")) $("ovMem").textContent = fmtPct(m.percent);
            if ($("ovMemDetail")) $("ovMemDetail").textContent = `${fmtBytes(m.used)} / ${fmtBytes(m.total)}`;
        }
        if (!allHeld) {
            if ($("ovLoad")) $("ovLoad").textContent = Number(s.load1 || 0).toFixed(2);
            if ($("ovUptime")) $("ovUptime").textContent = s.uptime_human || "—";
        }
        if (!pauseState.net) {
            if ($("ovNet")) $("ovNet").textContent = `↓ ${fmtRate(n.rx_bytes_per_sec || 0)}`;
            if ($("ovNetDetail")) $("ovNetDetail").textContent = `↑ ${fmtRate(n.tx_bytes_per_sec || 0)}`;
        }

        // Top process cards on Overview
        const procList = d.processes || [];
        if (!pauseState.processes) {
            if ($("topProcess")) {
                $("topProcess").innerHTML = procList.slice(0, 4).map((proc, i) => `
                    <div class="process-item">
                        <div class="process-rank">${i + 1}</div>
                        <div class="process-info">
                            <div class="process-name">${esc(proc.name || "—")}</div>
                            <div class="process-meta">PID ${proc.pid} • ${Number(proc.cpu_percent || 0).toFixed(1)}% CPU • ${formatMemBytes(proc.memory_bytes)} RAM</div>
                        </div>
                    </div>
                `).join("") || "—";
            }
        }

        // Hot sensors snapshot on Overview
        const tSensors = Object.values(d.sensors || {}).filter(z => z.type === "temperature");
        if (!pauseState.sensors) {
            if ($("hotSensors")) {
                $("hotSensors").innerHTML = tSensors
                    .sort((a, b) => b.value - a.value)
                    .slice(0, 4)
                    .map((z, i) => `
                        <div class="sensor-item">
                            <div class="sensor-rank">${i + 1}</div>
                            <div class="sensor-info">
                                <div class="sensor-name">${esc(z.label)}</div>
                                <div class="sensor-meta">Thermal sensor</div>
                            </div>
                            <div class="sensor-value">${fmtTemp(z.value)}</div>
                        </div>
                    `).join("") || '<div class="empty">No temperature sensors.</div>';
            }
        }
    }

    // Quick System & System Tab stats
    if (!pauseState.system && !allHeld) {
        if ($("quickSystem")) {
            const osLabel = sysDet.pretty_name || s.os || "Linux";
            $("quickSystem").innerHTML = [
                ["Hostname", esc(s.hostname)],
                ["OS", `<span style="display:inline-flex;align-items:center;gap:6px;">${getOsIconSvg(sysDet, s, 14)} <span>${esc(osLabel)}</span></span>`],
                ["Kernel", esc(s.kernel)],
                ["Uptime", esc(s.uptime_human)]
            ].map(x => `<div>${x[0]}</div><div>${x[1]}</div>`).join("");
        }
        if ($("systemInfo")) {
            $("systemInfo").innerHTML = [
                ["OS Distribution", s.os],
                ["Kernel Release", s.kernel],
                ["Hardware Model", sysDet.hardware_model || "Host Platform"],
                ["Boot Timestamp", s.boot_time],
                ["Operating Uptime", s.uptime_human],
                ["Timezone", sysDet.timezone || "UTC"],
                ["C Library", sysDet.libc || "glibc"],
                ["Python Engine", s.python]
            ].map(x => `<div>${esc(x[0])}</div><div>${esc(x[1])}</div>`).join("");
        }
    }

    // CPU Hero Banner & Badges
    if (!pauseState.cpu) {
    const cpuDet = c.details || {};
    if ($("cpuFullModel")) {
        $("cpuFullModel").textContent = cpuDet.model_name || c.model || "Generic Processor";
    }
    if ($("cpuTagArch")) $("cpuTagArch").textContent = cpuDet.architecture || "x86_64";
    if ($("cpuTagTopology")) $("cpuTagTopology").textContent = `${c.physical_cores || cpuDet.cores_per_socket || 1} Cores / ${c.logical_cores || cpuDet.total_cpus || 1} Threads`;
    if ($("cpuTagBoost")) $("cpuTagBoost").textContent = `Max: ${cpuDet.freq_max || "N/A"}`;
    if ($("cpuTagL3")) $("cpuTagL3").textContent = `L3: ${cpuDet.l3 || "N/A"}`;
    if ($("cpuTagVirt")) {
        $("cpuTagVirt").textContent = cpuDet.virtualization && cpuDet.virtualization !== "None" ? `${cpuDet.virtualization} Active` : "Virt: None";
    }

    // Live Processor Performance Strip
    stats("processorStats", [
        ["Physical cores", c.physical_cores || cpuDet.cores_per_socket],
        ["Logical threads", c.logical_cores || cpuDet.total_cpus],
        ["Average clock", `${(c.freq_current_mhz || 0).toFixed(0)} MHz`],
        ["Load status", `${fmtPct(c.global_percent)} load`],
        ["Context switches", (c.ctx_switches || 0).toLocaleString()]
    ]);
    if ($("coreCount")) $("coreCount").textContent = `${c.logical_cores || 0} logical cores`;

    // 1. Microarchitecture & Topology
    if ($("cpuTopologyStats")) {
        const steppingStr = [
            cpuDet.family ? `Family ${cpuDet.family}` : "",
            cpuDet.model ? `Model ${cpuDet.model}` : "",
            cpuDet.stepping ? `Step ${cpuDet.stepping}` : ""
        ].filter(Boolean).join(", ") || "Standard";

        $("cpuTopologyStats").innerHTML = [
            ["Vendor ID", cpuDet.vendor_id || "Unknown"],
            ["Architecture", `${cpuDet.architecture || "x86_64"} (${cpuDet.op_modes || "64-bit"})`],
            ["Silicon stepping", steppingStr],
            ["Physical sockets", `${cpuDet.sockets || 1} Socket`],
            ["Cores per socket", `${cpuDet.cores_per_socket || c.physical_cores || 1} Cores`],
            ["Threads per core", `${cpuDet.threads_per_core || 1} ${Number(cpuDet.threads_per_core) > 1 ? '(SMT / HT)' : ''}`],
            ["Address bus", cpuDet.address_sizes || "48-bit phys / 48-bit virt"],
            ["Byte order", cpuDet.byte_order || "Little Endian"]
        ].map(x => `<div>${esc(x[0])}</div><div>${esc(x[1])}</div>`).join("");
    }

    // 2. Cache Hierarchy & Clocking
    if ($("cpuCacheStats")) {
        $("cpuCacheStats").innerHTML = [
            ["L1 Data Cache", cpuDet.l1d || "N/A"],
            ["L1 Instruction", cpuDet.l1i || "N/A"],
            ["L2 Unified Cache", cpuDet.l2 || "N/A"],
            ["L3 Shared Cache", cpuDet.l3 || "N/A"],
            ["Base / Min clock", cpuDet.freq_min || "N/A"],
            ["Peak / Max clock", cpuDet.freq_max || "N/A"],
            ["Frequency boost", cpuDet.freq_boost || "Enabled"],
            ["BogoMIPS", cpuDet.bogomips || "N/A"]
        ].map(x => `<div>${esc(x[0])}</div><div>${esc(x[1])}</div>`).join("");
    }

    // 3. Instruction Sets & Security
    if ($("cpuExtStats")) {
        const flagPills = (cpuDet.key_flags || []).map(f => `<span class="flag-pill">${esc(f)}</span>`).join("");
        $("cpuExtStats").innerHTML = [
            ["Virtualization", `<span style="color:var(--accent2); font-weight:700;">${esc(cpuDet.virtualization || "None")}</span>`],
            ["Key extensions", `<div class="flag-pills">${flagPills || "Standard"}</div>`],
            ["Vulnerabilities", esc(cpuDet.vuln_summary || "Protected")],
            ["NUMA nodes", `${cpuDet.numa_nodes || 1} Node(s)`]
        ].map(x => `<div>${esc(x[0])}</div><div>${x[1]}</div>`).join("");
    }
    }

    // Memory Hero Banner & DIMM Slots Topology
    if (!pauseState.mem) {
    const memHw = m.hardware || {};
    const memArray = memHw.array || {};
    const memSummary = memHw.summary || {};
    const memSlots = memHw.slots || [];

    if ($("memFullSummary")) {
        if (memHw.available && memSlots.length > 0) {
            const installedCount = memSlots.filter(s => s.installed).length;
            $("memFullSummary").textContent = `${memSummary.total_installed_human || fmtBytes(m.total)} ${memSummary.technology || "RAM"} (${installedCount}/${memSlots.length} Slots Occupied)`;
        } else {
            $("memFullSummary").textContent = `${fmtBytes(m.total)} Physical Memory Subsystem`;
        }
    }

    if ($("memTagCapacity")) {
        const maxCap = (memArray.max_capacity && memArray.max_capacity !== "N/A") ? `${memArray.max_capacity} Max` : `${fmtBytes(m.total)} Total`;
        $("memTagCapacity").textContent = maxCap;
    }
    if ($("memTagSlots")) {
        const totalSlots = memArray.total_slots || memSlots.length;
        const installed = memArray.installed_slots || memSlots.filter(s => s.installed).length;
        $("memTagSlots").textContent = totalSlots ? `${installed} / ${totalSlots} Slots` : "Standard Architecture";
    }
    if ($("memTagTech")) $("memTagTech").textContent = memSummary.technology || "DDR";
    if ($("memTagSpeed")) $("memTagSpeed").textContent = (memSummary.speed && memSummary.speed !== "N/A") ? memSummary.speed : "Synchronous Bus";
    if ($("memTagChannels")) $("memTagChannels").textContent = (memSummary.channels && memSummary.channels !== "N/A") ? memSummary.channels : "System Interconnect";
    if ($("memTagECC")) {
        const ecc = memArray.ecc_type && memArray.ecc_type.toLowerCase() !== "none" ? `ECC: ${memArray.ecc_type}` : "Non-ECC";
        $("memTagECC").textContent = ecc;
    }

    // DIMM Slot Notice & Visual Grid
    if ($("dimmSlotCountBadge")) {
        if (memHw.available && memSlots.length > 0) {
            const installed = memSlots.filter(s => s.installed).length;
            $("dimmSlotCountBadge").textContent = `${installed} Active / ${memSlots.length} Total`;
        } else {
            $("dimmSlotCountBadge").textContent = memHw.requires_root ? "Superuser Required" : "Topology Scan";
        }
    }

    if ($("dimmSlotNotice")) {
        if (memHw.requires_root) {
            $("dimmSlotNotice").style.display = "flex";
            $("dimmSlotNotice").innerHTML = `
                <span style="font-size:16px;">⚡</span>
                <div>
                    <b>SMBIOS Hardware Access:</b> Run WindyDash as a systemd service (e.g. <code>sudo ./service.sh update</code>) or with superuser privileges to unlock motherboard DIMM slot layout, module serial numbers, and bus clock frequencies.
                </div>
            `;
        } else {
            $("dimmSlotNotice").style.display = "none";
        }
    }

    if ($("dimmSlotGrid")) {
        if (memHw.available && memSlots.length > 0) {
            $("dimmSlotGrid").innerHTML = memSlots.map((slot, idx) => {
                if (slot.installed) {
                    return `
                        <div class="dimm-slot-card occupied">
                            <div class="dimm-header">
                                <span class="dimm-locator">${esc(slot.slot_name || `Slot ${idx}`)}</span>
                                <span class="dimm-status-badge installed">Installed</span>
                            </div>
                            <div class="dimm-main-spec">
                                <span class="dimm-capacity">${esc(slot.size)}</span>
                                <span class="dimm-speed-tag">${esc(slot.type)} ${esc(slot.form_factor || "DIMM")}</span>
                            </div>
                            <div class="dimm-details-table">
                                <span class="label">Clock Speed</span>
                                <span class="val">${esc(slot.configured_speed || slot.speed || "N/A")}</span>
                                <span class="label">Manufacturer</span>
                                <span class="val">${esc(slot.manufacturer || "Generic / OEM")}</span>
                                <span class="label">Part Number</span>
                                <span class="val" title="${esc(slot.part_number)}">${esc(slot.part_number || "OEM Standard")}</span>
                                <span class="label">Topology</span>
                                <span class="val">${esc(slot.bank || `Channel ${idx}`)} ${slot.rank ? `(Rank ${slot.rank})` : ""}</span>
                                ${slot.voltage ? `<span class="label">Voltage</span><span class="val">${esc(slot.voltage)}</span>` : ""}
                            </div>
                            <div class="dimm-pins" title="Physical Gold Contact Edge"></div>
                        </div>
                    `;
                } else {
                    return `
                        <div class="dimm-slot-card empty-slot">
                            <div class="dimm-header">
                                <span class="dimm-locator">${esc(slot.slot_name || `Slot ${idx}`)}</span>
                                <span class="dimm-status-badge empty">Empty Slot</span>
                            </div>
                            <div class="dimm-main-spec">
                                <span class="dimm-capacity" style="color:var(--muted); font-size:18px;">Unpopulated</span>
                                <span class="dimm-speed-tag">${esc(slot.form_factor || "DIMM")}</span>
                            </div>
                            <div class="dimm-details-table">
                                <span class="label">Status</span>
                                <span class="val" style="color:var(--muted);">Available for upgrade</span>
                                <span class="label">Bank Locator</span>
                                <span class="val">${esc(slot.bank || `Slot ${idx}`)}</span>
                            </div>
                            <div class="dimm-pins"></div>
                        </div>
                    `;
                }
            }).join("");
        } else {
            $("dimmSlotGrid").innerHTML = `
                <div class="dimm-slot-card" style="grid-column: 1 / -1; padding: 20px;">
                    <div class="dimm-header">
                        <span class="dimm-locator">SYSTEM MAIN MEMORY</span>
                        <span class="dimm-status-badge installed">${fmtBytes(m.total)} ONLINE</span>
                    </div>
                    <div style="font-size:13px; color:var(--text); margin-bottom: 8px;">
                        Allocated Physical RAM: <b>${fmtBytes(m.total)}</b> (${fmtPct(m.percent)} In Use, ${fmtBytes(m.available)} Available)
                    </div>
                    <div style="font-size:11.5px; color:var(--muted);">
                        Detailed DIMM slot topology and manufacturer part numbers are probed via SMBIOS tables (<code>dmidecode --type 17</code>). Run the WindyDash system daemon with root or sudoers privileges to render per-channel DIMM modules.
                    </div>
                    <div class="dimm-pins"></div>
                </div>
            `;
        }
    }

    // Live Memory Performance Strip
    stats("memoryStats", [
        ["Total Physical", fmtBytes(m.total)],
        ["Currently In-Use", fmtBytes(m.used)],
        ["Available Memory", fmtBytes(m.available)],
        ["Free Unallocated", fmtBytes(m.free)],
        ["Cached Files", fmtBytes(m.cached_bytes)],
        ["Kernel Buffers", fmtBytes(m.buffers_bytes)],
        ["Swap In-Use", fmtBytes(m.swap_used)],
        ["Swap Free", fmtBytes(m.swap_free)]
    ]);
    if ($("memPercent")) $("memPercent").textContent = fmtPct(m.percent);

    // 1. Virtual Memory & Paging Subsystem
    if ($("memVmStats")) {
        $("memVmStats").innerHTML = [
            ["Active User Memory", fmtBytes(m.active_bytes)],
            ["Inactive Cache", fmtBytes(m.inactive_bytes)],
            ["Page Tables Overhead", fmtBytes(m.page_tables_bytes)],
            ["Shared Memory (tmpfs/shm)", fmtBytes(m.shmem_bytes)],
            ["Memory Mapped Pages", fmtBytes(m.mapped_bytes)],
            ["Swap Total Capacity", fmtBytes(m.swap_total)],
            ["Swap Saturation", fmtPct(m.swap_percent)]
        ].map(x => `<div>${esc(x[0])}</div><div>${esc(x[1])}</div>`).join("");
    }

    // 2. Kernel Caches & Slab Allocator
    if ($("memKernelStats")) {
        $("memKernelStats").innerHTML = [
            ["Total Slab Allocator", fmtBytes(m.slab_bytes)],
            ["Slab Reclaimable", fmtBytes(m.s_reclaimable_bytes)],
            ["Slab Unreclaimable", fmtBytes(m.s_unreclaim_bytes)],
            ["Kernel Buffers", fmtBytes(m.buffers_bytes)],
            ["Page Cache", fmtBytes(m.cached_bytes)],
            ["Kernel Memory Footprint", fmtBytes((m.slab_bytes || 0) + (m.page_tables_bytes || 0))]
        ].map(x => `<div>${esc(x[0])}</div><div>${esc(x[1])}</div>`).join("");
    }

    // 3. Dirty Pages & Commit Limits
    if ($("memCommitStats")) {
        const commitPct = m.commit_limit_bytes ? ((m.committed_as_bytes || 0) / m.commit_limit_bytes) * 100 : 0;
        $("memCommitStats").innerHTML = [
            ["Dirty Pages (Unwritten)", fmtBytes(m.dirty_bytes)],
            ["Writeback Queue (Flushing)", fmtBytes(m.writeback_bytes)],
            ["Committed Memory (Allocated)", fmtBytes(m.committed_as_bytes)],
            ["System Commit Limit", fmtBytes(m.commit_limit_bytes)],
            ["Commit Ratio", fmtPct(commitPct)],
            ["Free RAM Capacity", fmtBytes(m.free)]
        ].map(x => `<div>${esc(x[0])}</div><div>${esc(x[1])}</div>`).join("");
    }
    }

    // System Hero Header & Badges
    if (!pauseState.system && !allHeld) {
    const prettyOs = sysDet.pretty_name || s.os || "Linux System";
    if ($("sysIconChip")) {
        $("sysIconChip").innerHTML = getOsIconSvg(sysDet, s, 30);
        $("sysIconChip").title = prettyOs;
    }
    if ($("sysFullModel")) {
        const hwModel = sysDet.hardware_model ? ` • ${sysDet.hardware_model}` : "";
        $("sysFullModel").textContent = `${prettyOs}${hwModel}`;
    }
    if ($("sysTagDistro")) $("sysTagDistro").textContent = `${sysDet.distro_name || "Linux"} (${sysDet.id_like || "Standard"})`;
    if ($("sysTagKernel")) $("sysTagKernel").textContent = `Kernel: ${s.kernel || sysDet.kernel || "Linux"}`;
    if ($("sysTagArch")) $("sysTagArch").textContent = `${s.arch || "x86_64"} (64-bit)`;
    if ($("sysTagHardware")) $("sysTagHardware").textContent = sysDet.hardware_model || "Host Platform";
    if ($("sysTagInit")) $("sysTagInit").textContent = `Init: ${sysDet.init_system || "systemd"}`;
    if ($("sysTagTz")) $("sysTagTz").textContent = sysDet.timezone ? `TZ: ${sysDet.timezone}` : "UTC";

    stats("systemStats", [
        ["Load 1m", Number(s.load1 || 0).toFixed(2)],
        ["Load 5m", Number(s.load5 || 0).toFixed(2)],
        ["Load 15m", Number(s.load15 || 0).toFixed(2)],
        ["Active Tasks", s.process_count],
        ["Total Threads", s.thread_count],
        ["Open Files", s.open_files],
        ["C Library", sysDet.libc || "glibc"],
        ["Timezone", sysDet.timezone || "UTC"]
    ]);

    // 1. Distribution & Platform Specs
    if ($("sysDistroStats")) {
        $("sysDistroStats").innerHTML = [
            ["Distribution", sysDet.pretty_name || s.os || "Linux"],
            ["Base ID", sysDet.distro_name || "Linux"],
            ["Release Version", sysDet.distro_version || "Standard"],
            ["Version Codename", sysDet.codename || "N/A"],
            ["Distribution Family", sysDet.id_like || "Independent"],
            ["Init Daemon", sysDet.init_system || "systemd"],
            ["Python Engine", s.python || "Python 3"]
        ].map(x => `<div>${esc(x[0])}</div><div>${esc(x[1])}</div>`).join("");
    }

    // 2. Kernel & Toolchain
    if ($("sysKernelStats")) {
        $("sysKernelStats").innerHTML = [
            ["Kernel Release", s.kernel || sysDet.kernel || "Generic"],
            ["Kernel Build", sysDet.kernel_version || "Linux SMP"],
            ["CPU Architecture", s.arch || "x86_64"],
            ["C Runtime Library", sysDet.libc || "glibc"],
            ["System Hostname", s.hostname || "localhost"],
            ["Processor Model", c.model || "Generic CPU"]
        ].map(x => `<div>${esc(x[0])}</div><div>${esc(x[1])}</div>`).join("");
    }

    // 3. Hardware & Identity
    if ($("sysIdentityStats")) {
        $("sysIdentityStats").innerHTML = [
            ["Hardware Product", sysDet.hardware_model || "Standard PC"],
            ["Boot Timestamp", s.boot_time || "N/A"],
            ["Operating Uptime", s.uptime_human || "N/A"],
            ["Active Processes", `${s.process_count || 0} tasks`],
            ["System Threads", `${s.thread_count || 0} threads`],
            ["System Timezone", sysDet.timezone || "UTC"]
        ].map(x => `<div>${esc(x[0])}</div><div>${esc(x[1])}</div>`).join("");
    }
    }

    // Processes Tab update
    if (!pauseState.processes) {
        if (activeTab === "processes") {
            renderProcessTable(procList);
        }
    }

    // Peripherals Rendering: Displays, USB & Thunderbolt
    if (!pauseState.peripherals && !allHeld) {
        const periph = d.peripherals || {};
        if ($("displayList")) {
            const dps = periph.displays || [];
            $("displayList").innerHTML = dps.length
                ? dps.map(dp => `
                    <div class="sensor-row">
                        <div><b>${esc(dp.connector)}</b><small>Primary: ${esc(dp.resolution)}</small></div>
                        <span class="badge">${(dp.available_modes || []).length} modes</span>
                    </div>
                `).join("")
                : '<div class="empty">No external displays connected.</div>';
        }
        if ($("usbList")) {
            const usbs = periph.usb || [];
            const tbs = periph.thunderbolt || [];
            let html = "";
            if (usbs.length) {
                html += usbs.map(u => `
                    <div class="sensor-row"><div><b>${esc(u)}</b></div><span class="badge">USB</span></div>
                `).join("");
            }
            if (tbs.length) {
                html += tbs.map(t => `
                    <div class="sensor-row"><div><b>⚡ ${esc(t.device)}</b></div><span class="badge" style="color:var(--accent);">${t.authorized ? "Authorized" : "Unauthorized"}</span></div>
                `).join("");
            }
            $("usbList").innerHTML = html || '<div class="empty">No USB or Thunderbolt devices found.</div>';
        }
    }

    if (!pauseState.net) renderInterfaces(n.interfaces);
    if (!pauseState.disk) {
        renderPhysicalDisks(d.physical_disks, d.filesystems);
        renderDisks(d.filesystems);
    }
    if (!pauseState.sensors) renderSensors(d.sensors);
    if (!allHeld) {
        if (!pauseState.gpu) renderGpu(d.gpu);
        if (!pauseState.battery) renderBattery(d.battery);
    }

    refreshActiveTabCharts();
}

// --- Active Network Target Cards with Latency Badges ---
function updateNetworkTargets(d) {
    const grid = $("targetGrid");
    if (!grid) return;
    if (!d.results || d.results.length === 0) {
        grid.innerHTML = '<div class="empty">No probe targets configured in SQLite vault.</div>';
        return;
    }
    grid.innerHTML = d.results.map(t => {
        const statusClass = t.success ? 'status-up' : 'status-down';
        let latencyBadgeClass = 'latency-slow';
        if (t.latency_ms !== null) {
            if (t.latency_ms < 35) latencyBadgeClass = 'latency-fast';
            else if (t.latency_ms < 100) latencyBadgeClass = 'latency-good';
            else if (t.latency_ms < 250) latencyBadgeClass = 'latency-warn';
        }
        const latencyText = t.latency_ms !== null ? `${t.latency_ms} ms` : 'Down';
        return `
        <div class="target-card">
            <div class="target-header">
                <span class="target-name">${esc(t.name)}</span>
                <div>
                    <span class="target-method">${esc(t.method)}</span>
                    <button onclick="deleteTarget('${t.id}')" style="background:none; border:none; color:var(--danger); cursor:pointer; margin-left:8px; font-weight:bold;" title="Delete Monitor">✕</button>
                </div>
            </div>
            <div class="target-status">
                <div><span class="status-indicator ${statusClass}"></span> ${esc(t.message)}</div>
                <span class="latency-badge ${latencyBadgeClass}">${latencyText}</span>
            </div>
        </div>`;
    }).join("");
}

// --- Enhanced Interface Cards with State & MTU ---
function renderInterfaces(x) {
    const el = $("interfaces");
    if (!el) return;
    el.innerHTML = Object.entries(x || {}).map(([k, v]) => {
        const isUp = (v.state || "up").toLowerCase() === "up";
        const isLoopback = k === "lo" || v.address === "127.0.0.1";
        
        let stateLabel = isUp ? "ONLINE" : "OFFLINE";
        let stateColor = isUp ? "var(--accent2)" : "var(--danger)";
        
        if (isLoopback) {
            stateLabel = "LOOPBACK";
            stateColor = "var(--accent)";
        }

        const ipDisplay = v.address || (isLoopback ? "127.0.0.1" : "No IP Assigned");

        return `
        <div class="interface-row">
            <div>
                <b>${esc(k)}</b>
                <span class="badge" style="margin-left:6px; color:${stateColor}; border-color:${stateColor};">${stateLabel}</span>
                <small>${esc(ipDisplay)} • MTU ${esc(v.mtu || "1500")}</small>
            </div>
            <span style="text-align:right;">
                <span style="color:var(--accent2);">↓ ${fmtRate(v.rx_bytes_per_sec || 0)}</span><br>
                <span style="color:var(--warn);">↑ ${fmtRate(v.tx_bytes_per_sec || 0)}</span>
            </span>
        </div>`;
    }).join("") || '<div class="empty">No active interfaces.</div>';
}

// --- Physical Storage & NVMe Controller Architecture ---
function renderPhysicalDisks(disks, filesystems) {
    const list = disks || [];
    const fsList = filesystems || [];

    // Map mountpoints to filesystems for fast lookup
    const fsMap = {};
    fsList.forEach(f => {
        if (f.device) fsMap[f.device] = f;
        if (f.mountpoint) fsMap[f.mountpoint] = f;
    });

    // 1. Storage Hero Card
    if ($("storageFullModel")) {
        if (list.length > 0) {
            const first = list[0];
            const others = list.length > 1 ? ` (+${list.length - 1} more)` : "";
            $("storageFullModel").textContent = `${first.model || first.name}${others}`;
        } else {
            $("storageFullModel").textContent = "Standard Storage Subsystem";
        }
    }

    if ($("storageTagCapacity")) {
        const totalBytes = list.reduce((acc, d) => acc + (d.size_bytes || 0), 0);
        $("storageTagCapacity").textContent = totalBytes > 0 ? `${fmtBytes(totalBytes)} Total` : "Capacity Scan";
    }

    if ($("storageTagDisks")) {
        $("storageTagDisks").textContent = `${list.length} ${list.length === 1 ? "Physical Drive" : "Physical Drives"}`;
    }

    if ($("storageTagMedia")) {
        const hasNvme = list.some(d => d.is_nvme);
        const hasSsd = list.some(d => d.is_ssd);
        $("storageTagMedia").textContent = hasNvme ? "NVMe Solid State" : (hasSsd ? "SATA Solid State" : "Standard Block Storage");
    }

    if ($("storageTagBus")) {
        const pcie = list.find(d => d.pcie_link);
        $("storageTagBus").textContent = pcie ? pcie.pcie_link : (list[0] ? `${list[0].transport} Interface` : "System Bus");
    }

    if ($("storageTagTemp")) {
        const withTemp = list.find(d => d.temp_c !== null && d.temp_c !== undefined);
        if (withTemp) {
            $("storageTagTemp").textContent = `${withTemp.temp_c.toFixed(1)} °C Controller`;
        } else {
            $("storageTagTemp").textContent = "Thermals Normal";
        }
    }

    if ($("storageTagPartitions")) {
        const totalParts = list.reduce((acc, d) => acc + (d.partitions ? d.partitions.length : 0), 0);
        $("storageTagPartitions").textContent = `${totalParts} Partitions`;
    }

    if ($("physicalDiskCountBadge")) {
        $("physicalDiskCountBadge").textContent = `${list.length} ${list.length === 1 ? "Block Device" : "Block Devices"}`;
    }

    // 2. Drive Cards Grid
    const grid = $("physicalDiskGrid");
    if (!grid) return;
    if (list.length === 0) {
        grid.innerHTML = '<div class="empty">No physical block devices detected.</div>';
        return;
    }

    grid.innerHTML = list.map(d => {
        let cardTypeClass = "hdd-card";
        let mediaTag = "HDD";
        if (d.is_nvme) {
            cardTypeClass = "nvme-card";
            mediaTag = "NVMe PCIe SSD";
        } else if (d.is_ssd) {
            cardTypeClass = "sata-ssd-card";
            mediaTag = "SATA SSD";
        }

        let tempBadgeHtml = "";
        if (d.temp_c !== null && d.temp_c !== undefined) {
            let tempClass = "drive-temp-cool";
            if (d.temp_c >= 70) tempClass = "drive-temp-hot";
            else if (d.temp_c >= 55) tempClass = "drive-temp-warm";
            tempBadgeHtml = `<span class="drive-temp-badge ${tempClass}" title="Controller Thermals">${d.temp_c.toFixed(1)} °C</span>`;
        }

        const parts = d.partitions || [];
        const partChips = parts.map(p => {
            const hasMount = Boolean(p.mountpoint);
            const label = hasMount ? `${esc(p.name)} [${esc(p.mountpoint)}]` : esc(p.name);
            const sizeStr = p.size_bytes ? ` (${fmtBytes(p.size_bytes)})` : "";
            return `<span class="partition-chip ${hasMount ? 'has-mount' : ''}" title="${esc(p.path)} ${sizeStr}">${label}</span>`;
        }).join("");

        return `
            <div class="drive-card ${cardTypeClass}">
                <div class="drive-card-header">
                    <span class="drive-path-label">${esc(d.path)}</span>
                    <div class="drive-badge-wrap">
                        <span class="badge" style="color:var(--accent); font-weight:800;">${esc(mediaTag)}</span>
                        ${tempBadgeHtml}
                    </div>
                </div>
                <div class="drive-model-name">${esc(d.model || "Unknown Drive Model")}</div>
                <div class="drive-media-desc">${esc(d.media_type || "Block Device")} • ${fmtBytes(d.size_bytes)}</div>
                
                <div class="drive-specs-grid">
                    <span class="label">Physical Capacity</span>
                    <span class="val">${fmtBytes(d.size_bytes)}</span>
                    <span class="label">Transport Bus</span>
                    <span class="val">${esc(d.transport)} ${d.pcie_link ? `(${esc(d.pcie_link)})` : ''}</span>
                    <span class="label">Firmware Revision</span>
                    <span class="val">${esc(d.firmware || "OEM Standard")}</span>
                    <span class="label">Serial Number</span>
                    <span class="val" title="${esc(d.serial)}">${esc(d.serial || "Not Specified")}</span>
                    <span class="label">Solid State (SSD)</span>
                    <span class="val" style="color:${d.is_ssd ? 'var(--accent2)' : 'var(--text)'};">${d.is_ssd ? 'Yes (Flash Media)' : 'No (Rotational Platter)'}</span>
                </div>

                ${parts.length > 0 ? `
                    <div class="drive-partitions-title">Partition Table (${parts.length})</div>
                    <div class="partition-chips">${partChips}</div>
                ` : ''}
            </div>
        `;
    }).join("");
}

// --- Enhanced Disks with Visual Capacity Fill Bars (Excludes virtual loop/snap devices) ---
function renderDisks(x) {
    const el = $("filesystems");
    if (!el) return;
    const realDisks = (x || []).filter(v => {
        const dev = (v.device || "").toLowerCase();
        const fstype = (v.fstype || "").toLowerCase();
        const mp = (v.mountpoint || "").toLowerCase();
        return !dev.startsWith("/dev/loop") && 
               !dev.startsWith("loop") && 
               fstype !== "squashfs" && 
               !mp.startsWith("/snap");
    });

    el.innerHTML = realDisks.map(v => {
        const pct = v.percent || 0;
        let barColor = "var(--accent2)";
        if (pct >= 85) barColor = "var(--danger)";
        else if (pct >= 70) barColor = "var(--warn)";

        return `
        <div class="disk-row">
            <div>
                <b>${esc(v.mountpoint)}</b>
                <small>${esc(v.device || "")} (${esc(v.fstype || "fs")})</small>
            </div>
            <span style="text-align:right;">
                <b>${fmtPct(v.percent)}</b><br>
                <small>${fmtBytes(v.used)} / ${fmtBytes(v.total)}</small>
            </span>
            <div class="disk-progress-bar">
                <div class="disk-progress-fill" style="width: ${Math.min(pct, 100)}%; background: ${barColor};"></div>
            </div>
        </div>`;
    }).join("") || '<div class="empty">No physical filesystems reported.</div>';
}

function renderSensors(x) {
    let t = {}, f = {}, v = {}, o = {};
    Object.entries(x || {}).forEach(([k, z]) => {
        if (z.type === "temperature") t[k] = z;
        else if (z.type === "fan") f[k] = z;
        else if (z.type === "voltage") v[k] = z;
        else o[k] = z;
    });
    rows("temperatures", t);
    rows("fans", f);
    rows("voltages", v);
    rows("otherSensors", o);
}

function renderBattery(b) {
    const el = $("batteryContent");
    if (!el) return;
    if (!b || !b.length) {
        el.innerHTML = '<article class="panel"><div class="empty">No battery detected on this host.</div></article>';
        return;
    }
    el.innerHTML = b.map(x => `
        <article class="panel">
            <div class="panel-title"><h2>Battery (${esc(x.name)})</h2><span>${esc(x.status)} • ${x.power_rate_w} W</span></div>
            <div class="sensor-list">
                <div class="sensor-row"><div>Health (Capacity)</div><span class="value">${x.health_capacity ?? "—"}%</span></div>
                <div class="sensor-row"><div>Charge Level</div><span class="value">${x.percentage}%</span></div>
                <div class="sensor-row"><div>Charge Cycles</div><span class="value">${x.cycles ?? "—"}</span></div>
                <div class="sensor-row"><div>Energy Design</div><span class="value">${x.energy_design_wh ?? "—"} Wh</span></div>
                <div class="sensor-row"><div>Energy Full</div><span class="value">${x.energy_full_wh ?? "—"} Wh</span></div>
                <div class="sensor-row"><div>Energy Remaining</div><span class="value">${x.energy_now_wh ?? "—"} Wh</span></div>
                <div class="sensor-row"><div>Terminal Voltage</div><span class="value">+${x.voltage_v ?? "—"} V</span></div>
            </div>
        </article>
    `).join("");
}

function renderGpu(g) {
    const el = $("gpuContent");
    if (!el) return;
    if (!g || !g.length) {
        el.innerHTML = '<article class="panel"><div class="empty">No dedicated GPU detected.</div></article>';
        return;
    }
    el.innerHTML = g.map(x => `
        <article class="panel">
            <div class="panel-title"><h2>${esc(x.name)}</h2><span>${x.temperature_c} °C • ${x.power_watts} W</span></div>
            <div class="sensor-list">
                <div class="sensor-row"><div>Driver Version</div><span class="value">${esc(x.driver_version)}</span></div>
                <div class="sensor-row"><div>vBIOS Version</div><span class="value">${esc(x.vbios)}</span></div>
                <div class="sensor-row"><div>PCI Bus ID</div><span class="value">${esc(x.pci_bus)}</span></div>
                <div class="sensor-row"><div>Graphics Clock</div><span class="value">${x.clock_core_mhz} MHz</span></div>
                <div class="sensor-row"><div>Memory Clock</div><span class="value">${x.clock_mem_mhz} MHz</span></div>
                <div class="sensor-row"><div>Encoder / Decoder</div><span class="value">${x.encoder_utilization}% / ${x.decoder_utilization}%</span></div>
                <div class="sensor-row"><div>VRAM Allocation</div><span class="value">${x.memory_used_mb} MB / ${x.memory_total_mb} MB</span></div>
            </div>
        </article>
    `).join("");
}

// --- WebSocket Connection & Lifecycle ---
function connect() {
    clearTimeout(retryTimer);
    ws = new WebSocket(`${protocol}${host}/ws?token=${encodeURIComponent(authToken)}`);

    ws.onopen = () => {
        const el = $("daemonStatus");
        if (el) {
            el.className = "status connected";
        }
        if ($("daemonStatusText")) $("daemonStatusText").textContent = "Connected";
        syncHoldsToBackend();
    };

    ws.onclose = (e) => {
        const el = $("daemonStatus");
        if (el) {
            el.className = "status disconnected";
        }
        if ($("daemonStatusText")) $("daemonStatusText").textContent = "Sleeping";

        if (e.code === 1008) {
            localStorage.removeItem("dash_token");
            sessionStorage.removeItem("dash_token");
            authToken = "";
            showAuthModal(false, "Session rejected or expired. Please authenticate.");
            return;
        }
        retryTimer = setTimeout(connect, 3000);
    };

    ws.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            if (data.type === "hardware") {
                updateHardware(data);
            } else if (data.type === "network_targets") {
                updateNetworkTargets(data);
            }
        } catch (err) {
            console.error("Failed to parse websocket data:", err);
        }
    };

    ws.onerror = () => ws.close();
}

// --- Vintage CRT Authentication Controller ---
function showAuthModal(setupMode = false, message = "") {
    isSetupMode = setupMode;
    const overlay = $("authOverlay");
    const modalTitle = $("authModalTitle");
    const modeBadge = $("authModeBadge");
    const subtitle = $("authSubtitle");
    const submitText = $("authSubmitText");
    const note = $("authVaultNote");
    const alertBox = $("authAlert");

    if (alertBox) {
        if (message) {
            alertBox.className = "auth-alert error";
            alertBox.innerHTML = `<span>[ ! ]</span> <span>${esc(message)}</span>`;
            alertBox.style.display = "flex";
        } else {
            alertBox.style.display = "none";
        }
    }

    if (setupMode) {
        if (modalTitle) modalTitle.textContent = "SECURITY TERMINAL // FIRST-TIME SETUP";
        if (modeBadge) modeBadge.textContent = "INITIALIZE MASTER OPERATOR";
        if (subtitle) subtitle.textContent = "CREATE MASTER ADMINISTRATOR ACCOUNT FOR SQLITE VAULT";
        if (submitText) submitText.textContent = "INITIALIZE MASTER ACCOUNT";
        if (note) note.textContent = "BOOTSTRAPPING SQLITE CREDENTIAL VAULT";
    } else {
        if (modalTitle) modalTitle.textContent = "SECURITY TERMINAL // ACCESS GATEWAY";
        if (modeBadge) modeBadge.textContent = "AUTHENTICATION REQUIRED";
        if (subtitle) subtitle.textContent = "VERIFYING OPERATOR AUTHORIZATION TO RETRIEVE TELEMETRY";
        if (submitText) submitText.textContent = "LOG IN OPERATOR";
        if (note) note.textContent = "SQLITE MEMORY-HARD SCRYPT ENCRYPTION";
    }

    if (overlay) overlay.style.display = "flex";
    const userInp = $("authUsername");
    if (userInp) {
        if (!userInp.value && currentOperator) userInp.value = currentOperator;
        userInp.focus();
    }
}

function hideAuthModal() {
    const overlay = $("authOverlay");
    if (overlay) overlay.style.display = "none";
}

function updateOperatorBadge(username) {
    currentOperator = username || "Operator";
    const badge = $("userBadgeArea");
    const nameEl = $("operatorName");
    if (badge && nameEl) {
        nameEl.textContent = currentOperator.toUpperCase();
        badge.style.display = "inline-flex";
    }
}

async function checkAuthStatus() {
    try {
        const res = await fetch("/api/auth/status", {
            headers: { "X-Auth-Token": authToken }
        });
        const data = await res.json();

        if (!data.has_users) {
            // First run: No users in SQLite database
            showAuthModal(true);
            return;
        }

        if (data.authenticated) {
            hideAuthModal();
            updateOperatorBadge(data.username);
            connect();
        } else {
            showAuthModal(false);
        }
    } catch (e) {
        console.error("Auth status error:", e);
        connect();
    }
}

function initAuthSystem() {
    const form = $("authForm");
    const modal = $("authModalCard");
    const alertBox = $("authAlert");
    const submitBtn = $("authSubmitBtn");
    const submitText = $("authSubmitText");
    const logoutBtn = $("logoutBtn");

    if (logoutBtn) {
        logoutBtn.onclick = async () => {
            try {
                await fetch("/api/auth/logout", {
                    method: "POST",
                    headers: { "X-Auth-Token": authToken }
                });
            } catch (_) {}
            localStorage.removeItem("dash_token");
            sessionStorage.removeItem("dash_token");
            localStorage.removeItem("dash_operator");
            sessionStorage.removeItem("dash_operator");
            authToken = "";
            currentOperator = "";
            if (ws) ws.close();
            const badge = $("userBadgeArea");
            if (badge) badge.style.display = "none";
            showAuthModal(false, "Operator session terminated.");
        };
    }

    if (form) {
        form.onsubmit = async (e) => {
            e.preventDefault();
            const userInp = $("authUsername");
            const passInp = $("authPassword");
            const username = userInp ? userInp.value.trim() : "";
            const password = passInp ? passInp.value : "";

            if (!username || !password) return;

            const endpoint = isSetupMode ? "/api/auth/setup" : "/api/auth/login";
            const originalText = submitText ? submitText.textContent : "SUBMIT";
            if (submitText) submitText.textContent = "AUTHENTICATING...";
            if (submitBtn) submitBtn.disabled = true;

            try {
                const res = await fetch(endpoint, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ username, password })
                });

                const data = await res.json();
                if (!res.ok) {
                    throw new Error(data.detail || "Authentication rejected");
                }

                // Authentication succeeded
                authToken = data.token;
                currentOperator = data.username;
                localStorage.setItem("dash_token", authToken);
                localStorage.setItem("dash_operator", currentOperator);

                if (alertBox) {
                    alertBox.className = "auth-alert success";
                    alertBox.innerHTML = `<span>[ ✔ ]</span> <span>ACCESS GRANTED // INITIALIZING TELEMETRY...</span>`;
                    alertBox.style.display = "flex";
                }

                setTimeout(() => {
                    hideAuthModal();
                    updateOperatorBadge(currentOperator);
                    passInp.value = "";
                    connect();
                }, 350);

            } catch (err) {
                if (modal) {
                    modal.classList.add("shake");
                    setTimeout(() => modal.classList.remove("shake"), 400);
                }
                if (alertBox) {
                    alertBox.className = "auth-alert error";
                    alertBox.innerHTML = `<span>[ ! ]</span> <span>${esc(err.message || "Invalid operator credentials")}</span>`;
                    alertBox.style.display = "flex";
                }
                if (passInp) {
                    passInp.value = "";
                    passInp.focus();
                }
            } finally {
                if (submitText) submitText.textContent = originalText;
                if (submitBtn) submitBtn.disabled = false;
            }
        };
    }

    checkAuthStatus();
}

initCharts();
initAuthSystem();

// --- Device Status & Target Management ---
async function fetchDeviceStatus() {
    try {
        const res = await fetch("/api/device-status", {
            method: "GET",
            headers: {
                "Content-Type": "application/json",
                "X-Auth-Token": authToken
            }
        });
        if (!res.ok) throw new Error("Status fetch error");
        const data = await res.json();
        const grid = $("deviceStatusGrid");
        if (grid) {
            grid.innerHTML = `
                <div class="stat"><label>Hostname</label><b>${esc(data.hostname)}</b></div>
                <div class="stat"><label>Local IP</label><b>${esc(data.local_ip)}</b></div>
                <div class="stat"><label>Gateway</label><b>${esc(data.gateway)}</b></div>
                <div class="stat"><label>Interface</label><b>${esc(data.interface)}</b></div>
                <div class="stat"><label>DNS Servers</label><b>${esc(data.dns)}</b></div>
                <div class="stat"><label>Public IP</label><b>${esc(data.public_ip)}</b></div>
            `;
        }
        if (data.local_ip && data.local_ip !== "Unknown" && $("discoverySubnet")) {
            const parts = data.local_ip.split(".");
            if (parts.length === 4) {
                $("discoverySubnet").value = `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
            }
        }
    } catch (e) {
        if ($("deviceStatusGrid")) {
            $("deviceStatusGrid").innerHTML = `<div class="empty">Failed to load device network topology.</div>`;
        }
    }
}
fetchDeviceStatus();

// Recheck All Targets Button
if ($("btnRecheckAll")) {
    $("btnRecheckAll").onclick = async () => {
        const btn = $("btnRecheckAll");
        btn.textContent = "Probing…";
        btn.disabled = true;
        try {
            await fetch("/api/targets/recheck", {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Auth-Token": authToken }
            });
        } catch (err) {
            console.error("Recheck error:", err);
        } finally {
            setTimeout(() => {
                btn.textContent = "↻ Recheck Now";
                btn.disabled = false;
            }, 1000);
        }
    };
}

const modal = $("targetModal");
const tMethod = $("tMethod");
const tPortContainer = $("tPortContainer");

if ($("openTargetModalBtn") && modal) $("openTargetModalBtn").onclick = () => modal.showModal();
if ($("closeTargetModalBtn") && modal) $("closeTargetModalBtn").onclick = () => modal.close();
if ($("cancelTargetModalBtn") && modal) $("cancelTargetModalBtn").onclick = () => modal.close();

if (tMethod && tPortContainer) {
    tMethod.onchange = () => {
        tPortContainer.style.display = tMethod.value === "tcp" ? "block" : "none";
    };
}

if ($("targetForm")) {
    $("targetForm").onsubmit = async (e) => {
        e.preventDefault();
        const payload = {
            name: $("tName").value,
            host: $("tHost").value,
            method: tMethod.value,
            port: tMethod.value === "tcp" ? parseInt($("tPort").value) : null
        };

        try {
            const res = await fetch("/api/targets", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-Auth-Token": authToken
                },
                body: JSON.stringify(payload)
            });
            if (!res.ok) throw new Error("Failed to add target");
            if (modal) modal.close();
            $("targetForm").reset();
            if (tPortContainer) tPortContainer.style.display = "none";
        } catch (err) {
            alert("Target error: " + err.message);
        }
    };
}

window.deleteTarget = async function(id) {
    if (!confirm("Remove this monitor?")) return;
    try {
        const res = await fetch(`/api/targets/${id}`, {
            method: "DELETE",
            headers: {
                "X-Auth-Token": authToken
            }
        });
        if (!res.ok) throw new Error("Delete failed");
    } catch (err) {
        alert("Target error: " + err.message);
    }
};

// --- Diagnostics NDJSON Streaming Engine ---
function animateDiagnosticsEntrance() {
    document.querySelectorAll("#diagnostics .diagnostic-card").forEach((card, idx) => {
        card.animate(
            [
                { opacity: 0, transform: "translateY(14px) scale(0.985)" },
                { opacity: 1, transform: "translateY(0) scale(1)" }
            ],
            {
                duration: 320,
                delay: idx * 55,
                easing: "cubic-bezier(0.22, 1, 0.36, 1)",
                fill: "backwards"
            }
        );
    });
}

function pulseDiagState(stateEl) {
    if (!stateEl || !stateEl.animate) return;
    stateEl.animate(
        [
            { transform: "scale(1)" },
            { transform: "scale(1.12)" },
            { transform: "scale(1)" }
        ],
        { duration: 220, easing: "ease-out" }
    );
}

async function consumeStream(url, payload, outputEl, stateEl = null, signal = null) {
    const card = outputEl ? outputEl.closest(".diagnostic-card") : null;
    if (card) {
        card.classList.remove("diag-done", "diag-error");
        card.classList.add("diag-running");
    }
    outputEl.textContent = "Initiating probe stream...\n";
    if (stateEl) stateEl.textContent = "Running…";
    try {
        const res = await fetch(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Auth-Token": authToken
            },
            body: JSON.stringify(payload),
            signal
        });

        if (!res.ok) {
            outputEl.textContent += `\nHTTP Error: ${res.status}`;
            if (stateEl) stateEl.textContent = "Failed";
            if (card) {
                card.classList.remove("diag-running");
                card.classList.add("diag-error");
            }
            return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            let lines = buffer.split("\n");
            buffer = lines.pop();

            for (let line of lines) {
                if (!line.trim()) continue;
                try {
                    let data = JSON.parse(line);
                    if (data.type === "line") outputEl.textContent += data.text + "\n";
                    if (data.type === "host") {
                        outputEl.textContent += `[UP] Host Discovered: ${data.ip}\n`;
                        pulseDiagState(stateEl);
                    }
                    if (data.type === "dns_record") {
                        outputEl.textContent += `${data.text}\n`;
                        pulseDiagState(stateEl);
                    }
                    if (data.type === "port_result") {
                        outputEl.textContent += `[${data.open ? 'OPEN' : 'CLOSED'}] ${data.text}\n`;
                        if (data.open) pulseDiagState(stateEl);
                    }
                    if (data.type === "error") {
                        outputEl.textContent += `\n[Error] ${data.text}\n`;
                        if (card) {
                            card.classList.remove("diag-running");
                            card.classList.add("diag-error");
                        }
                    }
                    if (data.type === "done") {
                        outputEl.textContent += "\n--- Completed ---\n";
                        if (stateEl) stateEl.textContent = "Completed";
                        if (card) {
                            card.classList.remove("diag-running");
                            card.classList.add("diag-done");
                            card.animate(
                                [{ transform: "scale(1)" }, { transform: "scale(1.01)" }, { transform: "scale(1)" }],
                                { duration: 280, easing: "ease-out" }
                            );
                        }
                    }
                    outputEl.scrollTop = outputEl.scrollHeight;
                } catch (e) {
                    console.error("Parse error", line);
                }
            }
        }
    } catch (e) {
        if (card) card.classList.remove("diag-running");
        if (e.name === "AbortError") {
            outputEl.textContent += "\n--- Stopped ---\n";
            if (stateEl) stateEl.textContent = "Stopped";
        } else {
            outputEl.textContent += `\n[Fatal Error] ${e.message}`;
            if (stateEl) stateEl.textContent = "Error";
            if (card) {
                card.classList.add("diag-error");
                card.animate(
                    [
                        { transform: "translateX(0)" },
                        { transform: "translateX(-5px)" },
                        { transform: "translateX(5px)" },
                        { transform: "translateX(0)" }
                    ],
                    { duration: 260, easing: "ease-in-out" }
                );
            }
        }
    } finally {
        if (card) card.classList.remove("diag-running");
    }
}

// 1. Traceroute Button
if ($("btnTrace")) {
    $("btnTrace").onclick = () => {
        const host = $("traceHost").value;
        if (!host) return alert("Please enter a target host or IP.");
        consumeStream("/api/traceroute", { host }, $("traceOutput"), $("traceState"));
    };
}

// 2. Subnet Discovery Button
let discoveryAbortController = null;
if ($("btnDiscovery")) {
    $("btnDiscovery").onclick = () => {
        const subnet = $("discoverySubnet").value;
        if (!subnet) return alert("Please enter a valid CIDR subnet (e.g. 192.168.0.0/16).");
        if (discoveryAbortController) discoveryAbortController.abort();
        discoveryAbortController = new AbortController();
        $("btnDiscovery").disabled = true;
        if ($("btnStopDiscovery")) $("btnStopDiscovery").style.display = "";
        consumeStream("/api/discovery", { subnet }, $("discoveryOutput"), $("discoveryState"), discoveryAbortController.signal)
            .finally(() => {
                discoveryAbortController = null;
                $("btnDiscovery").disabled = false;
                if ($("btnStopDiscovery")) $("btnStopDiscovery").style.display = "none";
            });
    };
}
if ($("btnStopDiscovery")) {
    $("btnStopDiscovery").onclick = () => {
        if (discoveryAbortController) discoveryAbortController.abort();
    };
}

// 3. DNS Resolver Button (NEW)
if ($("btnDns")) {
    $("btnDns").onclick = () => {
        const domain = $("dnsDomain").value;
        if (!domain) return alert("Please enter a domain or IP address.");
        consumeStream("/api/dns", { domain }, $("dnsOutput"), $("dnsState"));
    };
}

// 4. TCP Port Scanner & Checker Button
let portAbortController = null;
if ($("portScanMode")) {
    $("portScanMode").onchange = (e) => {
        if ($("portNum")) {
            $("portNum").style.display = e.target.value === "custom" ? "" : "none";
        }
    };
}
if ($("btnPortCheck")) {
    $("btnPortCheck").onclick = () => {
        const host = $("portHost").value;
        const mode = $("portScanMode") ? $("portScanMode").value : "custom";
        const ports = mode === "custom" ? $("portNum").value.trim() : mode;
        if (!host) return alert("Please provide a target host or IP.");
        if (mode === "custom" && !ports) return alert("Please enter a port or range (e.g. 443, 80-443, 22,80,443).");
        if (portAbortController) portAbortController.abort();
        portAbortController = new AbortController();
        $("btnPortCheck").disabled = true;
        if ($("btnStopPortCheck")) $("btnStopPortCheck").style.display = "";
        consumeStream("/api/portcheck", { host, ports }, $("portOutput"), $("portState"), portAbortController.signal)
            .finally(() => {
                portAbortController = null;
                $("btnPortCheck").disabled = false;
                if ($("btnStopPortCheck")) $("btnStopPortCheck").style.display = "none";
            });
    };
}
if ($("btnStopPortCheck")) {
    $("btnStopPortCheck").onclick = () => {
        if (portAbortController) portAbortController.abort();
    };
}

// 5. Bandwidth Speedtest Button
if ($("btnSpeedtest")) {
    $("btnSpeedtest").onclick = async () => {
        const out = $("speedtestOutput");
        const btn = $("btnSpeedtest");
        const stateEl = $("speedState");

        $("stPing").textContent = "—";
        $("stDown").textContent = "—";
        $("stUp").textContent = "—";
        out.textContent = "Initiating benchmark...\n";
        btn.disabled = true;
        if (stateEl) stateEl.textContent = "Benchmarking…";

        try {
            const res = await fetch("/api/speedtest", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-Auth-Token": authToken
                }
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);

            const reader = res.body.getReader();
            const decoder = new TextDecoder("utf-8");
            let buffer = "";

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                let lines = buffer.split("\n");
                buffer = lines.pop();

                for (let line of lines) {
                    if (!line.trim()) continue;
                    try {
                        let data = JSON.parse(line);
                        if (data.type === "line" || data.type === "result" || data.type === "ping" || data.type === "done") {
                            if (data.text) out.textContent += data.text + "\n";
                        }
                        if (data.type === "error") out.textContent += `[Error] ${data.text}\n`;
                        if (data.type === "ping") $("stPing").textContent = `${data.ping_ms.toFixed(1)} ms`;
                        if (data.type === "progress" || data.type === "result") {
                            if (data.dir === "down") $("stDown").textContent = `${data.mbps.toFixed(1)} Mbps`;
                            if (data.dir === "up") $("stUp").textContent = `${data.mbps.toFixed(1)} Mbps`;
                        }
                        if (data.type === "done" && stateEl) stateEl.textContent = "Completed";
                        out.scrollTop = out.scrollHeight;
                    } catch (e) {
                        console.error("Speedtest parse error", line);
                    }
                }
            }
        } catch (e) {
            out.textContent += `\n[Fatal] ${e.message}\n`;
            if (stateEl) stateEl.textContent = "Failed";
        } finally {
            btn.disabled = false;
        }
    };
}
