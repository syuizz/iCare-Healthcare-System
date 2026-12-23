//======================================
// iCare Nurse Dashboard
// Cloud-Synced (Any Network: Phone + Laptop) + LocalStorage + Excel + ESP32 WebSocket + Voice TTS + QR Status View
// Rooms 101-103 | Per-room voice | Room status | Multi-Resolve Alternatives
// (Patient Name & Room Number only — no Patient ID or Ward)
//======================================

// 1. CLOUD SYNC (Works on ANY network — phone & laptop share the same data)
const FIREBASE_DB_URL = "https://icare-86db0-default-rtdb.asia-southeast1.firebasedatabase.app";
const CLOUD_POLL_MS = 2000;

// 2. LOCAL ESP32-S3 WEBSOCKET (Works when browser is on the same Wi-Fi/AP as ESP32-S3)
const DEFAULT_ESP32_IP = "10.165.245.40"; // Replace .40 with the IP printed by ESP32 Serial Monitor
const ESP32_WS_PORT = 81;
const ESP32_MDNS_HOST = "icare.local";    // Optional: works if ESP32 uses MDNS.begin("icare")

const WS_CONNECT_TIMEOUT_MS = 3500;
const WS_RECONNECT_BASE_MS = 2000;
const WS_RECONNECT_MAX_MS = 10000;
const WS_PING_INTERVAL_MS = 15000;

// Detect if opened via QR Code (read-only live status page for anyone who scans)
const URL_PARAMS = new URLSearchParams(window.location.search);
const IS_QR_VIEW = URL_PARAMS.get("qr") === "1" || URL_PARAMS.get("view") === "status";
const QR_ROOM_FILTER = URL_PARAMS.get("room") ? String(URL_PARAMS.get("room")).trim() : "";

let esp32Ip = localStorage.getItem("iCareESP32IP") || DEFAULT_ESP32_IP;
let voiceEnabled = localStorage.getItem("iCareVoiceEnabled") !== "false";
let activeEspRoom = localStorage.getItem("iCareActiveEspRoom") || "101";

let esp32Socket = null;
let reconnectTimer = null;
let connectTimeoutTimer = null;
let pingIntervalTimer = null;
let reconnectAttempts = 0;
let candidateIndex = 0;
let isManualReconnect = false;
let pendingEspQueue = [];

let cloudSyncTimer = null;
let cloudOnline = false;
let lastCloudHash = "";

// ======================================
// ROOMS 101 - 103 (same as Patient + Nurse ESP32 sketches)
// ======================================
const ROOMS = ["101", "102", "103"];
const CMD_STATUS = 10;          // Room status query ("Room 1/2/3 status") - no voice on dashboard
const STATUS_FLASH_MS = 6000;   // Same time as Nurse OLED status view
let roomStatusFlash = {};
let statusFlashTimer = null;

// Each room has its own voice character so nurses can tell rooms apart by ear
const ROOM_VOICE = {
    "101": { pitch: 1.0, rate: 0.95 },
    "102": { pitch: 0.8, rate: 0.95 },
    "103": { pitch: 1.25, rate: 0.95 }
};

function isValidRoom(room) {
    return ROOMS.includes(String(room).trim());
}

// "101" -> "one oh one" so the voice reads the room number clearly
function roomToSpeech(room) {
    const words = {
        "0": "oh", "1": "one", "2": "two", "3": "three", "4": "four",
        "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine"
    };
    return String(room).split("").map(ch => words[ch] || ch).join(" ");
}

// Initialize patient & call data
let patients = JSON.parse(localStorage.getItem("iCarePatients")) || [];
let calls = JSON.parse(localStorage.getItem("iCareCalls")) || [];

// Chart instances
let requestTypeChart = null;
let requestStatusChart = null;

// Save Data (LocalStorage + Cloud Sync)
function saveData(pushToCloud = true) {
    localStorage.setItem("iCarePatients", JSON.stringify(patients));
    localStorage.setItem("iCareCalls", JSON.stringify(calls));
    if (pushToCloud && !IS_QR_VIEW) {
        pushCloudState();
    }
}

// ======================================
// CLOUD SYNC ENGINE (ANY NETWORK: PHONE + LAPTOP)
// ======================================
function isCloudConfigured() {
    return /^https?:\/\/.+/i.test(FIREBASE_DB_URL.trim());
}

function getCloudUrl() {
    return FIREBASE_DB_URL.trim().replace(/\/+$/, "") + "/icare.json";
}

function computeStateHash(p, c) {
    try {
        return JSON.stringify({ patients: p || [], calls: c || [] });
    } catch (e) {
        return "";
    }
}

async function pushCloudState() {
    if (!isCloudConfigured() || IS_QR_VIEW) return;
    try {
        const payload = {
            patients: patients,
            calls: calls,
            activeRoom: activeEspRoom,
            updatedAt: Date.now()
        };
        const res = await fetch(getCloudUrl(), {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        if (res.ok) {
            lastCloudHash = computeStateHash(patients, calls);
            setCloudBadgeState("connected", "Cloud: Synced");
        } else {
            setCloudBadgeState("disconnected", "Cloud: Error");
        }
    } catch (err) {
        setCloudBadgeState("disconnected", "Cloud: Offline");
    }
}

async function pullCloudState() {
    if (!isCloudConfigured()) {
        setCloudBadgeState("disabled", "Cloud: Local Only");
        return;
    }
    try {
        const res = await fetch(getCloudUrl(), { cache: "no-store" });
        if (!res.ok) {
            setCloudBadgeState("disconnected", "Cloud: Error");
            if (IS_QR_VIEW) renderQRStatusView("Cloud connection error. Please retry.");
            return;
        }
        const data = await res.json();
        setCloudBadgeState("connected", "Cloud: Synced");

        if (!data) {
            // Initialize cloud with current local data on first run (nurse dashboard only)
            if (!IS_QR_VIEW && (patients.length > 0 || calls.length > 0)) {
                pushCloudState();
            }
            if (IS_QR_VIEW) renderQRStatusView();
            return;
        }

        const remotePatients = Array.isArray(data.patients) ? data.patients : [];
        const remoteCalls = Array.isArray(data.calls) ? data.calls : [];
        const remoteHash = computeStateHash(remotePatients, remoteCalls);

        if (remoteHash !== lastCloudHash) {
            // Detect newly added pending calls so other devices can announce them
            const prevPendingKeys = new Set(
                calls.filter(c => c.status === "Pending").map(c => `${c.room}|${c.type}|${c.time}`)
            );
            const isFirstPull = !cloudOnline;

            patients = remotePatients;
            calls = remoteCalls;
            if (data.activeRoom && isValidRoom(data.activeRoom)) {
                activeEspRoom = String(data.activeRoom);
                localStorage.setItem("iCareActiveEspRoom", activeEspRoom);
            }
            lastCloudHash = remoteHash;
            saveData(false);

            if (IS_QR_VIEW) {
                renderQRStatusView();
            } else {
                refreshDashboard();

                if (!isFirstPull) {
                    calls.forEach(c => {
                        const key = `${c.room}|${c.type}|${c.time}`;
                        if (c.status === "Pending" && !prevPendingKeys.has(key)) {
                            speakDashboardAlert(c);
                        }
                    });
                }
            }
        } else if (IS_QR_VIEW && !cloudOnline) {
            renderQRStatusView();
        }
        cloudOnline = true;
    } catch (err) {
        setCloudBadgeState("disconnected", "Cloud: Offline");
        if (IS_QR_VIEW) renderQRStatusView("Offline — waiting for internet connection...");
    }
}

function startCloudSync() {
    if (cloudSyncTimer) clearInterval(cloudSyncTimer);
    if (!isCloudConfigured()) {
        setCloudBadgeState("disabled", "Cloud: Local Only");
        return;
    }
    setCloudBadgeState("connecting", "Cloud: Syncing...");
    pullCloudState();
    cloudSyncTimer = setInterval(pullCloudState, CLOUD_POLL_MS);
}

function setCloudBadgeState(state, text) {
    const pill = document.getElementById("cloudSyncPill");
    const label = document.getElementById("cloudSyncText");
    if (!pill || !label) return;
    label.textContent = text;

    if (state === "connected") {
        pill.style.background = "#f0fdf4";
        pill.style.borderColor = "#86efac";
        pill.style.color = "#15803d";
    } else if (state === "connecting") {
        pill.style.background = "#fffbeb";
        pill.style.borderColor = "#fde68a";
        pill.style.color = "#b45309";
    } else if (state === "disabled") {
        pill.style.background = "#f1f5f9";
        pill.style.borderColor = "#cbd5e1";
        pill.style.color = "#475569";
    } else {
        pill.style.background = "#fef2f2";
        pill.style.borderColor = "#fecaca";
        pill.style.color = "#b91c1c";
    }
}

// ======================================
// QR CODE GENERATOR & PUBLIC READ-ONLY STATUS VIEW
// ======================================
function buildQrStatusUrl(room = "") {
    const url = new URL(window.location.href);
    url.search = "";
    url.hash = "";
    url.searchParams.set("qr", "1");
    if (room && isValidRoom(room)) {
        url.searchParams.set("room", String(room).trim());
    }
    return url.toString();
}

function openQRModal(room = "") {
    const existing = document.getElementById("icareQrModal");
    if (existing) existing.remove();

    const targetRoom = room && isValidRoom(room) ? String(room).trim() : "";
    const qrUrl = buildQrStatusUrl(targetRoom);
    const titleText = targetRoom ? `Room ${targetRoom} Live Status QR` : "All Rooms Live Status QR";

    const modal = document.createElement("div");
    modal.id = "icareQrModal";
    modal.style.cssText = [
        "position:fixed",
        "inset:0",
        "background:rgba(15,23,42,0.55)",
        "display:flex",
        "align-items:center",
        "justify-content:center",
        "z-index:9999",
        "padding:16px"
    ].join(";");

    modal.innerHTML = `
        <div style="background:#ffffff;border-radius:16px;padding:24px;max-width:380px;width:100%;text-align:center;box-shadow:0 20px 45px rgba(0,0,0,0.25);font-family:system-ui,-apple-system,sans-serif;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
                <strong style="font-size:18px;color:#0f172a;">${titleText}</strong>
                <button type="button" id="closeQrModalBtn" style="border:none;background:#f1f5f9;color:#334155;width:32px;height:32px;border-radius:999px;cursor:pointer;font-weight:700;">✕</button>
            </div>
            <p style="font-size:13px;color:#64748b;margin:0 0 14px;">
                Anyone who scans this QR code can view live patient status (read-only) on any network.
            </p>
            <div style="display:flex;justify-content:center;gap:6px;flex-wrap:wrap;margin-bottom:14px;">
                <button type="button" class="qr-room-tab" data-room="" style="padding:5px 10px;border-radius:999px;border:1px solid #cbd5e1;background:${!targetRoom ? "#2563eb" : "#f8fafc"};color:${!targetRoom ? "#ffffff" : "#334155"};font-size:12px;font-weight:600;cursor:pointer;">All Rooms</button>
                ${ROOMS.map(r => `
                    <button type="button" class="qr-room-tab" data-room="${r}" style="padding:5px 10px;border-radius:999px;border:1px solid #cbd5e1;background:${targetRoom === r ? "#2563eb" : "#f8fafc"};color:${targetRoom === r ? "#ffffff" : "#334155"};font-size:12px;font-weight:600;cursor:pointer;">Room ${r}</button>
                `).join("")}
            </div>
            <div id="icareQrCanvasBox" style="display:flex;justify-content:center;padding:16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;margin-bottom:14px;"></div>
            <div style="font-size:11px;color:#475569;word-break:break-all;background:#f1f5f9;padding:8px 10px;border-radius:8px;margin-bottom:14px;">
                ${qrUrl}
            </div>
            <div style="display:flex;gap:8px;justify-content:center;">
                <button type="button" id="copyQrLinkBtn" style="padding:8px 14px;border-radius:8px;border:none;background:#2563eb;color:#ffffff;font-weight:600;font-size:13px;cursor:pointer;">
                    Copy Link
                </button>
                <a href="${qrUrl}" target="_blank" rel="noopener" style="padding:8px 14px;border-radius:8px;border:1px solid #cbd5e1;background:#ffffff;color:#0f172a;font-weight:600;font-size:13px;text-decoration:none;">
                    Open View
                </a>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    const qrBox = document.getElementById("icareQrCanvasBox");
    if (typeof QRCode !== "undefined" && qrBox) {
        new QRCode(qrBox, {
            text: qrUrl,
            width: 200,
            height: 200,
            colorDark: "#0f172a",
            colorLight: "#ffffff",
            correctLevel: QRCode.CorrectLevel.H
        });
    } else if (qrBox) {
        const img = document.createElement("img");
        img.src = `https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(qrUrl)}`;
        img.alt = "Patient Status QR Code";
        img.width = 200;
        img.height = 200;
        qrBox.appendChild(img);
    }

    document.getElementById("closeQrModalBtn").addEventListener("click", () => modal.remove());
    modal.addEventListener("click", (e) => {
        if (e.target === modal) modal.remove();
    });
    document.getElementById("copyQrLinkBtn").addEventListener("click", () => {
        if (navigator.clipboard) {
            navigator.clipboard.writeText(qrUrl).then(() => alert("QR Status link copied!"));
        } else {
            prompt("Copy this link:", qrUrl);
        }
    });
    modal.querySelectorAll(".qr-room-tab").forEach(btn => {
        btn.addEventListener("click", () => openQRModal(btn.getAttribute("data-room")));
    });
}

function renderQRStatusView(statusMessage = "") {
    const roomsToShow = (QR_ROOM_FILTER && isValidRoom(QR_ROOM_FILTER)) ? [QR_ROOM_FILTER] : ROOMS;
    const nowText = new Date().toLocaleTimeString();

    const cardsHtml = roomsToShow.map(room => {
        const patient = patients.find(p => String(p.room).trim() === room);
        const pending = calls.filter(c => c.status === "Pending" && String(c.room) === room);
        const recent = calls.filter(c => String(c.room) === room).slice(0, 5);

        const hasEmergency = pending.some(c => c.type === "Emergency");
        const hasPending = pending.length > 0;

        let borderColor = "#86efac";
        let bg = "#f0fdf4";
        let statusLabel = "All Clear";
        let statusColor = "#15803d";

        if (hasEmergency) {
            borderColor = "#ef4444";
            bg = "#fef2f2";
            statusLabel = "Emergency Alert";
            statusColor = "#b91c1c";
        } else if (hasPending) {
            borderColor = "#f59e0b";
            bg = "#fffbeb";
            statusLabel = "Assistance Requested";
            statusColor = "#b45309";
        }

        const pendingTags = pending.length === 0
            ? `<span style="display:inline-block;padding:4px 12px;border-radius:999px;background:#dcfce7;color:#15803d;font-size:13px;font-weight:700;">No Active Calls</span>`
            : pending.map(c => {
                const cBg = c.type === "Emergency" ? "#fee2e2" : (c.type === "Toilet Assistance" ? "#fef3c7" : "#dbeafe");
                const cColor = c.type === "Emergency" ? "#b91c1c" : (c.type === "Toilet Assistance" ? "#b45309" : "#1d4ed8");
                return `<span style="display:inline-block;padding:4px 12px;border-radius:999px;background:${cBg};color:${cColor};font-size:13px;font-weight:700;margin:2px 4px 2px 0;">${c.type}</span>`;
            }).join("");

        const recentHtml = recent.length === 0
            ? `<p style="margin:6px 0 0;font-size:13px;color:#64748b;">No recent requests.</p>`
            : `<ul style="margin:8px 0 0;padding-left:18px;font-size:13px;color:#334155;">
                ${recent.map(r => `<li style="margin-bottom:4px;"><strong>${r.type}</strong> — ${r.status} <span style="color:#64748b;">(${r.time})</span></li>`).join("")}
               </ul>`;

        return `
            <div style="background:${bg};border:2px solid ${borderColor};border-radius:16px;padding:20px;margin-bottom:16px;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                    <h2 style="margin:0;font-size:22px;color:#0f172a;">Room ${room}</h2>
                    <span style="font-size:13px;font-weight:700;color:${statusColor};">${statusLabel}</span>
                </div>
                <p style="margin:6px 0 12px;font-size:15px;color:#334155;">
                    Patient: <strong>${patient ? patient.name : "No patient registered"}</strong>
                </p>
                <div style="margin-bottom:12px;">${pendingTags}</div>
                <div style="border-top:1px solid rgba(15,23,42,0.08);padding-top:10px;">
                    <strong style="font-size:12px;text-transform:uppercase;letter-spacing:0.04em;color:#475569;">Recent Activity</strong>
                    ${recentHtml}
                </div>
            </div>
        `;
    }).join("");

    document.body.style.cssText = "margin:0;background:#f8fafc;font-family:system-ui,-apple-system,sans-serif;color:#0f172a;";
    document.body.innerHTML = `
        <div style="max-width:600px;margin:0 auto;padding:20px 16px;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:8px;">
                <div>
                    <h1 style="margin:0;font-size:22px;color:#0f172a;">iCare Live Patient Status</h1>
                    <p style="margin:4px 0 0;font-size:13px;color:#64748b;">Read-only view • Auto-updates every 2s • Last checked: ${nowText}</p>
                </div>
                <button type="button" id="cloudSyncPill" style="padding:6px 12px;border-radius:999px;border:1px solid #86efac;background:#f0fdf4;color:#15803d;font-size:12px;font-weight:600;cursor:pointer;">
                    <span id="cloudSyncText">Cloud: Synced</span>
                </button>
            </div>
            ${statusMessage ? `<div style="padding:10px 14px;border-radius:10px;background:#fef2f2;color:#b91c1c;font-size:13px;margin-bottom:14px;">${statusMessage}</div>` : ""}
            ${cardsHtml}
        </div>
    `;

    const pill = document.getElementById("cloudSyncPill");
    if (pill) pill.addEventListener("click", pullCloudState);
}

// ======================================
// VOICE ANNOUNCEMENT (ROOM NUMBER ONLY)
// ======================================
let speechQueue = [];
let speechBusy = false;

function processSpeechQueue() {
    if (!voiceEnabled || !("speechSynthesis" in window)) {
        speechQueue = [];
        speechBusy = false;
        return;
    }
    if (speechQueue.length === 0) {
        speechBusy = false;
        return;
    }

    speechBusy = true;
    const item = speechQueue.shift();
    const utterance = new SpeechSynthesisUtterance(item.text);
    utterance.lang = "en-US";
    utterance.rate = item.rate;
    utterance.pitch = item.pitch;
    utterance.volume = 1.0;
    utterance.onend = processSpeechQueue;
    utterance.onerror = processSpeechQueue;
    window.speechSynthesis.speak(utterance);
}

function queueSpeech(text, room, priority = false) {
    if (!voiceEnabled || !("speechSynthesis" in window)) return;

    const profile = ROOM_VOICE[String(room)] || { pitch: 1.0, rate: 1.0 };
    const item = { text, pitch: profile.pitch, rate: profile.rate };

    if (priority) speechQueue.unshift(item);
    else speechQueue.push(item);

    if (speechQueue.length > 12) speechQueue.length = 12;
    if (!speechBusy) processSpeechQueue();
}

function speakDashboardAlert(call) {
    const roomSpeech = roomToSpeech(call.room);
    const message = call.type === "Emergency"
        ? `Emergency alert! Room ${roomSpeech} needs emergency assistance.`
        : `Attention. Room ${roomSpeech} requests ${call.type}.`;

    queueSpeech(message, call.room, call.type === "Emergency");
}

function speakStatusConfirmation(text, room) {
    queueSpeech(text, room || activeEspRoom, false);
}

function toggleVoiceAlerts() {
    voiceEnabled = !voiceEnabled;
    localStorage.setItem("iCareVoiceEnabled", String(voiceEnabled));
    updateVoiceBadgeState();

    if ("speechSynthesis" in window) {
        window.speechSynthesis.cancel();
        speechQueue = [];
        speechBusy = false;
    }
    if (voiceEnabled) {
        queueSpeech("Voice alerts enabled.", activeEspRoom, false);
    }
}

function updateVoiceBadgeState() {
    const btn = document.getElementById("voiceAlertPill");
    if (!btn) return;

    if (voiceEnabled) {
        btn.style.background = "#eff6ff";
        btn.style.borderColor = "#93c5fd";
        btn.style.color = "#1d4ed8";
        btn.innerHTML = `<i class="fa-solid fa-volume-high"></i><span>Voice: ON</span>`;
    } else {
        btn.style.background = "#f1f5f9";
        btn.style.borderColor = "#cbd5e1";
        btn.style.color = "#475569";
        btn.innerHTML = `<i class="fa-solid fa-volume-xmark"></i><span>Voice: OFF</span>`;
    }
}

// ======================================
// ESP32-S3 WEBSOCKET & AUTO-CONNECT ENGINE
// ======================================
const ESP32_CMD_TO_TYPE = {
    2: "Food & Water",       // CMD_FOOD_WATER
    3: "Emergency",          // CMD_EMERGENCY
    5: "Toilet Assistance"   // CMD_TOILET
};

const TYPE_TO_ESP32_CMD = {
    "Food & Water": 2,
    "General Request": 2,
    "Emergency": 3,
    "Toilet Assistance": 5
};

function cleanHostInput(raw) {
    return String(raw || "")
        .trim()
        .replace(/^wss?:\/\//i, "")
        .replace(/^https?:\/\//i, "")
        .replace(/:\d+.*$/, "")
        .replace(/\/.*$/, "");
}

function getEsp32Candidates() {
    const list = [];
    const add = (host) => {
        const cleaned = cleanHostInput(host);
        if (cleaned && cleaned !== "localhost" && cleaned !== "127.0.0.1" && !list.includes(cleaned)) {
            list.push(cleaned);
        }
    };

    add(esp32Ip);
    if (window.location.hostname) {
        add(window.location.hostname);
    }
    add(DEFAULT_ESP32_IP);
    add(ESP32_MDNS_HOST);

    return list;
}

function clearEsp32Timers() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (connectTimeoutTimer) {
        clearTimeout(connectTimeoutTimer);
        connectTimeoutTimer = null;
    }
    if (pingIntervalTimer) {
        clearInterval(pingIntervalTimer);
        pingIntervalTimer = null;
    }
}

function startEsp32Ping() {
    if (pingIntervalTimer) clearInterval(pingIntervalTimer);
    pingIntervalTimer = setInterval(() => {
        if (esp32Socket && esp32Socket.readyState === WebSocket.OPEN) {
            try {
                esp32Socket.send(JSON.stringify({ action: "ping" }));
            } catch (e) {
                console.warn("[iCare WS] Ping failed, reconnecting...");
                scheduleReconnect(true);
            }
        }
    }, WS_PING_INTERVAL_MS);
}

function scheduleReconnect(tryNextCandidate = false) {
    if (reconnectTimer) return;

    const candidates = getEsp32Candidates();
    if (tryNextCandidate && candidates.length > 1) {
        candidateIndex = (candidateIndex + 1) % candidates.length;
    }

    const delay = isManualReconnect
        ? 300
        : Math.min(WS_RECONNECT_BASE_MS * Math.pow(1.25, reconnectAttempts), WS_RECONNECT_MAX_MS);

    isManualReconnect = false;
    reconnectAttempts++;

    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectESP32();
    }, delay);
}

function connectESP32(forceHost = null) {
    if (IS_QR_VIEW) return;
    clearEsp32Timers();

    if (forceHost) {
        esp32Ip = cleanHostInput(forceHost);
        localStorage.setItem("iCareESP32IP", esp32Ip);
        candidateIndex = 0;
        reconnectAttempts = 0;
    }

    if (esp32Socket) {
        try {
            esp32Socket.onopen = null;
            esp32Socket.onmessage = null;
            esp32Socket.onclose = null;
            esp32Socket.onerror = null;
            esp32Socket.close();
        } catch (e) {}
        esp32Socket = null;
    }

    const candidates = getEsp32Candidates();
    const targetHost = candidates[candidateIndex % candidates.length] || DEFAULT_ESP32_IP;
    const wsUrl = `ws://${targetHost}:${ESP32_WS_PORT}`;

    setWSBadgeState("connecting", `ESP32: Connecting (${targetHost})...`);

    let settled = false;

    try {
        esp32Socket = new WebSocket(wsUrl);
    } catch (err) {
        setWSBadgeState("disconnected", `ESP32: Invalid IP (${targetHost})`);
        scheduleReconnect(true);
        return;
    }

    connectTimeoutTimer = setTimeout(() => {
        if (!settled && esp32Socket && esp32Socket.readyState !== WebSocket.OPEN) {
            settled = true;
            try { esp32Socket.close(); } catch (e) {}
            setWSBadgeState("disconnected", `ESP32: Retrying (${targetHost})...`);
            scheduleReconnect(true);
        }
    }, WS_CONNECT_TIMEOUT_MS);

    esp32Socket.onopen = () => {
        settled = true;
        clearTimeout(connectTimeoutTimer);
        connectTimeoutTimer = null;

        esp32Ip = targetHost;
        reconnectAttempts = 0;
        candidateIndex = 0;
        localStorage.setItem("iCareESP32IP", esp32Ip);

        setWSBadgeState("connected", `ESP32: Live (${esp32Ip})`);
        syncActiveRoomToESP32();
        flushPendingEspQueue();
        startEsp32Ping();
    };

    esp32Socket.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            if (data.action === "pong") return;
            handleESP32Message(data);
        } catch (err) {
            console.error("[iCare WS] Invalid JSON:", event.data);
        }
    };

    esp32Socket.onclose = () => {
        clearEsp32Timers();
        if (!settled) {
            settled = true;
            setWSBadgeState("disconnected", `ESP32: Offline (${targetHost}) — Auto-retrying...`);
            scheduleReconnect(true);
        } else {
            setWSBadgeState("disconnected", `ESP32: Lost link (${targetHost}) — Auto-retrying...`);
            scheduleReconnect(false);
        }
    };

    esp32Socket.onerror = (err) => {
        console.warn("[iCare WS] Socket error on", targetHost, err);
    };
}

window.addEventListener("online", () => {
    if (!IS_QR_VIEW && (!esp32Socket || esp32Socket.readyState !== WebSocket.OPEN)) {
        reconnectAttempts = 0;
        connectESP32();
    }
    if (isCloudConfigured()) {
        pullCloudState();
    }
});

document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
        if (!IS_QR_VIEW && (!esp32Socket || esp32Socket.readyState !== WebSocket.OPEN)) {
            reconnectAttempts = 0;
            connectESP32();
        }
        if (isCloudConfigured()) {
            pullCloudState();
        }
    }
});

function renderTopbarControls() {
    const topbar = document.querySelector(".topbar");
    if (!topbar || document.getElementById("esp32StatusPill")) return;

    const controlsWrap = document.createElement("div");
    controlsWrap.style.cssText = "display:flex;align-items:center;gap:10px;flex-wrap:wrap;";

    // Active ESP32 Room Selector Dropdown (Rooms 101-103)
    const roomWrap = document.createElement("div");
    roomWrap.style.cssText = [
        "padding: 6px 12px",
        "border-radius: 999px",
        "border: 1px solid #c4b5fd",
        "background: #f5f3ff",
        "color: #5b21b6",
        "font-weight: 600",
        "font-size: 13px",
        "display: inline-flex",
        "align-items: center",
        "gap: 6px"
    ].join(";");
    roomWrap.innerHTML = `<i class="fa-solid fa-door-open"></i><span>ESP32 Node:</span>`;

    const roomSelect = document.createElement("select");
    roomSelect.id = "esp32RoomSelect";
    roomSelect.title = "Select which Room (101-103) this dashboard is focused on";
    roomSelect.style.cssText = "border:none;background:transparent;color:#5b21b6;font-weight:700;font-size:13px;cursor:pointer;outline:none;";
    roomSelect.addEventListener("change", (e) => {
        setActiveRoom(e.target.value);
    });
    roomWrap.appendChild(roomSelect);

    // QR Code Status Share Button
    const qrPill = document.createElement("button");
    qrPill.id = "qrStatusPill";
    qrPill.type = "button";
    qrPill.title = "Show QR code so anyone can view live patient status (read-only)";
    qrPill.style.cssText = [
        "padding: 8px 14px",
        "border-radius: 999px",
        "border: 1px solid #cbd5e1",
        "background: #ffffff",
        "color: #0f172a",
        "font-weight: 600",
        "font-size: 13px",
        "cursor: pointer",
        "display: inline-flex",
        "align-items: center",
        "gap: 6px"
    ].join(";");
    qrPill.innerHTML = `<i class="fa-solid fa-qrcode"></i><span>QR Status</span>`;
    qrPill.addEventListener("click", () => openQRModal(""));

    // Quick Resolve Next Priority Button
    const quickResolvePill = document.createElement("button");
    quickResolvePill.id = "quickResolvePill";
    quickResolvePill.type = "button";
    quickResolvePill.title = "Resolve highest-priority pending call (Shortcut: Alt + R)";
    quickResolvePill.style.cssText = [
        "padding: 8px 14px",
        "border-radius: 999px",
        "border: 1px solid #86efac",
        "background: #f0fdf4",
        "color: #15803d",
        "font-weight: 600",
        "font-size: 13px",
        "cursor: pointer",
        "display: inline-flex",
        "align-items: center",
        "gap: 6px"
    ].join(";");
    quickResolvePill.innerHTML = `<i class="fa-solid fa-check"></i><span>Resolve Next (Alt+R)</span>`;
    quickResolvePill.addEventListener("click", resolveHighestPriorityCall);

    // Resolve All Pending Button
    const resolveAllPill = document.createElement("button");
    resolveAllPill.id = "resolveAllPill";
    resolveAllPill.type = "button";
    resolveAllPill.title = "Resolve all pending calls across all rooms (Shortcut: Alt + A)";
    resolveAllPill.style.cssText = [
        "padding: 8px 14px",
        "border-radius: 999px",
        "border: 1px solid #6ee7b7",
        "background: #ecfdf5",
        "color: #047857",
        "font-weight: 600",
        "font-size: 13px",
        "cursor: pointer",
        "display: inline-flex",
        "align-items: center",
        "gap: 6px"
    ].join(";");
    resolveAllPill.innerHTML = `<i class="fa-solid fa-check-double"></i><span>Resolve All (0)</span>`;
    resolveAllPill.addEventListener("click", resolveAllPendingCalls);

    // Voice Alerts Toggle Pill
    const voicePill = document.createElement("button");
    voicePill.id = "voiceAlertPill";
    voicePill.type = "button";
    voicePill.title = "Click to enable or mute spoken nurse alerts";
    voicePill.style.cssText = [
        "padding: 8px 14px",
        "border-radius: 999px",
        "border: 1px solid #93c5fd",
        "background: #eff6ff",
        "color: #1d4ed8",
        "font-weight: 600",
        "font-size: 13px",
        "cursor: pointer",
        "display: inline-flex",
        "align-items: center",
        "gap: 8px"
    ].join(";");
    voicePill.addEventListener("click", toggleVoiceAlerts);

    // Cloud Sync Status Pill
    const cloudPill = document.createElement("button");
    cloudPill.id = "cloudSyncPill";
    cloudPill.type = "button";
    cloudPill.title = "Click to sync now with Cloud Database";
    cloudPill.style.cssText = [
        "padding: 8px 14px",
        "border-radius: 999px",
        "border: 1px solid #cbd5e1",
        "background: #f1f5f9",
        "color: #475569",
        "font-weight: 600",
        "font-size: 13px",
        "cursor: pointer",
        "display: inline-flex",
        "align-items: center",
        "gap: 6px"
    ].join(";");
    cloudPill.innerHTML = `<i class="fa-solid fa-cloud"></i><span id="cloudSyncText">Cloud: Syncing...</span>`;
    cloudPill.addEventListener("click", () => {
        if (!isCloudConfigured()) {
            alert("To sync phone & laptop on any network, paste your Firebase Realtime Database URL into FIREBASE_DB_URL at the top of script.js.");
        } else {
            pullCloudState();
        }
    });

    // ESP32 Connection Status Pill
    const pill = document.createElement("button");
    pill.id = "esp32StatusPill";
    pill.type = "button";
    pill.title = "Click to change ESP32-S3 IP address";
    pill.style.cssText = [
        "padding: 8px 14px",
        "border-radius: 999px",
        "border: 1px solid #cbd5e1",
        "background: #fef2f2",
        "color: #b91c1c",
        "font-weight: 600",
        "font-size: 13px",
        "cursor: pointer",
        "display: inline-flex",
        "align-items: center",
        "gap: 8px"
    ].join(";");
    pill.innerHTML = `<span id="esp32Dot" style="width:9px;height:9px;border-radius:50%;background:#ef4444;display:inline-block;"></span><span id="esp32StatusText">ESP32: Connecting (${esp32Ip})...</span>`;
    pill.addEventListener("click", promptChangeESP32IP);

    controlsWrap.appendChild(roomWrap);
    controlsWrap.appendChild(qrPill);
    controlsWrap.appendChild(quickResolvePill);
    controlsWrap.appendChild(resolveAllPill);
    controlsWrap.appendChild(voicePill);
    controlsWrap.appendChild(cloudPill);
    controlsWrap.appendChild(pill);

    const profile = topbar.querySelector(".nurse-profile");
    if (profile) {
        topbar.insertBefore(controlsWrap, profile);
    } else {
        topbar.appendChild(controlsWrap);
    }

    updateVoiceBadgeState();
    updateRoomSelectorOptions();
    updateTopbarResolveButtons();
}

function setActiveRoom(room) {
    const roomStr = String(room).trim();
    if (!isValidRoom(roomStr)) return;
    activeEspRoom = roomStr;
    localStorage.setItem("iCareActiveEspRoom", activeEspRoom);
    updateRoomSelectorOptions();
    syncActiveRoomToESP32();
    renderRoomOverview();
    pushCloudState();
}

function updateTopbarResolveButtons() {
    const pendingCount = calls.filter(c => c.status === "Pending").length;
    const resolveAllBtn = document.getElementById("resolveAllPill");
    const quickResolveBtn = document.getElementById("quickResolvePill");

    if (resolveAllBtn) {
        resolveAllBtn.innerHTML = `<i class="fa-solid fa-check-double"></i><span>Resolve All (${pendingCount})</span>`;
        resolveAllBtn.style.opacity = pendingCount > 0 ? "1" : "0.55";
    }
    if (quickResolveBtn) {
        quickResolveBtn.style.opacity = pendingCount > 0 ? "1" : "0.55";
    }
}

function updateRoomSelectorOptions() {
    const select = document.getElementById("esp32RoomSelect");
    if (!select) return;

    if (!isValidRoom(activeEspRoom)) {
        activeEspRoom = ROOMS[0];
        localStorage.setItem("iCareActiveEspRoom", activeEspRoom);
    }

    select.innerHTML = "";
    ROOMS.forEach(roomVal => {
        const patient = patients.find(p => String(p.room).trim() === roomVal);
        const opt = document.createElement("option");
        opt.value = roomVal;
        opt.textContent = patient ? `Room ${roomVal} (${patient.name})` : `Room ${roomVal} (no patient)`;
        if (roomVal === String(activeEspRoom).trim()) {
            opt.selected = true;
        }
        select.appendChild(opt);
    });
}

function syncActiveRoomToESP32() {
    if (!esp32Socket || esp32Socket.readyState !== WebSocket.OPEN) return;

    const matched = patients.find(p => String(p.room).trim() === String(activeEspRoom).trim());
    const payload = {
        action: "setRoom",
        roomId: Number(activeEspRoom) || 101,
        patientName: matched ? matched.name : "-"
    };

    esp32Socket.send(JSON.stringify(payload));
}

function setWSBadgeState(state, text) {
    const pill = document.getElementById("esp32StatusPill");
    const dot = document.getElementById("esp32Dot");
    const label = document.getElementById("esp32StatusText");
    if (!pill || !dot || !label) return;

    label.textContent = text;
    if (state === "connected") {
        pill.style.background = "#f0fdf4";
        pill.style.borderColor = "#86efac";
        pill.style.color = "#15803d";
        dot.style.background = "#16a34a";
    } else if (state === "connecting") {
        pill.style.background = "#fffbeb";
        pill.style.borderColor = "#fde68a";
        pill.style.color = "#b45309";
        dot.style.background = "#f59e0b";
    } else {
        pill.style.background = "#fef2f2";
        pill.style.borderColor = "#fecaca";
        pill.style.color = "#b91c1c";
        dot.style.background = "#ef4444";
    }
}

function promptChangeESP32IP() {
    const input = prompt(
        "Enter ESP32-S3 IP address from Arduino Serial Monitor\n(Example: 10.165.245.45 or icare.local):",
        esp32Ip
    );
    if (!input || !input.trim()) return;

    isManualReconnect = true;
    connectESP32(input);
}

function flushPendingEspQueue() {
    if (!esp32Socket || esp32Socket.readyState !== WebSocket.OPEN) return;
    while (pendingEspQueue.length > 0) {
        const msg = pendingEspQueue.shift();
        esp32Socket.send(JSON.stringify(msg));
    }
}

function sendToESP32(roomId, buttonId, state) {
    const payload = {
        roomId: Number(roomId),
        buttonId: Number(buttonId),
        state: Number(state)
    };

    if (esp32Socket && esp32Socket.readyState === WebSocket.OPEN) {
        esp32Socket.send(JSON.stringify(payload));
    } else {
        pendingEspQueue.push(payload);
    }
}

// ======================================
// ROOM STATUS & INCOMING ESP32 MESSAGES
// ======================================
function flashRoomStatus(roomStr) {
    roomStatusFlash[roomStr] = Date.now();
    activeEspRoom = roomStr;
    localStorage.setItem("iCareActiveEspRoom", activeEspRoom);
    updateRoomSelectorOptions();
    renderRoomOverview();

    if (statusFlashTimer) clearTimeout(statusFlashTimer);
    statusFlashTimer = setTimeout(renderRoomOverview, STATUS_FLASH_MS + 150);
}

function handleESP32Message(data) {
    const roomStr = String(data.roomId || activeEspRoom).trim();
    const cmdId = Number(data.buttonId);
    const state = Number(data.state);

    if (!isValidRoom(roomStr)) {
        console.warn("[iCare WS] Ignored message for unknown room:", roomStr);
        return;
    }

    if (cmdId === CMD_STATUS) {
        flashRoomStatus(roomStr);
        return;
    }

    if (state === 0 || state === 2) {
        let updated = false;
        const newStatus = (state === 2 || data.byNurse === true) ? "Resolved" : "Cancelled";

        calls.forEach(call => {
            if (call.status === "Pending" && String(call.room) === roomStr) {
                if (cmdId === 8 || call.espCmdId === cmdId || ESP32_CMD_TO_TYPE[cmdId] === call.type) {
                    call.status = newStatus;
                    call.resolvedAt = new Date().toLocaleTimeString();
                    updated = true;
                }
            }
        });

        if (updated) {
            saveData(true);
            refreshDashboard();
            if (newStatus === "Cancelled") {
                const reqLabel = cmdId === 8 ? "requests" : (ESP32_CMD_TO_TYPE[cmdId] || "request");
                speakStatusConfirmation(`Room ${roomToSpeech(roomStr)} ${reqLabel} cancelled.`, roomStr);
            }
        }
        return;
    }

    if (state === 1) {
        const requestType = ESP32_CMD_TO_TYPE[cmdId];
        if (!requestType) return;

        const alreadyPending = calls.some(call =>
            call.status === "Pending" &&
            String(call.room) === roomStr &&
            (call.espCmdId === cmdId || call.type === requestType)
        );
        if (alreadyPending) return;

        activeEspRoom = roomStr;
        localStorage.setItem("iCareActiveEspRoom", activeEspRoom);

        const matchedPatient = patients.find(p => String(p.room).trim() === roomStr);

        const newCall = {
            patientName: matchedPatient ? matchedPatient.name : "-",
            room: roomStr,
            type: requestType,
            time: new Date().toLocaleString(),
            status: "Pending",
            espCmdId: cmdId
        };

        calls.unshift(newCall);
        saveData(true);
        refreshDashboard();

        speakDashboardAlert(newCall);
    }
}

// ======================================
// ROOM OVERVIEW PANEL (Rooms 101 / 102 / 103 live status)
// ======================================
function renderRoomOverview() {
    let panel = document.getElementById("roomOverview");

    if (!panel) {
        panel = document.createElement("div");
        panel.id = "roomOverview";
        panel.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px;margin:16px 0;";

        const topbar = document.querySelector(".topbar");
        if (topbar && topbar.parentNode) {
            topbar.insertAdjacentElement("afterend", panel);
        } else {
            document.body.prepend(panel);
        }
    }

    const chip = (label, bg, color) =>
        `<span style="display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700;background:${bg};color:${color};margin:2px 4px 2px 0;">${label}</span>`;

    panel.innerHTML = ROOMS.map(room => {
        const pending = calls.filter(c => c.status === "Pending" && String(c.room) === room);
        const hasEmergency = pending.some(c => c.type === "Emergency");
        const hasFood = pending.some(c => c.type === "Food & Water" || c.type === "General Request");
        const hasToilet = pending.some(c => c.type === "Toilet Assistance");
        const patient = patients.find(p => String(p.room).trim() === room);

        const flashing = (Date.now() - (roomStatusFlash[room] || 0)) < STATUS_FLASH_MS;
        const selected = room === String(activeEspRoom).trim();

        let borderColor = "#e2e8f0";
        let bg = "#ffffff";
        if (hasEmergency) { borderColor = "#ef4444"; bg = "#fef2f2"; }
        else if (pending.length > 0) { borderColor = "#f59e0b"; bg = "#fffbeb"; }
        if (flashing) { borderColor = "#7c3aed"; bg = "#f5f3ff"; }

        const chips = pending.length === 0
            ? chip("All clear", "#dcfce7", "#15803d")
            : [
                hasEmergency ? chip("Emergency", "#fee2e2", "#b91c1c") : "",
                hasFood ? chip("Food & Water", "#dbeafe", "#1d4ed8") : "",
                hasToilet ? chip("Toilet", "#fef3c7", "#b45309") : ""
              ].join("");

        return `
        <div class="room-card" onclick="setActiveRoom('${room}')"
             title="Click to focus Room ${room}"
             style="cursor:pointer;border:2px solid ${borderColor};background:${bg};border-radius:14px;padding:14px 16px;${selected ? "box-shadow:0 0 0 3px rgba(124,58,237,0.18);" : ""}">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <strong style="font-size:18px;">Room ${room}</strong>
                <div style="display:flex;align-items:center;gap:6px;">
                    ${flashing ? `<span style="font-size:11px;font-weight:700;color:#6d28d9;">STATUS CHECK</span>` : (selected ? `<span style="font-size:11px;font-weight:700;color:#6d28d9;">ACTIVE NODE</span>` : "")}
                    <button type="button" onclick="event.stopPropagation();openQRModal('${room}');"
                            title="Show QR code for Room ${room}"
                            style="border:1px solid #cbd5e1;background:#ffffff;color:#0f172a;border-radius:8px;padding:3px 7px;cursor:pointer;font-size:12px;">
                        <i class="fa-solid fa-qrcode"></i>
                    </button>
                </div>
            </div>
            <div style="font-size:13px;color:#64748b;margin:4px 0 8px;">
                ${patient ? patient.name : "No patient registered"}
            </div>
            <div>${chips}</div>
        </div>`;
    }).join("");
}

// ======================================
// NURSE RESOLUTION ACTIONS
// ======================================
function resolveCall(index, silent = false) {
    if (!calls[index] || calls[index].status !== "Pending") return;
    const call = calls[index];
    call.status = "Resolved";
    call.resolvedAt = new Date().toLocaleTimeString();

    const cmdId = call.espCmdId || TYPE_TO_ESP32_CMD[call.type];
    if (cmdId) {
        sendToESP32(call.room, cmdId, 2);
    }

    saveData(true);
    refreshDashboard();

    if (!silent) {
        speakStatusConfirmation(`Room ${roomToSpeech(call.room)} ${call.type} resolved.`, call.room);
    }
}

function resolveHighestPriorityCall() {
    const pendingIndices = calls
        .map((call, idx) => ({ call, idx }))
        .filter(item => item.call.status === "Pending");

    if (pendingIndices.length === 0) {
        alert("No pending requests to resolve.");
        return;
    }

    const priorityOrder = { "Emergency": 1, "Food & Water": 2, "General Request": 2, "Toilet Assistance": 3 };
    pendingIndices.sort((a, b) => (priorityOrder[a.call.type] || 9) - (priorityOrder[b.call.type] || 9));

    resolveCall(pendingIndices[0].idx, false);
}

function resolveAllPendingCalls() {
    const pendingCalls = calls.filter(call => call.status === "Pending");
    if (pendingCalls.length === 0) {
        alert("No pending requests to resolve.");
        return;
    }

    const roomsToClear = new Set();
    pendingCalls.forEach(call => {
        call.status = "Resolved";
        call.resolvedAt = new Date().toLocaleTimeString();
        roomsToClear.add(call.room);
    });

    roomsToClear.forEach(room => {
        sendToESP32(room, 8, 2);
    });

    saveData(true);
    refreshDashboard();
    speakStatusConfirmation("All pending requests resolved.", activeEspRoom);
}

document.addEventListener("keydown", function(e) {
    if (IS_QR_VIEW) return;
    if (e.altKey && (e.key === "r" || e.key === "R")) {
        e.preventDefault();
        resolveHighestPriorityCall();
    } else if (e.altKey && (e.key === "a" || e.key === "A")) {
        e.preventDefault();
        resolveAllPendingCalls();
    }
});

// ======================================
// DASHBOARD STATS & CHARTS
// ======================================
function updateDashboard() {
    const totalEl = document.getElementById("totalPatient");
    const activeEl = document.getElementById("activeCalls");
    const emergencyEl = document.getElementById("emergencyCalls");
    const resolvedEl = document.getElementById("resolvedCalls");

    if (totalEl) totalEl.textContent = patients.length;
    if (activeEl) activeEl.textContent = calls.filter(call => call.status === "Pending").length;
    if (emergencyEl) emergencyEl.textContent = calls.filter(call => call.type === "Emergency" && call.status === "Pending").length;
    if (resolvedEl) resolvedEl.textContent = calls.filter(call => call.status === "Resolved").length;
}

function updateRequestCharts() {
    if (typeof Chart === "undefined") return;

    const emergencyCount = calls.filter(call => call.type === "Emergency").length;
    const toiletCount = calls.filter(call => call.type === "Toilet Assistance").length;
    const generalCount = calls.filter(call =>
        call.type === "Food & Water" || call.type === "General Request"
    ).length;

    const pendingCount = calls.filter(call => call.status === "Pending").length;
    const resolvedCount = calls.filter(call => call.status === "Resolved").length;
    const cancelledCount = calls.filter(call => call.status === "Cancelled").length;

    const typeCtx = document.getElementById("requestTypeChart");
    if (typeCtx) {
        if (requestTypeChart) requestTypeChart.destroy();

        requestTypeChart = new Chart(typeCtx, {
            type: "bar",
            data: {
                labels: ["Emergency", "Toilet Assistance", "Food & Water"],
                datasets: [{
                    label: "Number of Requests",
                    data: [emergencyCount, toiletCount, generalCount],
                    backgroundColor: ["#ef4444", "#f59e0b", "#2563eb"],
                    borderRadius: 6
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: false,
                plugins: { legend: { display: false } },
                scales: { y: { beginAtZero: true, ticks: { precision: 0 } } }
            }
        });
    }

    const statusCtx = document.getElementById("requestStatusChart");
    if (statusCtx) {
        if (requestStatusChart) requestStatusChart.destroy();

        requestStatusChart = new Chart(statusCtx, {
            type: "doughnut",
            data: {
                labels: [
                    `Pending (${pendingCount})`,
                    `Resolved (${resolvedCount})`,
                    `Cancelled (${cancelledCount})`
                ],
                datasets: [{
                    data: [pendingCount, resolvedCount, cancelledCount],
                    backgroundColor: ["#f59e0b", "#16a34a", "#94a3b8"],
                    borderWidth: 2,
                    borderColor: "#ffffff"
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: false,
                plugins: { legend: { display: true, position: "top" } }
            }
        });
    }
}

// ======================================
// PATIENT LIST & FORMS (NO PATIENT ID OR WARD)
// ======================================
function displayPatients() {
    const patientList = document.getElementById("patientlist");
    if (!patientList) return;

    const searchInput = document.getElementById("searchPatient");
    const searchValue = searchInput ? searchInput.value.toLowerCase().trim() : "";

    patientList.innerHTML = "";

    const filteredPatients = patients.filter(patient =>
        String(patient.name || "").toLowerCase().includes(searchValue) ||
        String(patient.room || "").toLowerCase().includes(searchValue)
    );

    if (filteredPatients.length === 0) {
        patientList.innerHTML = `
            <tr>
                <td colspan="3" style="text-align:center;">
                    No patients found
                </td>
            </tr>
        `;
        return;
    }

    filteredPatients.forEach(patient => {
        const index = patients.indexOf(patient);
        patientList.innerHTML += `
        <tr>
            <td>${patient.name}</td>
            <td>${patient.room}</td>
            <td>
                <button class="resolve-btn" onclick="deletePatient(${index})">
                    Delete
                </button>
            </td>
        </tr>
        `;
    });
}

function showPatientForm() {
    const name = prompt("Enter Patient Name:");
    if (!name || !name.trim()) return;

    const room = prompt("Enter Room Number (101, 102 or 103):");
    if (!room || !room.trim()) return;
    const roomVal = room.trim();
    if (!isValidRoom(roomVal)) {
        alert("Invalid room. Only Rooms 101, 102 and 103 are available.");
        return;
    }
    if (patients.some(p => String(p.room).trim() === roomVal)) {
        alert(`Room ${roomVal} already has a registered patient.`);
        return;
    }

    patients.push({
        name: name.trim(),
        room: roomVal
    });

    activeEspRoom = roomVal;
    localStorage.setItem("iCareActiveEspRoom", activeEspRoom);

    saveData(true);
    refreshDashboard();
    syncActiveRoomToESP32();

    alert("Patient added successfully!");
}

function deletePatient(index) {
    if (!patients[index]) return;
    if (!confirm("Are you sure want to delete this patient?")) return;
    const room = String(patients[index].room).trim();

    const hasPendingCall = calls.some(call =>
        String(call.room).trim() === room && call.status === "Pending"
    );
    if (hasPendingCall) {
        alert("This room has a pending call. Resolve it first.");
        return;
    }
    patients.splice(index, 1);
    saveData(true);
    refreshDashboard();
    syncActiveRoomToESP32();
}

function displayCalls() {
    const callTable = document.getElementById("callTable");
    if (!callTable) return;

    callTable.innerHTML = "";
    if (calls.length === 0) {
        callTable.innerHTML = `
            <tr>
                <td colspan="6" style="text-align:center;">
                    No patient calls available
                </td>
            </tr>
        `;
        return;
    }

    calls.forEach((call, index) => {
        const statusBadge = call.status === "Resolved"
            ? `<span style="color:#16a34a;font-weight:700;">Resolved${call.resolvedAt ? ` (${call.resolvedAt})` : ""}</span>`
            : call.status === "Cancelled"
            ? `<span style="color:#64748b;font-weight:600;">Cancelled</span>`
            : `<span style="color:#d97706;font-weight:700;">Pending</span>`;

        callTable.innerHTML += `
            <tr>
                <td>${call.patientName || "-"}</td>
                <td>${call.room}</td>
                <td>${call.type}</td>
                <td>${call.time}</td>
                <td>${statusBadge}</td>
                <td>
                    ${
                        call.status === "Pending"
                        ? `<button class="resolve-btn" onclick="resolveCall(${index})">Resolve</button>`
                        : call.status
                    }
                </td>
            </tr>
        `;
    });
}

function showCallForm() {
    if (patients.length === 0) {
        alert("Please register a patient first.");
        return;
    }
    const roomInput = prompt("Enter Room Number (101, 102 or 103):");
    if (!roomInput || !roomInput.trim()) return;
    const roomVal = roomInput.trim();

    if (!isValidRoom(roomVal)) {
        alert("Invalid room. Only Rooms 101, 102 and 103 are available.");
        return;
    }

    const patient = patients.find(p => String(p.room).trim() === roomVal);
    if (!patient) {
        alert(`No patient registered in Room ${roomVal}.`);
        return;
    }

    const type = prompt("Enter request type:\n1. Emergency\n2. Toilet Assistance\n3. Food & Water");
    const categories = {
        "1": "Emergency",
        "2": "Toilet Assistance",
        "3": "Food & Water"
    };
    if (!categories[type]) {
        alert("Invalid request type.");
        return;
    }
    const requestType = categories[type];
    const newCall = {
        patientName: patient.name || "-",
        room: roomVal,
        type: requestType,
        time: new Date().toLocaleString(),
        status: "Pending",
        espCmdId: TYPE_TO_ESP32_CMD[requestType]
    };
    calls.unshift(newCall);
    saveData(true);
    refreshDashboard();
    speakDashboardAlert(newCall);
    alert("Patient call successfully simulated!");
}

function displayEmergencyAlerts() {
    const emergencyList = document.getElementById("emergencyList");
    if (!emergencyList) return;

    emergencyList.innerHTML = "";

    const emergencyEntries = calls
        .map((call, index) => ({ call, index }))
        .filter(item => item.call.type === "Emergency" && item.call.status === "Pending");

    if (emergencyEntries.length === 0) {
        emergencyList.innerHTML = `<p>No active emergency alerts.</p>`;
        return;
    }

    emergencyEntries.forEach(({ call, index }) => {
        emergencyList.innerHTML += `
        <div class="stat-card">
            <div class="stat-icon red">
                <i class="fa-solid fa-triangle-exclamation"></i>
            </div>
            <div style="flex:1;">
                <h3>Emergency Alert</h3>
                <p>Patient: ${call.patientName || "-"}</p>
                <p>Room: ${call.room}</p>
                <p>Time: ${call.time}</p>
                <div style="margin-top:8px;display:flex;align-items:center;gap:10px;">
                    <strong>Status: Pending</strong>
                    <button class="resolve-btn" onclick="resolveCall(${index})">
                        Resolve Emergency
                    </button>
                </div>
            </div>
        </div>
        `;
    });
}

// ======================================
// EXCEL IMPORT / EXPORT
// ======================================
function importExcel() {
    const input = document.getElementById("excelFile");
    if (input) input.click();
}

function handleExcelImport(event) {
    const file = event.target.files[0];
    if (!file) return;
    if (typeof XLSX === "undefined") {
        alert("Excel library is not available. Check your internet connection.");
        event.target.value = "";
        return;
    }
    const reader = new FileReader();
    reader.onload = function(e) {
        try {
            const workbook = XLSX.read(e.target.result, { type: "array" });
            const sheet = workbook.Sheets[workbook.SheetNames[0]];
            const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
            let importedCount = 0;
            let skippedRoom = 0;
            rows.forEach(row => {
                const data = {};
                Object.keys(row).forEach(key => {
                    data[key.trim().toLowerCase()] = String(row[key]).trim();
                });
                const name = data["patient name"] || data["name"];
                const room = data["room number"] || data["room"];

                if (!name || !room) return;

                if (!isValidRoom(room) || patients.some(p => String(p.room).trim() === room.trim())) {
                    skippedRoom++;
                    return;
                }

                patients.push({
                    name: name,
                    room: room.trim()
                });
                importedCount++;
            });
            saveData(true);
            refreshDashboard();
            syncActiveRoomToESP32();
            let msg = importedCount + " patient(s) imported successfully.";
            if (skippedRoom > 0) {
                msg += `\n${skippedRoom} row(s) skipped (room must be 101-103 and not already used).`;
            }
            alert(msg);
        } catch (error) {
            alert("Unable to read Excel file. Please check the file format.");
        }

        event.target.value = "";
    };

    reader.readAsArrayBuffer(file);
}

function exportExcel() {
    if (patients.length === 0) {
        alert("No patient data available to export.");
        return;
    }
    if (typeof XLSX === "undefined") {
        alert("Excel library is not available. Check your internet connection.");
        return;
    }
    const worksheet = XLSX.utils.json_to_sheet(
        patients.map(patient => ({
            "Patient Name": patient.name,
            "Room Number": patient.room
        }))
    );
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Patient List");
    XLSX.writeFile(workbook, "iCare_Patient_List.xlsx");
}

function resetAnalysis() {
    if (!confirm("Reset all request analysis charts and call history?")) return;
    calls = [];
    saveData(true);
    refreshDashboard();
}

function refreshDashboard() {
    updateDashboard();
    updateRequestCharts();
    updateRoomSelectorOptions();
    updateTopbarResolveButtons();
    renderRoomOverview();
    displayPatients();
    displayCalls();
    displayEmergencyAlerts();
}

document.addEventListener("DOMContentLoaded", function() {
    lastCloudHash = computeStateHash(patients, calls);

    if (IS_QR_VIEW) {
        renderQRStatusView();
        startCloudSync();
        return;
    }

    saveData(false);

    const searchInput = document.getElementById("searchPatient");
    if (searchInput) searchInput.addEventListener("input", displayPatients);

    const excelInput = document.getElementById("excelFile");
    if (excelInput) excelInput.addEventListener("change", handleExcelImport);

    renderTopbarControls();
    refreshDashboard();
    startCloudSync();
    connectESP32();
});
