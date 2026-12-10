/**
 * ============================================================================
 * Bridge Health Monitor — Main Application Script (Vanilla JS)
 * ============================================================================
 * Sections:
 *   1. CONFIG            - Editable constants at the top
 *   2. STORAGE           - localStorage persistence helpers
 *   3. STATUS LOGIC      - Single editable health-score comparison function
 *   4. DEMO GENERATOR    - Realistic simulated ESP32 + MPU6050 telemetry
 *   5. DATA LAYER        - ESP32 polling, offline detection & Open-Meteo weather
 *   6. ALERTS & AUDIO    - Event log, critical flash & Web Audio API beep
 *   7. CHARTS            - Chart.js score-vs-time (with zones) & 3-axis accel
 *   8. UI RENDERING      - DOM updates, IST clock, stats, theme & CSV export
 *   9. INITIALIZATION    - Bootstrapping & event listeners
 * ============================================================================
 */

"use strict";

/* ==========================================================================
   1. CONFIG — Edit these constants to match your hardware & location
   ========================================================================== */
const CONFIG = {
  ESP32_URL: "https://bridge-health-monitor-f60a5-default-rtdb.asia-southeast1.firebasedatabase.app/bridge1.json",
  POLL_INTERVAL_MS: 2000,         // Poll ESP32 every 2 seconds
  OFFLINE_TIMEOUT_MS: 10000,      // Mark OFFLINE if no data for 10 seconds
  BRIDGE_NAME: "Bridge 1",

  DEFAULT_THRESHOLD: 100,         // Reconstruction error threshold (THRESH = 100)
  WARNING_RATIO: 0.7,             // Score >= 70% of threshold = WARNING; > threshold = CRITICAL

  WEATHER_LAT: 20.2961,           // Bhubaneswar, Odisha, India
  WEATHER_LON: 85.8245,
  WEATHER_REFRESH_MS: 10 * 60 * 1000, // Refresh weather every 10 minutes

  HISTORY_RETENTION_MS: 24 * 60 * 60 * 1000, // Keep 24 hours of readings
  ACCEL_WINDOW_MS: 60 * 1000,     // 60-second window for live 3-axis chart
  MAX_EVENT_LOG: 100,             // Maximum stored alert/event entries
  ALERT_API_URL: "/api/alert",    // Vercel serverless endpoint for anomaly emails
  ALERT_EMAIL_COOLDOWN_MS: 5 * 60 * 1000, // Min 5 minutes between alert emails

  STORAGE_KEYS: {
    HISTORY: "bhm_history_v1",
    EVENTS: "bhm_events_v1",
    THEME: "bhm_theme_v1",
    MUTED: "bhm_muted_v1",
    ESP32_URL: "bhm_esp32_url_v1",
    DEMO_MODE: "bhm_demo_mode_v1"
  }
};

/* ==========================================================================
   Application State
   ========================================================================== */
const state = {
  esp32Url: CONFIG.ESP32_URL,
  theme: "dark",
  muted: false,
  selectedRange: "5m",            // "5m" | "1h" | "24h"
  history: [],                    // Array of normalized reading objects
  accelBuffer: [],                // Rolling ~60s buffer for 3-axis chart
  events: [],                     // Alert/event log entries (newest first)
  lastReading: null,
  prevReading: null,
  lastPacketAt: null,             // Timestamp (ms) of last valid packet
  lastSampleSig: null,            // Tracks "windows|uptime" to detect stale Firebase snapshots
  isOnline: false,
  pollTimerId: null,
  offlineTimerId: null,
  weatherTimerId: null,
  lastAlertEmailAt: 0
};

/* ==========================================================================
   2. STORAGE — Safe localStorage helpers
   ========================================================================== */
const Storage = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },

  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore quota or private-browsing storage errors
    }
  },

  loadHistory() {
    const saved = this.get(CONFIG.STORAGE_KEYS.HISTORY, []);
    if (!Array.isArray(saved)) return [];
    const cutoff = Date.now() - CONFIG.HISTORY_RETENTION_MS;
    return saved.filter((item) => item && typeof item.ts === "number" && item.ts >= cutoff);
  },

  saveHistory(history) {
    // Cap stored points to ~4500 entries (~2.5h at 2s or full 24h thinned) to stay well under 5MB
    const trimmed = history.length > 4500 ? history.slice(-4500) : history;
    this.set(CONFIG.STORAGE_KEYS.HISTORY, trimmed);
  }
};

/* ==========================================================================
   3. STATUS LOGIC — Single easily editable comparison function
   ========================================================================== */
/**
 * Determines structural health status from TinyML reconstruction error & threshold.
 * LOWER score = healthier (still board ~1, tiny vibration ~10-30, anomaly > 100).
 *
 * @param {number} score - Current reconstruction error (MSE)
 * @param {number} threshold - Anomaly threshold (default 100)
 * @returns {"NORMAL" | "WARNING" | "CRITICAL"}
 */
function evaluateStatus(score, threshold) {
  if (score > threshold) {
    return "CRITICAL";
  }
  if (score >= threshold * CONFIG.WARNING_RATIO) {
    return "WARNING";
  }
  return "NORMAL";
}

/* ==========================================================================
   4. DEMO GENERATOR — Smooth random walk with occasional vibration spikes
   ========================================================================== */
const demoSim = {
  score: 1.2,
  rms: 0.045,
  peak: 0.12,
  pitch: 1.1,
  roll: -0.7,
  dominantFreq: 12.4,
  rssi: -58,
  uptime: 3600,
  spikeTicksRemaining: 0,
  spikeSeverity: "NORMAL" // "WARNING" | "CRITICAL"
};

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function generateDemoReading() {
  demoSim.uptime += Math.round(CONFIG.POLL_INTERVAL_MS / 1000);

  // Trigger occasional realistic traffic/wind vibration spikes
  if (demoSim.spikeTicksRemaining <= 0) {
    const rollDice = Math.random();
    if (rollDice < 0.03) {
      // ~3% chance of a heavy load / CRITICAL spike
      demoSim.spikeSeverity = "CRITICAL";
      demoSim.spikeTicksRemaining = 4 + Math.floor(Math.random() * 3);
    } else if (rollDice < 0.09) {
      // ~6% chance of a moderate / WARNING spike
      demoSim.spikeSeverity = "WARNING";
      demoSim.spikeTicksRemaining = 4 + Math.floor(Math.random() * 4);
    } else {
      demoSim.spikeSeverity = "NORMAL";
    }
  } else {
    demoSim.spikeTicksRemaining -= 1;
  }

  // Target reconstruction error & vibration based on current regime
  let targetScore = 1.1 + Math.random() * 1.4;
  let targetRms = 0.04 + Math.random() * 0.03;

  if (demoSim.spikeSeverity === "WARNING") {
    targetScore = 76 + Math.random() * 20;
    targetRms = 0.18 + Math.random() * 0.08;
  } else if (demoSim.spikeSeverity === "CRITICAL") {
    targetScore = 140 + Math.random() * 320;
    targetRms = 0.38 + Math.random() * 0.16;
  }

  // Smooth exponential approach + small noise
  demoSim.score = clamp(demoSim.score * 0.55 + targetScore * 0.45, 0.5, 10000);
  demoSim.rms = clamp(demoSim.rms * 0.6 + targetRms * 0.4, 0.01, 1.5);
  demoSim.peak = clamp(demoSim.rms * (2.3 + Math.random() * 1.1), 0.03, 3.0);

  demoSim.pitch = clamp(demoSim.pitch + (Math.random() - 0.5) * 0.25, -5, 5);
  demoSim.roll = clamp(demoSim.roll + (Math.random() - 0.5) * 0.25, -5, 5);
  demoSim.dominantFreq = clamp(demoSim.dominantFreq + (Math.random() - 0.5) * 0.6, 6, 25);
  demoSim.rssi = Math.round(clamp(demoSim.rssi + (Math.random() - 0.5) * 4, -85, -42));

  // 3-axis accelerometer around gravity (az ~ 0.98 g)
  const vibAmp = demoSim.rms * 1.4;
  const ax = (Math.random() - 0.5) * 2 * vibAmp;
  const ay = (Math.random() - 0.5) * 2 * vibAmp;
  const az = 0.98 + (Math.random() - 0.5) * 2 * vibAmp;

  const score = Number(demoSim.score.toFixed(2));
  const threshold = CONFIG.DEFAULT_THRESHOLD;

  return {
    bridge_id: CONFIG.BRIDGE_NAME,
    score,
    thresh: threshold,
    anomaly: score > threshold,
    status: evaluateStatus(score, threshold),
    ax: Number(ax.toFixed(3)),
    ay: Number(ay.toFixed(3)),
    az: Number(az.toFixed(3)),
    rms: Number(demoSim.rms.toFixed(3)),
    peak: Number(demoSim.peak.toFixed(3)),
    pitch: Number(demoSim.pitch.toFixed(2)),
    roll: Number(demoSim.roll.toFixed(2)),
    dominant_freq: Number(demoSim.dominantFreq.toFixed(1)),
    rssi: demoSim.rssi,
    uptime: demoSim.uptime,
    fw: "v1-tflm-demo"
  };
}

/* ==========================================================================
   5. DATA LAYER — ESP32 polling, offline detection & Open-Meteo weather
   ========================================================================== */
function normalizeReading(raw) {
  // Support both ESP32 /api/status ("thresh", "anomaly") and generic ("threshold", "status")
  const threshold =
    typeof raw.thresh === "number"
      ? raw.thresh
      : typeof raw.threshold === "number"
        ? raw.threshold
        : CONFIG.DEFAULT_THRESHOLD;
  const score = typeof raw.score === "number" ? raw.score : 0;

  const validStatuses = ["NORMAL", "WARNING", "CRITICAL"];
  let status;
  if (validStatuses.includes(raw.status)) {
    status = raw.status;
  } else if (raw.anomaly === true) {
    status = "CRITICAL";
  } else {
    status = evaluateStatus(score, threshold);
  }

  return {
    ts: Date.now(),
    bridge_id: raw.bridge_id || CONFIG.BRIDGE_NAME,
    score,
    threshold,
    status,
    ax: Number(raw.ax ?? 0),
    ay: Number(raw.ay ?? 0),
    az: Number(raw.az ?? 1),
    rms: Number(raw.rms ?? 0),
    peak: Number(raw.peak ?? 0),
    pitch: Number(raw.pitch ?? 0),
    roll: Number(raw.roll ?? 0),
    dominant_freq: raw.dominant_freq !== undefined && raw.dominant_freq !== null
      ? Number(raw.dominant_freq)
      : null,
    rssi: raw.rssi !== undefined && raw.rssi !== null ? Number(raw.rssi) : null,
    uptime: raw.uptime !== undefined && raw.uptime !== null ? Number(raw.uptime) : null,
    temperature: raw.temperature !== undefined && raw.temperature !== null ? Number(raw.temperature) : null,
    humidity: raw.humidity !== undefined && raw.humidity !== null ? Number(raw.humidity) : null,
    dht_ok: Boolean(raw.dht_ok),
    fw: raw.fw || "v1-tflm"
  };
}

async function pollTelemetry() {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4500);
    const response = await fetch(state.esp32Url, {
      method: "GET",
      cache: "no-store",
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const rawData = await response.json();
    if (!rawData || typeof rawData !== "object") {
      throw new Error("Waiting for first ESP32 upload");
    }

    // Firebase retains the last JSON even when ESP32 is powered off.
    // Only treat a packet as fresh if windows or uptime actually changed.
    const hasCounter = rawData.windows !== undefined || rawData.uptime !== undefined;
    const sig = `${rawData.windows ?? ""}|${rawData.uptime ?? ""}`;
    if (hasCounter && state.lastSampleSig !== null && sig === state.lastSampleSig) {
      return;
    }
    state.lastSampleSig = sig;

    handleIncomingReading(normalizeReading(rawData));
  } catch (err) {
    // Gracefully handle CORS, timeout, or network errors without crashing.
    // Offline detection is handled by checkOfflineStatus() after OFFLINE_TIMEOUT_MS.
    console.warn("[BridgeMonitor] Telemetry fetch failed:", err.message || err);
    if (!state.isOnline) renderConnectivity();
  }
}

function handleIncomingReading(reading) {
  const wasOnline = state.isOnline;
  const prevStatus = state.lastReading ? state.lastReading.status : null;

  state.lastPacketAt = reading.ts;
  state.isOnline = true;
  state.prevReading = state.lastReading;
  state.lastReading = reading;

  // Append to 24h history & prune old entries
  state.history.push(reading);
  const historyCutoff = reading.ts - CONFIG.HISTORY_RETENTION_MS;
  while (state.history.length > 0 && state.history[0].ts < historyCutoff) {
    state.history.shift();
  }
  Storage.saveHistory(state.history);

  // Append to ~60s 3-axis acceleration buffer
  state.accelBuffer.push({
    ts: reading.ts,
    ax: reading.ax,
    ay: reading.ay,
    az: reading.az
  });
  const accelCutoff = reading.ts - CONFIG.ACCEL_WINDOW_MS;
  while (state.accelBuffer.length > 0 && state.accelBuffer[0].ts < accelCutoff) {
    state.accelBuffer.shift();
  }

  // Event logging on state transitions
  if (!wasOnline) {
    addEvent("normal", `Device ONLINE (${state.esp32Url})`, reading.ts);
  }

  if (prevStatus && prevStatus !== reading.status) {
    const level = reading.status.toLowerCase();
    addEvent(
      level,
      `Status changed: ${prevStatus} → ${reading.status} (Score: ${reading.score}, Thr: ${reading.threshold})`,
      reading.ts
    );
    if (reading.status === "CRITICAL") {
      triggerCriticalAlert(reading);
    }
  } else if (!prevStatus && reading.status !== "NORMAL") {
    addEvent(
      reading.status.toLowerCase(),
      `Initial status ${reading.status} (Score: ${reading.score}, Thr: ${reading.threshold})`,
      reading.ts
    );
    if (reading.status === "CRITICAL") {
      triggerCriticalAlert(reading);
    }
  } else if (
    reading.score > reading.threshold &&
    (!state.prevReading || state.prevReading.score <= state.prevReading.threshold)
  ) {
    addEvent(
      "critical",
      `Threshold breached: Score ${formatScore(reading.score)} exceeded ${reading.threshold}`,
      reading.ts
    );
  }

  renderAll();
}

function checkOfflineStatus() {
  if (state.lastPacketAt === null) return;
  const elapsed = Date.now() - state.lastPacketAt;

  if (elapsed > CONFIG.OFFLINE_TIMEOUT_MS && state.isOnline) {
    state.isOnline = false;
    addEvent("critical", "Device OFFLINE — No telemetry received for 10+ seconds", Date.now());
    renderConnectivity();
  }
}

function getLocalBhubaneswarWeather() {
  // Diurnal temperature & humidity model for Bhubaneswar (IST) when offline/blocked
  const istHourStr = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    hour12: false
  }).format(new Date());
  const hour = Number(istHourStr) || 12;
  // Peak around 14:00 (~29.5 C), trough around 05:00 (~19.5 C)
  const phase = ((hour - 5) / 24) * 2 * Math.PI;
  const temp = 24.5 - 4.8 * Math.cos(phase) + (Math.random() - 0.5) * 0.4;
  const humidity = 66 + 12 * Math.cos(phase) + (Math.random() - 0.5) * 2;
  return {
    temp: Number(temp.toFixed(1)),
    humidity: Math.round(clamp(humidity, 45, 92))
  };
}

async function fetchWeather() {
  const url =
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${CONFIG.WEATHER_LAT}&longitude=${CONFIG.WEATHER_LON}` +
    `&current=temperature_2m,relative_humidity_2m&timezone=Asia%2FKolkata`;

  const contentEl = document.getElementById("weather-content");
  const errorEl = document.getElementById("weather-error");

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    if (!data.current) throw new Error("Missing current weather payload");

    const temp = data.current.temperature_2m;
    const humidity = data.current.relative_humidity_2m;

    document.getElementById("weather-temp").textContent = `${Number(temp).toFixed(1)} °C`;
    document.getElementById("weather-humidity").textContent = `${Math.round(humidity)} %`;
    document.getElementById("weather-updated").textContent =
      `Updated ${formatISTTime(new Date())} IST • Open-Meteo`;

    contentEl.hidden = false;
    errorEl.hidden = true;
  } catch {
    // Fallback to local Bhubaneswar weather model so the card always works offline
    const local = getLocalBhubaneswarWeather();
    document.getElementById("weather-temp").textContent = `${local.temp.toFixed(1)} °C`;
    document.getElementById("weather-humidity").textContent = `${local.humidity} %`;
    document.getElementById("weather-updated").textContent =
      `Updated ${formatISTTime(new Date())} IST • Local Estimate`;
    contentEl.hidden = false;
    errorEl.hidden = true;
  }
}

/* ==========================================================================
   6. ALERTS & AUDIO — Event log, critical flash & Web Audio API beep
   ========================================================================== */
function addEvent(level, message, ts = Date.now()) {
  state.events.unshift({ level, message, ts });
  if (state.events.length > CONFIG.MAX_EVENT_LOG) {
    state.events.length = CONFIG.MAX_EVENT_LOG;
  }
  Storage.set(CONFIG.STORAGE_KEYS.EVENTS, state.events);
  renderEventLog();
}

async function sendAnomalyEmail(reading) {
  if (!reading || window.location.protocol === "file:") return;
  const now = Date.now();
  if (now - state.lastAlertEmailAt < CONFIG.ALERT_EMAIL_COOLDOWN_MS) return;
  state.lastAlertEmailAt = now;

  try {
    const res = await fetch(CONFIG.ALERT_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        bridge_id: reading.bridge_id,
        score: reading.score,
        threshold: reading.threshold,
        rms: reading.rms,
        peak: reading.peak,
        pitch: reading.pitch,
        roll: reading.roll,
        temperature: reading.temperature,
        humidity: reading.humidity,
        timestamp_ist: formatISTDateTime(new Date(reading.ts))
      })
    });
    if (!res.ok) return;
    const result = await res.json();
    if (result.sent) {
      addEvent("info", "Anomaly email alert sent.", Date.now());
    }
  } catch {
    // Ignore when running on local static servers without /api/alert
  }
}

function triggerCriticalAlert(reading) {
  // Subtle page border flash
  document.body.classList.remove("critical-flash");
  void document.body.offsetWidth; // trigger reflow to restart animation
  document.body.classList.add("critical-flash");

  sendAnomalyEmail(reading);

  if (state.muted) return;

  // Short double-beep via Web Audio API (no external audio file needed)
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const playTone = (startOffset, freq) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.08, ctx.currentTime + startOffset);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startOffset + 0.14);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + startOffset);
      osc.stop(ctx.currentTime + startOffset + 0.15);
    };
    playTone(0, 880);
    playTone(0.18, 660);
    setTimeout(() => ctx.close().catch(() => {}), 500);
  } catch {
    // Browser autoplay policy may block audio before first user gesture
  }
}

/* ==========================================================================
   7. CHARTS — Chart.js score-vs-time (with zones) & 3-axis acceleration
   ========================================================================== */
let scoreChart = null;
let accelChart = null;

/**
 * Custom Chart.js plugin: draws shaded green/amber/red status zones
 * and a dashed threshold reference line behind the score line.
 */
const statusZonesPlugin = {
  id: "statusZones",
  beforeDatasetsDraw(chart) {
    const { ctx, chartArea, scales } = chart;
    if (!chartArea || !scales.y) return;

    const threshold = state.lastReading ? state.lastReading.threshold : CONFIG.DEFAULT_THRESHOLD;
    const warnFloor = Math.max(1, threshold * CONFIG.WARNING_RATIO);

    const yTop = chartArea.top;
    const yBottom = chartArea.bottom;
    const yThreshold = scales.y.getPixelForValue(threshold);
    const yWarnFloor = scales.y.getPixelForValue(warnFloor);

    ctx.save();

    // Red zone (Critical: > threshold, top of log chart)
    ctx.fillStyle = "rgba(239, 68, 68, 0.11)";
    ctx.fillRect(chartArea.left, yTop, chartArea.width, Math.max(0, yThreshold - yTop));

    // Amber zone (Warning: warnFloor to threshold)
    ctx.fillStyle = "rgba(245, 158, 11, 0.10)";
    ctx.fillRect(chartArea.left, yThreshold, chartArea.width, Math.max(0, yWarnFloor - yThreshold));

    // Green zone (Normal: < warnFloor, bottom of log chart)
    ctx.fillStyle = "rgba(16, 185, 129, 0.08)";
    ctx.fillRect(chartArea.left, yWarnFloor, chartArea.width, Math.max(0, yBottom - yWarnFloor));

    // Dashed Threshold Line
    ctx.beginPath();
    ctx.setLineDash([6, 4]);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "rgba(239, 68, 68, 0.8)";
    ctx.moveTo(chartArea.left, yThreshold);
    ctx.lineTo(chartArea.right, yThreshold);
    ctx.stroke();

    // Threshold Label
    ctx.setLineDash([]);
    ctx.fillStyle = "rgba(239, 68, 68, 0.95)";
    ctx.font = "600 11px Inter, sans-serif";
    ctx.fillText(`Threshold (${threshold})`, chartArea.left + 8, yThreshold - 6);

    ctx.restore();
  }
};

function getChartThemeColors() {
  const styles = getComputedStyle(document.documentElement);
  return {
    grid: styles.getPropertyValue("--chart-grid").trim() || "rgba(148,163,184,0.12)",
    tick: styles.getPropertyValue("--chart-tick").trim() || "#94a3b8"
  };
}

function initCharts() {
  if (typeof Chart === "undefined") {
    document.getElementById("score-chart-fallback").hidden = false;
    document.getElementById("accel-chart-fallback").hidden = false;
    return;
  }

  try {
    const colors = getChartThemeColors();

    // 1. Score vs Time Chart
    const scoreCtx = document.getElementById("score-chart").getContext("2d");
    scoreChart = new Chart(scoreCtx, {
      type: "line",
      data: {
        labels: [],
        datasets: [
          {
            label: "Anomaly Score (MSE)",
            data: [],
            borderColor: "#3b82f6",
            backgroundColor: "rgba(59, 130, 246, 0.15)",
            borderWidth: 2.2,
            pointRadius: 2,
            pointHoverRadius: 5,
            tension: 0.28,
            fill: false
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 200 },
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label(ctx) {
                const score = ctx.parsed.y;
                const thr = state.lastReading ? state.lastReading.threshold : CONFIG.DEFAULT_THRESHOLD;
                return `Score: ${formatScore(score)} (${evaluateStatus(score, thr)})`;
              }
            }
          }
        },
        scales: {
          x: {
            grid: { color: colors.grid },
            ticks: { color: colors.tick, maxTicksLimit: 8 }
          },
          y: {
            type: "logarithmic",
            min: 0.5,
            max: 10000,
            grid: { color: colors.grid },
            ticks: {
              color: colors.tick,
              callback(value) {
                if ([1, 10, 100, 1000, 10000].includes(value)) return String(value);
                return null;
              }
            }
          }
        }
      },
      plugins: [statusZonesPlugin]
    });

    // 2. Live 3-Axis Acceleration Chart
    const accelCtx = document.getElementById("accel-chart").getContext("2d");
    accelChart = new Chart(accelCtx, {
      type: "line",
      data: {
        labels: [],
        datasets: [
          {
            label: "ax (g)",
            data: [],
            borderColor: "#38bdf8",
            borderWidth: 1.8,
            pointRadius: 0,
            tension: 0.2
          },
          {
            label: "ay (g)",
            data: [],
            borderColor: "#a78bfa",
            borderWidth: 1.8,
            pointRadius: 0,
            tension: 0.2
          },
          {
            label: "az (g)",
            data: [],
            borderColor: "#34d399",
            borderWidth: 1.8,
            pointRadius: 0,
            tension: 0.2
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: {
            display: true,
            labels: { color: colors.tick, boxWidth: 12, font: { size: 11 } }
          }
        },
        scales: {
          x: {
            grid: { color: colors.grid },
            ticks: { color: colors.tick, maxTicksLimit: 6 }
          },
          y: {
            suggestedMin: -0.5,
            suggestedMax: 1.5,
            grid: { color: colors.grid },
            ticks: { color: colors.tick }
          }
        }
      }
    });
  } catch (err) {
    console.error("[BridgeMonitor] Chart init failed:", err);
    document.getElementById("score-chart-fallback").hidden = false;
    document.getElementById("accel-chart-fallback").hidden = false;
  }
}

function updateChartTheme() {
  const colors = getChartThemeColors();
  [scoreChart, accelChart].forEach((chart) => {
    if (!chart) return;
    chart.options.scales.x.grid.color = colors.grid;
    chart.options.scales.x.ticks.color = colors.tick;
    chart.options.scales.y.grid.color = colors.grid;
    chart.options.scales.y.ticks.color = colors.tick;
    if (chart.options.plugins.legend && chart.options.plugins.legend.labels) {
      chart.options.plugins.legend.labels.color = colors.tick;
    }
    chart.update("none");
  });
}

function getRangeWindowMs(rangeKey) {
  if (rangeKey === "1h") return 60 * 60 * 1000;
  if (rangeKey === "24h") return 24 * 60 * 60 * 1000;
  return 5 * 60 * 1000; // "5m"
}

function getFilteredHistory() {
  const cutoff = Date.now() - getRangeWindowMs(state.selectedRange);
  return state.history.filter((r) => r.ts >= cutoff);
}

function drawFallbackScoreChart(sampled) {
  const canvas = document.getElementById("score-chart");
  if (!canvas || !canvas.getContext) return;
  document.getElementById("score-chart-fallback").hidden = true;

  const w = (canvas.width = canvas.parentElement.clientWidth || 600);
  const h = (canvas.height = canvas.parentElement.clientHeight || 260);
  const ctx = canvas.getContext("2d");
  const colors = getChartThemeColors();
  const padL = 48, padR = 14, padT = 14, padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const thr = state.lastReading ? state.lastReading.threshold : CONFIG.DEFAULT_THRESHOLD;
  const warnFloor = Math.max(1, thr * CONFIG.WARNING_RATIO);
  const yFor = (val) => {
    const f = Math.log10(clamp(val, 0.5, 10000) / 0.5) / Math.log10(10000 / 0.5);
    return padT + plotH - f * plotH;
  };

  ctx.clearRect(0, 0, w, h);

  // Shaded zones
  const yThr = yFor(thr);
  const yWarn = yFor(warnFloor);
  ctx.fillStyle = "rgba(239, 68, 68, 0.11)";
  ctx.fillRect(padL, padT, plotW, Math.max(0, yThr - padT));
  ctx.fillStyle = "rgba(245, 158, 11, 0.10)";
  ctx.fillRect(padL, yThr, plotW, Math.max(0, yWarn - yThr));
  ctx.fillStyle = "rgba(16, 185, 129, 0.08)";
  ctx.fillRect(padL, yWarn, plotW, Math.max(0, padT + plotH - yWarn));

  // Grid & log ticks
  ctx.font = "11px sans-serif";
  [1, 10, 100, 1000, 10000].forEach((v) => {
    const y = yFor(v);
    ctx.strokeStyle = colors.grid;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
    ctx.fillStyle = colors.tick;
    ctx.fillText(String(v), 4, y + 4);
  });

  // Threshold dashed line
  ctx.save();
  ctx.setLineDash([6, 4]);
  ctx.strokeStyle = "rgba(239, 68, 68, 0.85)";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(padL, yThr);
  ctx.lineTo(padL + plotW, yThr);
  ctx.stroke();
  ctx.restore();

  if (sampled.length < 2) return;
  ctx.strokeStyle = "#3b82f6";
  ctx.lineWidth = 2;
  ctx.beginPath();
  sampled.forEach((r, i) => {
    const x = padL + (i / (sampled.length - 1)) * plotW;
    const y = yFor(Math.max(r.score, 0.5));
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

function drawFallbackAccelChart() {
  const canvas = document.getElementById("accel-chart");
  if (!canvas || !canvas.getContext) return;
  document.getElementById("accel-chart-fallback").hidden = true;

  const w = (canvas.width = canvas.parentElement.clientWidth || 450);
  const h = (canvas.height = canvas.parentElement.clientHeight || 260);
  const ctx = canvas.getContext("2d");
  const colors = getChartThemeColors();
  const padL = 40, padR = 12, padT = 14, padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const yFor = (val) => padT + plotH - ((clamp(val, -0.5, 1.5) + 0.5) / 2.0) * plotH;

  ctx.clearRect(0, 0, w, h);
  ctx.font = "11px sans-serif";
  [-0.5, 0, 0.5, 1.0, 1.5].forEach((v) => {
    const y = yFor(v);
    ctx.strokeStyle = colors.grid;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
    ctx.fillStyle = colors.tick;
    ctx.fillText(v.toFixed(1), 4, y + 4);
  });

  if (state.accelBuffer.length < 2) return;
  const axes = [
    { key: "ax", color: "#38bdf8" },
    { key: "ay", color: "#a78bfa" },
    { key: "az", color: "#34d399" }
  ];
  axes.forEach(({ key, color }) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    state.accelBuffer.forEach((p, i) => {
      const x = padL + (i / (state.accelBuffer.length - 1)) * plotW;
      const y = yFor(p[key]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  });
}

function renderCharts() {
  const filtered = getFilteredHistory();
  // Downsample if there are many points in 24h view so rendering stays snappy
  const step = filtered.length > 300 ? Math.ceil(filtered.length / 300) : 1;
  const sampled = step > 1 ? filtered.filter((_, idx) => idx % step === 0) : filtered;

  if (scoreChart) {
    scoreChart.data.labels = sampled.map((r) => formatISTTime(new Date(r.ts)));
    scoreChart.data.datasets[0].data = sampled.map((r) => Math.max(r.score, 0.5));
    scoreChart.update("none");
  } else {
    drawFallbackScoreChart(sampled);
  }

  if (accelChart) {
    accelChart.data.labels = state.accelBuffer.map((p) => formatISTTime(new Date(p.ts)));
    accelChart.data.datasets[0].data = state.accelBuffer.map((p) => p.ax);
    accelChart.data.datasets[1].data = state.accelBuffer.map((p) => p.ay);
    accelChart.data.datasets[2].data = state.accelBuffer.map((p) => p.az);
    accelChart.update("none");
  } else {
    drawFallbackAccelChart();
  }
}

/* ==========================================================================
   8. UI RENDERING — IST clock, cards, stats, theme & CSV export
   ========================================================================== */
const istDateTimeFormatter = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false
});

const istTimeFormatter = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false
});

function formatISTDateTime(date) {
  return istDateTimeFormatter.format(date);
}

function formatISTTime(date) {
  return istTimeFormatter.format(date);
}

function updateClock() {
  document.getElementById("ist-clock").textContent = formatISTDateTime(new Date());
}

function formatUptime(seconds) {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) return "--";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  return `${m}m ${s}s`;
}

function getRssiLevel(rssi) {
  if (rssi === null || rssi === undefined) return 0;
  if (rssi >= -60) return 4;
  if (rssi >= -70) return 3;
  if (rssi >= -80) return 2;
  return 1;
}

function formatScore(v) {
  if (v < 10) return v.toFixed(2);
  if (v < 100) return v.toFixed(1);
  if (v < 100000) return v.toFixed(0);
  return v.toExponential(1);
}

function logMeterPct(v) {
  const f = Math.log10(Math.max(v, 1)) / 4;
  return clamp(f * 100, 0, 100);
}

function renderStatusBanner() {
  const r = state.lastReading;
  if (!r) return;

  const card = document.getElementById("status-card");
  const badge = document.getElementById("status-badge");
  const iconEl = document.getElementById("status-icon");
  const textEl = document.getElementById("status-text");
  const descEl = document.getElementById("status-description");

  const statusChanged = state.prevReading && state.prevReading.status !== r.status;

  card.classList.remove("status-normal", "status-warning", "status-critical");
  badge.classList.remove("badge-normal", "badge-warning", "badge-critical");

  if (r.status === "CRITICAL") {
    card.classList.add("status-critical");
    badge.classList.add("badge-critical");
    iconEl.innerHTML = "&#9888;";
    descEl.textContent = "ANOMALY: Reconstruction error exceeded threshold. Inspect structural vibration immediately.";
  } else if (r.status === "WARNING") {
    card.classList.add("status-warning");
    badge.classList.add("badge-warning");
    iconEl.innerHTML = "&#9888;";
    descEl.textContent = "WARNING: Elevated reconstruction error approaching anomaly threshold.";
  } else {
    card.classList.add("status-normal");
    badge.classList.add("badge-normal");
    iconEl.innerHTML = "&#10003;";
    descEl.textContent = "Vibration and tilt measurements are within normal TinyML baseline limits.";
  }

  if (statusChanged) {
    badge.classList.add("pulse");
    setTimeout(() => badge.classList.remove("pulse"), 350);
  }

  textEl.textContent = r.status;
  document.getElementById("status-bridge-title").textContent = r.bridge_id;
  document.getElementById("current-score").textContent = formatScore(Number(r.score));
  document.getElementById("current-threshold").textContent = r.threshold;

  document.getElementById("score-progress-bar").style.width = `${logMeterPct(Number(r.score))}%`;
  document.getElementById("threshold-marker").style.left = `${logMeterPct(Number(r.threshold))}%`;
}

function renderConnectivity() {
  const r = state.lastReading;
  const offlineBanner = document.getElementById("offline-banner");
  const navAlert = document.getElementById("navbar-esp-status");
  const pill = document.getElementById("conn-state-pill");
  const pillText = document.getElementById("conn-state-text");

  offlineBanner.hidden = state.isOnline || state.lastPacketAt === null;

  if (navAlert) {
    navAlert.hidden = state.isOnline;
    if (!state.isOnline) {
      navAlert.title = `ESP32 not reachable at ${state.esp32Url}`;
    }
  }

  pill.classList.remove("conn-online", "conn-offline");
  if (state.isOnline) {
    pill.classList.add("conn-online");
    pillText.textContent = "ONLINE";
  } else {
    pill.classList.add("conn-offline");
    pillText.textContent = state.lastPacketAt === null ? "CONNECTING..." : "OFFLINE";
  }

  if (!r) return;

  document.getElementById("last-update-time").textContent = formatISTTime(new Date(r.ts));
  document.getElementById("device-uptime").textContent = formatUptime(r.uptime);
  document.getElementById("device-fw").textContent = r.fw;
  document.getElementById("poll-rate-display").textContent =
    `${(CONFIG.POLL_INTERVAL_MS / 1000).toFixed(1)} s (${(1000 / CONFIG.POLL_INTERVAL_MS).toFixed(1)} Hz)`;

  const rssiBars = document.getElementById("rssi-bars");
  rssiBars.setAttribute("data-level", String(getRssiLevel(r.rssi)));
  document.getElementById("rssi-value").textContent = r.rssi !== null ? `${r.rssi} dBm` : "-- dBm";
  renderSensorWeather();
}

function renderSensorWeather() {
  const r = state.lastReading;
  const tempEl = document.getElementById("dht-temp");
  const humEl = document.getElementById("dht-humidity");
  const statusEl = document.getElementById("dht-status");
  if (!tempEl || !humEl || !statusEl) return;

  if (state.isOnline && r && r.dht_ok && r.temperature !== null && r.humidity !== null) {
    tempEl.textContent = `${r.temperature.toFixed(1)} °C`;
    humEl.textContent = `${r.humidity.toFixed(1)} %`;
    statusEl.textContent = `Live • ${formatISTTime(new Date(r.ts))} IST`;
  } else {
    tempEl.textContent = "-- °C";
    humEl.textContent = "-- %";
    statusEl.textContent = state.isOnline ? "Sensor read failed" : "Waiting for ESP32";
  }
}

function setTrend(elId, current, previous, epsilon = 0.002) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.classList.remove("trend-up", "trend-down", "trend-flat");

  if (previous === null || previous === undefined || Math.abs(current - previous) <= epsilon) {
    el.classList.add("trend-flat");
    el.innerHTML = "&rarr;";
    el.setAttribute("aria-label", "Steady");
  } else if (current > previous) {
    el.classList.add("trend-up");
    el.innerHTML = "&uarr;";
    el.setAttribute("aria-label", "Increasing");
  } else {
    el.classList.add("trend-down");
    el.innerHTML = "&darr;";
    el.setAttribute("aria-label", "Decreasing");
  }
}

function renderMetrics() {
  const r = state.lastReading;
  const p = state.prevReading;
  if (!r) return;

  document.getElementById("val-rms").textContent = r.rms.toFixed(3);
  setTrend("trend-rms", r.rms, p ? p.rms : null, 0.002);

  document.getElementById("val-peak").textContent = r.peak.toFixed(3);
  setTrend("trend-peak", r.peak, p ? p.peak : null, 0.005);

  document.getElementById("val-pitch").textContent = r.pitch.toFixed(2);
  setTrend("trend-pitch", r.pitch, p ? p.pitch : null, 0.05);

  document.getElementById("val-roll").textContent = r.roll.toFixed(2);
  setTrend("trend-roll", r.roll, p ? p.roll : null, 0.05);

  // Hide optional Dominant Frequency card if field is absent
  const freqCard = document.getElementById("card-dominant-freq");
  if (r.dominant_freq === null || r.dominant_freq === undefined) {
    freqCard.hidden = true;
  } else {
    freqCard.hidden = false;
    document.getElementById("val-freq").textContent = r.dominant_freq.toFixed(1);
    setTrend("trend-freq", r.dominant_freq, p ? p.dominant_freq : null, 0.1);
  }

  // Live axis readouts above accel chart
  document.getElementById("live-ax").textContent = r.ax.toFixed(3);
  document.getElementById("live-ay").textContent = r.ay.toFixed(3);
  document.getElementById("live-az").textContent = r.az.toFixed(3);
}

function renderSummaryStats() {
  const data = getFilteredHistory();
  const rangeLabels = { "5m": "Last 5 min", "1h": "Last 1 hr", "24h": "Last 24 hr" };
  document.getElementById("stats-range-label").textContent =
    `Selected window: ${rangeLabels[state.selectedRange]}`;
  document.getElementById("stats-sample-count").textContent = `${data.length} samples`;

  if (data.length === 0) {
    document.getElementById("stat-min").textContent = "--";
    document.getElementById("stat-avg").textContent = "--";
    document.getElementById("stat-max").textContent = "--";
    return;
  }

  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let normalCount = 0;
  let warningCount = 0;
  let criticalCount = 0;

  for (const r of data) {
    if (r.score < min) min = r.score;
    if (r.score > max) max = r.score;
    sum += r.score;
    if (r.status === "CRITICAL") criticalCount++;
    else if (r.status === "WARNING") warningCount++;
    else normalCount++;
  }

  const total = data.length;
  const pctNormal = ((normalCount / total) * 100).toFixed(1);
  const pctWarning = ((warningCount / total) * 100).toFixed(1);
  const pctCritical = ((criticalCount / total) * 100).toFixed(1);

  document.getElementById("stat-min").textContent = formatScore(min);
  document.getElementById("stat-avg").textContent = formatScore(sum / total);
  document.getElementById("stat-max").textContent = formatScore(max);

  document.getElementById("pct-normal").textContent = `${pctNormal}%`;
  document.getElementById("pct-warning").textContent = `${pctWarning}%`;
  document.getElementById("pct-critical").textContent = `${pctCritical}%`;

  document.getElementById("bar-normal").style.width = `${pctNormal}%`;
  document.getElementById("bar-warning").style.width = `${pctWarning}%`;
  document.getElementById("bar-critical").style.width = `${pctCritical}%`;
}

function renderEventLog() {
  const listEl = document.getElementById("event-log-list");
  listEl.innerHTML = "";

  if (state.events.length === 0) {
    const empty = document.createElement("li");
    empty.className = "event-empty";
    empty.textContent = "No events recorded yet.";
    listEl.appendChild(empty);
    return;
  }

  for (const ev of state.events) {
    const li = document.createElement("li");
    li.className = `event-item level-${ev.level || "info"}`;

    const msgSpan = document.createElement("span");
    msgSpan.className = "event-msg";
    msgSpan.textContent = ev.message;

    const timeSpan = document.createElement("span");
    timeSpan.className = "event-time";
    timeSpan.textContent = formatISTDateTime(new Date(ev.ts));

    li.appendChild(msgSpan);
    li.appendChild(timeSpan);
    listEl.appendChild(li);
  }
}

function renderAll() {
  renderStatusBanner();
  renderConnectivity();
  renderMetrics();
  renderCharts();
  renderSummaryStats();
}

function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.setAttribute("data-theme", theme);
  Storage.set(CONFIG.STORAGE_KEYS.THEME, theme);

  const isDark = theme === "dark";
  document.getElementById("theme-sun-icon").hidden = !isDark;
  document.getElementById("theme-moon-icon").hidden = isDark;
  document.getElementById("theme-label").textContent = isDark ? "Light" : "Dark";
  document.getElementById("theme-toggle-btn").setAttribute(
    "aria-label",
    isDark ? "Switch to light mode" : "Switch to dark mode"
  );

  updateChartTheme();
}

function applyMuteState(muted) {
  state.muted = muted;
  Storage.set(CONFIG.STORAGE_KEYS.MUTED, muted);
  document.getElementById("sound-on-icon").hidden = muted;
  document.getElementById("sound-off-icon").hidden = !muted;
  document.getElementById("mute-label").textContent = muted ? "Muted" : "Sound On";
  document.getElementById("mute-toggle-btn").setAttribute("aria-pressed", String(muted));
}

function exportToCSV() {
  if (state.history.length === 0) {
    addEvent("info", "Export skipped — no readings in storage yet.");
    return;
  }

  const headers = [
    "timestamp_ist",
    "bridge_id",
    "score",
    "threshold",
    "status",
    "ax",
    "ay",
    "az",
    "rms",
    "peak",
    "pitch",
    "roll",
    "dominant_freq"
  ];

  const rows = state.history.map((r) => [
    `"${formatISTDateTime(new Date(r.ts))}"`,
    `"${r.bridge_id}"`,
    r.score,
    r.threshold,
    r.status,
    r.ax,
    r.ay,
    r.az,
    r.rms,
    r.peak,
    r.pitch,
    r.roll,
    r.dominant_freq ?? ""
  ].join(","));

  const csvContent = [headers.join(","), ...rows].join("\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);

  const link = document.createElement("a");
  link.href = url;
  const dateStamp = new Date().toISOString().slice(0, 10);
  link.download = `bridge_health_${dateStamp}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/* ==========================================================================
   9. INITIALIZATION — Load saved state, bind listeners & start timers
   ========================================================================== */
function bindEventListeners() {
  // Theme Toggle
  document.getElementById("theme-toggle-btn").addEventListener("click", () => {
    applyTheme(state.theme === "dark" ? "light" : "dark");
  });

  // Mute Toggle
  document.getElementById("mute-toggle-btn").addEventListener("click", () => {
    applyMuteState(!state.muted);
  });

  // Export CSV
  document.getElementById("export-csv-btn").addEventListener("click", exportToCSV);

  // Time Range Selector
  document.querySelectorAll(".range-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".range-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.selectedRange = btn.dataset.range;
      renderCharts();
      renderSummaryStats();
    });
  });

  // Clear Event Log
  document.getElementById("clear-log-btn").addEventListener("click", () => {
    state.events = [];
    Storage.set(CONFIG.STORAGE_KEYS.EVENTS, []);
    renderEventLog();
  });

  // Manual Weather Refresh
  document.getElementById("weather-refresh-btn").addEventListener("click", fetchWeather);
}

function init() {
  // Restore persisted preferences & data
  state.theme = Storage.get(CONFIG.STORAGE_KEYS.THEME, "dark");
  state.muted = Storage.get(CONFIG.STORAGE_KEYS.MUTED, false);
  state.esp32Url = CONFIG.ESP32_URL;
  state.history = Storage.loadHistory();
  const savedEvents = Storage.get(CONFIG.STORAGE_KEYS.EVENTS, []);
  state.events = Array.isArray(savedEvents) ? savedEvents : [];

  // Populate initial accel buffer from recent history (last 60s)
  const accelCutoff = Date.now() - CONFIG.ACCEL_WINDOW_MS;
  state.accelBuffer = state.history
    .filter((r) => r.ts >= accelCutoff)
    .map((r) => ({ ts: r.ts, ax: r.ax, ay: r.ay, az: r.az }));

  if (state.history.length > 0) {
    state.lastReading = state.history[state.history.length - 1];
  }

  // Sync UI controls
  applyTheme(state.theme);
  applyMuteState(state.muted);

  initCharts();
  bindEventListeners();
  renderEventLog();
  updateClock();

  if (state.lastReading) {
    renderAll();
  }

  // Start periodic loops
  setInterval(updateClock, 1000);
  state.offlineTimerId = setInterval(checkOfflineStatus, 1000);

  pollTelemetry();
  state.pollTimerId = setInterval(pollTelemetry, CONFIG.POLL_INTERVAL_MS);

  fetchWeather();
  state.weatherTimerId = setInterval(fetchWeather, CONFIG.WEATHER_REFRESH_MS);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
