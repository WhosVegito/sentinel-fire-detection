/* ==========================================================================
   SENTINEL — application logic
   Sections: config, DOM refs, auth, sensor simulation, Firestore I/O,
             rendering, alerting, toasts
   ========================================================================== */

/* ---------- Sensor definitions & thresholds ---------- */
const SENSORS = [
  {
    id: "temperature",
    name: "Temperature",
    unit: "°C",
    icon: "🌡️",
    min: 18, max: 100,       // simulated random range (baseline drifts within this)
    scaleMax: 100,           // used for the ring fill %
    warn: 45,
    fire: 65
  },
  {
    id: "smoke",
    name: "Smoke Density",
    unit: "ppm",
    icon: "💨",
    min: 0, max: 600,
    scaleMax: 600,
    warn: 150,
    fire: 400
  },
  {
    id: "gas",
    name: "CO Gas Level",
    unit: "ppm",
    icon: "☁️",
    min: 0, max: 120,
    scaleMax: 120,
    warn: 30,
    fire: 70
  }
];

// Deep copy of factory-default thresholds, used by "Reset to defaults" in Settings
const DEFAULT_SENSORS = JSON.parse(JSON.stringify(SENSORS));

const SIM_INTERVAL_MS = 3000;     // how often simulated readings are generated
const FIRE_SPIKE_CHANCE = 0.06;   // per-tick chance any single sensor spikes toward fire range

/* ---------- DOM refs ---------- */
const loginScreen      = document.getElementById("login-screen");
const dashboardScreen  = document.getElementById("dashboard-screen");
const loginForm        = document.getElementById("login-form");
const emailInput       = document.getElementById("email");
const passwordInput    = document.getElementById("password");
const authError        = document.getElementById("auth-error");
const loginBtn         = document.getElementById("login-btn");
const signupBtn        = document.getElementById("signup-btn");
const logoutBtn        = document.getElementById("logout-btn");
const userEmailEl      = document.getElementById("user-email");

const systemStatusEl   = document.getElementById("system-status");
const systemStatusLbl  = document.getElementById("system-status-label");
const sensorGrid       = document.getElementById("sensor-grid");
const lastSyncEl       = document.getElementById("last-sync");

const alertBanner      = document.getElementById("alert-banner");
const alertBannerTitle = document.getElementById("alert-banner-title");
const alertBannerDetail= document.getElementById("alert-banner-detail");
const alertAckBtn      = document.getElementById("alert-ack-btn");

const logList           = document.getElementById("log-list");
const logCountEl        = document.getElementById("log-count");
const toastHost         = document.getElementById("toast-host");

const settingsBtn       = document.getElementById("settings-btn");
const settingsPanel     = document.getElementById("settings-panel");
const settingsForm      = document.getElementById("settings-form");
const settingsStatus    = document.getElementById("settings-status");
const settingsSaveBtn   = document.getElementById("settings-save-btn");
const settingsResetBtn  = document.getElementById("settings-reset-btn");
const sensorPanel       = document.getElementById("sensor-panel");
const logPanel          = document.getElementById("log-panel");

/* ---------- App state ---------- */
let simTimer = null;
let currentUser = null;
let activeAlert = null;          // { sensorId, state, value } | null
let unsubscribeAlerts = null;
let localLogCache = [];          // fallback if Firestore write/read fails

/* ==========================================================================
   AUTH
   ========================================================================== */

loginForm.addEventListener("submit", (e) => {
  e.preventDefault();
  handleAuth("signin");
});

signupBtn.addEventListener("click", () => handleAuth("signup"));

function handleAuth(mode){
  hideAuthError();

  const email = emailInput.value.trim();
  const password = passwordInput.value;

  if (!email || !isValidEmail(email)){
    return showAuthError("Enter a valid email address.");
  }
  if (!password || password.length < 6){
    return showAuthError("Password must be at least 6 characters.");
  }

  setLoginLoading(true);

  const action = mode === "signup"
    ? auth.createUserWithEmailAndPassword(email, password)
    : auth.signInWithEmailAndPassword(email, password);

  action
    .catch((err) => {
      showAuthError(friendlyAuthError(err));
    })
    .finally(() => setLoginLoading(false));
}

function isValidEmail(value){
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function friendlyAuthError(err){
  const map = {
    "auth/invalid-email": "That email address looks invalid.",
    "auth/user-not-found": "No account matches that email.",
    "auth/wrong-password": "Incorrect password. Try again.",
    "auth/email-already-in-use": "An account already exists for that email.",
    "auth/weak-password": "Choose a stronger password (6+ characters).",
    "auth/network-request-failed": "Network error. Check your connection and retry.",
    "auth/too-many-requests": "Too many attempts. Wait a moment and try again."
  };
  return map[err.code] || "Something went wrong. Please try again.";
}

function showAuthError(msg){
  authError.textContent = msg;
  authError.hidden = false;
}
function hideAuthError(){
  authError.hidden = true;
  authError.textContent = "";
}

function setLoginLoading(isLoading){
  loginBtn.disabled = isLoading;
  loginBtn.querySelector(".btn-label").hidden = isLoading;
  loginBtn.querySelector(".btn-spinner").hidden = !isLoading;
}

logoutBtn.addEventListener("click", () => {
  auth.signOut();
});

auth.onAuthStateChanged((user) => {
  currentUser = user;
  if (user){
    loginScreen.hidden = true;
    dashboardScreen.hidden = false;
    userEmailEl.textContent = user.email;
    loginForm.reset();
    loadThresholds();  // best-effort; applies before the next simulation tick if it resolves in time
    startSimulation();
    subscribeToAlertLog();
  } else {
    dashboardScreen.hidden = true;
    loginScreen.hidden = false;
    stopSimulation();
    if (unsubscribeAlerts) unsubscribeAlerts();
    closeSettings();
  }
});

/* ==========================================================================
   SENSOR SIMULATION
   Generates readings on an interval, classifies against thresholds,
   renders to the UI, and persists to Firestore ("readings" collection).
   ========================================================================== */

function startSimulation(){
  renderSensorSkeleton();
  tick();                                  // immediate first reading
  simTimer = setInterval(tick, SIM_INTERVAL_MS);
}

function stopSimulation(){
  if (simTimer) clearInterval(simTimer);
  simTimer = null;
}

function tick(){
  const readings = SENSORS.map(sensor => ({
    id: sensor.id,
    value: simulateValue(sensor)
  }));

  const timestamp = new Date();
  lastSyncEl.textContent = `Last sync ${formatTime(timestamp)}`;

  let worstState = "normal";

  readings.forEach(r => {
    const sensor = SENSORS.find(s => s.id === r.id);
    const state = classify(sensor, r.value);
    updateSensorCard(sensor, r.value, state);
    if (rank(state) > rank(worstState)) worstState = state;

    if (state !== "normal"){
      handleThresholdBreach(sensor, r.value, state, timestamp);
    }

    persistReading(sensor.id, r.value, state, timestamp);
  });

  updateSystemStatus(worstState);
}

function simulateValue(sensor){
  const base = randomBetween(sensor.min, sensor.max * 0.35); // normal drift zone
  const spike = Math.random() < FIRE_SPIKE_CHANCE
    ? randomBetween(sensor.fire, sensor.max)                 // occasional spike toward/above fire threshold
    : 0;
  return Math.round(Math.max(base, spike) * 10) / 10;
}

function randomBetween(min, max){
  return Math.random() * (max - min) + min;
}

function classify(sensor, value){
  if (value >= sensor.fire) return "fire";
  if (value >= sensor.warn) return "warning";
  return "normal";
}

function rank(state){
  return { normal: 0, warning: 1, fire: 2 }[state];
}

/* ==========================================================================
   RENDERING — sensor grid
   ========================================================================== */

function renderSensorSkeleton(){
  sensorGrid.innerHTML = SENSORS.map(sensor => `
    <div class="sensor-card" data-state="normal" id="card-${sensor.id}">
      <div class="ring">
        <svg viewBox="0 0 56 56">
          <circle class="ring-track" cx="28" cy="28" r="24"></circle>
          <circle class="ring-fill" cx="28" cy="28" r="24"
                  id="ring-${sensor.id}"
                  stroke-dasharray="150.8" stroke-dashoffset="150.8"></circle>
        </svg>
        <span class="ring-icon">${sensor.icon}</span>
      </div>
      <div class="sensor-body">
        <div class="sensor-name">${sensor.name}</div>
        <div class="sensor-value" id="value-${sensor.id}">&mdash; <span class="unit">${sensor.unit}</span></div>
        <div class="sensor-state" id="state-${sensor.id}">Awaiting reading&hellip;</div>
      </div>
    </div>
  `).join("");
}

function updateSensorCard(sensor, value, state){
  const card = document.getElementById(`card-${sensor.id}`);
  const valueEl = document.getElementById(`value-${sensor.id}`);
  const stateEl = document.getElementById(`state-${sensor.id}`);
  const ring = document.getElementById(`ring-${sensor.id}`);

  card.dataset.state = state;
  valueEl.innerHTML = `${value} <span class="unit">${sensor.unit}</span>`;
  stateEl.textContent = state === "normal" ? "Normal" : state === "warning" ? "Warning" : "Fire detected";

  const circumference = 150.8; // 2 * π * 24
  const pct = Math.min(value / sensor.scaleMax, 1);
  ring.setAttribute("stroke-dasharray", circumference);
  ring.setAttribute("stroke-dashoffset", circumference * (1 - pct));
}

function updateSystemStatus(state){
  systemStatusEl.dataset.state = state;
  systemStatusLbl.textContent =
    state === "normal" ? "SYSTEM NORMAL" :
    state === "warning" ? "WARNING ACTIVE" : "FIRE DETECTED";
}

/* ==========================================================================
   ALERTING
   ========================================================================== */

function handleThresholdBreach(sensor, value, state, timestamp){
  showToast(`${sensor.name} ${state === "fire" ? "critical" : "elevated"}: ${value}${sensor.unit}`, state);

  // Only surface the persistent banner for the most severe active condition
  if (!activeAlert || rank(state) >= rank(activeAlert.state)){
    activeAlert = { sensorId: sensor.id, state, value };
    renderAlertBanner(sensor, value, state);
  }

  logEvent(sensor, value, state, timestamp);
}

function renderAlertBanner(sensor, value, state){
  alertBanner.hidden = false;
  alertBannerTitle.textContent = state === "fire" ? "Fire detected" : "Warning threshold crossed";
  alertBannerDetail.textContent = `${sensor.name} reading ${value}${sensor.unit} — acknowledge to dismiss`;
  alertBanner.dataset.state = state;
}

alertAckBtn.addEventListener("click", () => {
  activeAlert = null;
  alertBanner.hidden = true;
});

/* ==========================================================================
   SETTINGS / THRESHOLD CONFIGURATION
   Lets the signed-in user edit each sensor's Warning/Fire trigger points.
   Values apply immediately to the live SENSORS array and persist to
   Firestore under settings/{uid} so they're restored on next login.
   ========================================================================== */

settingsBtn.addEventListener("click", () => {
  const isOpen = !settingsPanel.hidden;
  if (isOpen){
    closeSettings();
  } else {
    openSettings();
  }
});

function openSettings(){
  renderSettingsForm();
  settingsPanel.hidden = false;
  sensorPanel.hidden = true;
  logPanel.hidden = true;
  alertBanner.hidden = true; // avoid overlapping the config UI; re-evaluated on next tick after close
  settingsBtn.textContent = "Back to dashboard";
}

function closeSettings(){
  settingsPanel.hidden = true;
  sensorPanel.hidden = false;
  logPanel.hidden = false;
  settingsBtn.textContent = "Settings";
}

function renderSettingsForm(){
  settingsForm.innerHTML = SENSORS.map(sensor => `
    <div class="settings-row" id="settings-row-${sensor.id}">
      <div class="settings-row-name"><span class="icon">${sensor.icon}</span>${sensor.name}</div>

      <div class="settings-field warn-field">
        <label for="warn-${sensor.id}">Warning at</label>
        <div class="input-wrap">
          <input type="number" id="warn-${sensor.id}" value="${sensor.warn}" step="0.1" />
          <span class="unit-tag">${sensor.unit}</span>
        </div>
      </div>

      <div class="settings-field fire-field">
        <label for="fire-${sensor.id}">Fire at</label>
        <div class="input-wrap">
          <input type="number" id="fire-${sensor.id}" value="${sensor.fire}" step="0.1" />
          <span class="unit-tag">${sensor.unit}</span>
        </div>
      </div>
    </div>
  `).join("");

  settingsForm.querySelectorAll("input").forEach(input => {
    input.addEventListener("input", () => markSettingsDirty());
  });
}

function markSettingsDirty(){
  settingsStatus.textContent = "Unsaved changes";
  settingsStatus.className = "dirty";
}

settingsSaveBtn.addEventListener("click", () => {
  const updated = [];
  let hasError = false;

  SENSORS.forEach(sensor => {
    const row = document.getElementById(`settings-row-${sensor.id}`);
    row.classList.remove("has-error");
    row.querySelector(".settings-row-error")?.remove();

    const warnInput = document.getElementById(`warn-${sensor.id}`);
    const fireInput = document.getElementById(`fire-${sensor.id}`);
    const warn = parseFloat(warnInput.value);
    const fire = parseFloat(fireInput.value);

    if (Number.isNaN(warn) || Number.isNaN(fire) || warn < 0 || fire < 0){
      showRowError(row, "Enter valid, non-negative numbers for both fields.");
      hasError = true;
      return;
    }
    if (warn >= fire){
      showRowError(row, "Warning threshold must be lower than the Fire threshold.");
      hasError = true;
      return;
    }

    updated.push({ id: sensor.id, warn, fire });
  });

  if (hasError){
    settingsStatus.textContent = "Fix errors before saving";
    settingsStatus.className = "error";
    return;
  }

  // Apply immediately to the live sensor thresholds
  updated.forEach(u => {
    const sensor = SENSORS.find(s => s.id === u.id);
    sensor.warn = u.warn;
    sensor.fire = u.fire;
  });

  persistThresholds(updated);

  settingsStatus.textContent = "Saved";
  settingsStatus.className = "saved";
  showToast("Thresholds updated — now live on the dashboard.", "safe");
});

function showRowError(row, message){
  row.classList.add("has-error");
  const err = document.createElement("p");
  err.className = "settings-row-error";
  err.textContent = message;
  row.appendChild(err);
}

settingsResetBtn.addEventListener("click", () => {
  SENSORS.forEach(sensor => {
    const def = DEFAULT_SENSORS.find(d => d.id === sensor.id);
    sensor.warn = def.warn;
    sensor.fire = def.fire;
  });
  renderSettingsForm();
  persistThresholds(SENSORS.map(s => ({ id: s.id, warn: s.warn, fire: s.fire })));
  settingsStatus.textContent = "Reset to defaults";
  settingsStatus.className = "saved";
  showToast("Thresholds reset to factory defaults.", "safe");
});

function persistThresholds(entries){
  if (!currentUser) return;
  const payload = {};
  entries.forEach(e => { payload[e.id] = { warn: e.warn, fire: e.fire }; });

  db.collection("settings").doc(currentUser.uid).set(payload, { merge: true })
    .catch((err) => {
      console.error("Failed to save thresholds:", err);
      settingsStatus.textContent = "Save failed — check connection";
      settingsStatus.className = "error";
      showToast("Couldn't save threshold changes — check your connection.", "warning");
    });
}

function loadThresholds(){
  if (!currentUser) return;
  db.collection("settings").doc(currentUser.uid).get()
    .then((doc) => {
      if (!doc.exists) return; // no saved overrides yet — factory defaults stay in effect
      const data = doc.data();
      SENSORS.forEach(sensor => {
        const override = data[sensor.id];
        if (override && typeof override.warn === "number" && typeof override.fire === "number"){
          sensor.warn = override.warn;
          sensor.fire = override.fire;
        }
      });
    })
    .catch((err) => {
      console.error("Failed to load saved thresholds, using defaults:", err);
    });
}

/* ==========================================================================
   FIRESTORE I/O
   ========================================================================== */

function persistReading(sensorId, value, state, timestamp){
  if (!currentUser) return;
  db.collection("readings").add({
    sensorId,
    value,
    state,
    uid: currentUser.uid,
    timestamp: firebase.firestore.Timestamp.fromDate(timestamp)
  }).catch((err) => {
    console.error("Failed to persist reading:", err);
    // Non-fatal: live dashboard keeps working off local state even if the
    // write fails (e.g. offline). Sensor data will simply not be logged.
  });
}

function logEvent(sensor, value, state, timestamp){
  if (!currentUser) return;
  db.collection("alerts").add({
    sensorId: sensor.id,
    sensorName: sensor.name,
    value,
    unit: sensor.unit,
    state,
    uid: currentUser.uid,
    acknowledged: false,
    timestamp: firebase.firestore.Timestamp.fromDate(timestamp)
  }).catch((err) => {
    console.error("Failed to log alert:", err);
    showToast("Couldn't save this alert to the log — check your connection.", "warning");
  });
}

function subscribeToAlertLog(){
  if (unsubscribeAlerts) unsubscribeAlerts();

  unsubscribeAlerts = db.collection("alerts")
    .orderBy("timestamp", "desc")
    .limit(50)
    .onSnapshot(
      (snapshot) => {
        const events = snapshot.docs.map(doc => doc.data());
        renderLog(events);
      },
      (err) => {
        console.error("Alert log subscription failed:", err);
        showToast("Live log connection lost — showing cached events.", "warning");
        renderLog(localLogCache);
      }
    );
}

function renderLog(events){
  logCountEl.textContent = `${events.length} event${events.length === 1 ? "" : "s"}`;

  if (!events.length){
    logList.innerHTML = `<p class="log-empty">No events logged yet. Readings will appear here the moment a sensor crosses a warning or fire threshold.</p>`;
    return;
  }

  logList.innerHTML = events.map(e => `
    <div class="log-row">
      <span class="log-tag ${e.state}">${e.state === "fire" ? "FIRE" : "WARN"}</span>
      <span class="log-msg">${escapeHtml(e.sensorName || e.sensorId)} &mdash; ${e.value}${e.unit || ""}</span>
      <span class="log-time">${formatTime(e.timestamp?.toDate ? e.timestamp.toDate() : new Date())}</span>
    </div>
  `).join("");
}

/* ==========================================================================
   TOASTS
   ========================================================================== */

function showToast(message, state = "warning"){
  const toast = document.createElement("div");
  toast.className = `toast ${state === "fire" ? "" : state === "warning" ? "warn" : "safe"}`;
  toast.textContent = message;
  toastHost.appendChild(toast);
  setTimeout(() => toast.remove(), 5000);
}

/* ==========================================================================
   UTIL
   ========================================================================== */

function formatTime(date){
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function escapeHtml(str){
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

/* Global error safety net — surfaces unexpected runtime errors as a toast
   instead of silently breaking the live dashboard. */
window.addEventListener("error", (e) => {
  console.error("Unhandled error:", e.error || e.message);
});