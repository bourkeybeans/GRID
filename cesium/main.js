const urlParams = new URLSearchParams(window.location.search);
const urlToken = urlParams.get("ionToken");
const storedToken = localStorage.getItem("cesiumIonToken");
const fileToken = window.CESIUM_ION_TOKEN;
const ionToken = urlToken || storedToken || fileToken;
const statusEl = document.getElementById("simHud");

if (urlToken) localStorage.setItem("cesiumIonToken", urlToken);
if (ionToken) Cesium.Ion.defaultAccessToken = ionToken;

// ── Viewer setup (timeline enabled) ─────────────────────────────────
const viewer = new Cesium.Viewer("cesiumContainer", {
    terrain: ionToken ? Cesium.Terrain.fromWorldTerrain() : undefined,
    timeline: true,
    animation: true,
    shouldAnimate: true,
    baseLayerPicker: false,
    fullscreenButton: false,
    geocoder: false,
    homeButton: false,
    navigationHelpButton: false,
    sceneModePicker: false,
});

viewer.scene.globe.depthTestAgainstTerrain = false;

viewer.camera.flyTo({
    destination: Cesium.Cartesian3.fromDegrees(-1.15, 52.75, 180000),
    orientation: {
        heading: 0,
        pitch: Cesium.Math.toRadians(-70),
        roll: 0,
    },
    duration: 2,
});

// ── Buildings ────────────────────────────────────────────────────────
async function loadBuildings() {
    try {
        const buildings = await Cesium.createOsmBuildingsAsync();
        viewer.scene.primitives.add(buildings);
    } catch (e) {
        console.warn("OSM buildings skipped:", e);
    }
}

// ── Colour helpers ───────────────────────────────────────────────────
function usageToCesiumColor(pct, alpha) {
    const t = Math.max(0, Math.min(1, pct));
    if (t < 0.25) {
        const s = t / 0.25;
        return new Cesium.Color(0, 0.4 + 0.6 * s, 0.2 * (1 - s), alpha);
    }
    if (t < 0.5) {
        const s = (t - 0.25) / 0.25;
        return new Cesium.Color(s, 1.0, 0, alpha);
    }
    if (t < 0.75) {
        const s = (t - 0.5) / 0.25;
        return new Cesium.Color(1.0, 1.0 - s * 0.5, 0, alpha);
    }
    const s = (t - 0.75) / 0.25;
    return new Cesium.Color(1.0, 0.5 - s * 0.5, 0, alpha);
}

function usageToHex(pct) {
    const t = Math.max(0, Math.min(1, pct));
    const r = Math.round(255 * Math.min(1, t * 2));
    const g = Math.round(255 * Math.min(1, (1 - t) * 2));
    return `#${r.toString(16).padStart(2,"0")}${g.toString(16).padStart(2,"0")}00`;
}

// ── State ────────────────────────────────────────────────────────────
let tsData = null;
let tsIndex = 0;
const heatEntities = [];
const HEATMAP_RADIUS = 4500;
const GLOW_RADIUS = 8000;

// ── Load time-series ─────────────────────────────────────────────────
async function loadTimeseries() {
    const resp = await fetch("grid_timeseries.json");
    if (!resp.ok) throw new Error("grid_timeseries.json not found");
    tsData = await resp.json();

    const day = tsData.day;
    const startISO = tsData.timestamps[0];
    const endISO = tsData.timestamps[tsData.timestamps.length - 1];
    const start = Cesium.JulianDate.fromIso8601(startISO);
    const end = Cesium.JulianDate.fromIso8601(endISO);

    viewer.clock.startTime = start.clone();
    viewer.clock.stopTime = end.clone();
    viewer.clock.currentTime = start.clone();
    viewer.clock.clockRange = Cesium.ClockRange.LOOP_STOP;
    viewer.clock.multiplier = 120;
    viewer.timeline.zoomTo(start, end);

    // Build heatmap entities for each substation
    for (let i = 0; i < tsData.substations.length; i++) {
        const sub = tsData.substations[i];
        const position = Cesium.Cartesian3.fromDegrees(sub.lng, sub.lat);

        const coreEnt = viewer.entities.add({
            position,
            name: sub.name,
            ellipse: {
                semiMajorAxis: HEATMAP_RADIUS,
                semiMinorAxis: HEATMAP_RADIUS,
                material: new Cesium.ColorMaterialProperty(
                    new Cesium.CallbackProperty(() => getCurrentUsageColor(i, 0.55), false)
                ),
                height: 5,
            },
            properties: {
                idx: i,
                type: "heatmap",
            },
        });

        // Outer glow for bleeding effect
        viewer.entities.add({
            position,
            ellipse: {
                semiMajorAxis: GLOW_RADIUS,
                semiMinorAxis: GLOW_RADIUS,
                material: new Cesium.ColorMaterialProperty(
                    new Cesium.CallbackProperty(() => getCurrentUsageColor(i, 0.18), false)
                ),
                height: 2,
            },
        });

        // Extra-wide faint bleed
        viewer.entities.add({
            position,
            ellipse: {
                semiMajorAxis: GLOW_RADIUS * 1.8,
                semiMinorAxis: GLOW_RADIUS * 1.8,
                material: new Cesium.ColorMaterialProperty(
                    new Cesium.CallbackProperty(() => getCurrentUsageColor(i, 0.07), false)
                ),
                height: 1,
            },
        });

        heatEntities.push(coreEnt);
    }

    if (statusEl) {
        statusEl.textContent = `${tsData.substations.length} substations · ${tsData.timestamps.length} time steps · ${day}`;
    }

    updateStatsPanel();
    updateClock();
}

// ── Get usage for a substation at current clock time ─────────────────
function getCurrentUsage(substationIdx) {
    if (!tsData) return 0;
    const sub = tsData.substations[substationIdx];
    if (!sub || sub.peak_mva <= 0) return 0;
    const val = sub.values[tsIndex] ?? 0;
    return val / sub.peak_mva;
}

function getCurrentUsageColor(substationIdx, alpha) {
    return usageToCesiumColor(getCurrentUsage(substationIdx), alpha);
}

// ── Clock tick → update time index ──────────────────────────────────
function updateClock() {
    viewer.clock.onTick.addEventListener(() => {
        if (!tsData) return;
        const currentTime = viewer.clock.currentTime;
        const iso = Cesium.JulianDate.toIso8601(currentTime).slice(0, 19);

        let bestIdx = 0;
        let bestDiff = Infinity;
        for (let i = 0; i < tsData.timestamps.length; i++) {
            const tsISO = tsData.timestamps[i].slice(0, 19);
            const diff = Math.abs(Date.parse(iso) - Date.parse(tsISO));
            if (diff < bestDiff) {
                bestDiff = diff;
                bestIdx = i;
            }
        }

        if (bestIdx !== tsIndex) {
            tsIndex = bestIdx;
            updateTimeDisplay();
        }
    });
}

// ── Update HUD time display ─────────────────────────────────────────
function updateTimeDisplay() {
    if (!tsData) return;
    const ts = tsData.timestamps[tsIndex];
    const timeStr = ts ? ts.slice(11, 16) : "--:--";

    const timeEl = document.getElementById("current-time");
    if (timeEl) timeEl.textContent = timeStr;

    updateStatsPanel();
}

function updateStatsPanel() {
    if (!tsData) return;

    let totalPct = 0, maxMVA = 0, count = 0;
    for (const sub of tsData.substations) {
        if (sub.peak_mva <= 0) continue;
        const val = sub.values[tsIndex] ?? 0;
        const pct = val / sub.peak_mva;
        totalPct += pct;
        if (val > maxMVA) maxMVA = val;
        count++;
    }

    const countEl = document.getElementById("st-count");
    const avgEl = document.getElementById("st-avg");
    const peakEl = document.getElementById("st-peak");
    if (countEl) countEl.textContent = count;
    if (avgEl) avgEl.textContent = (count > 0 ? (totalPct / count * 100).toFixed(1) : "0") + "%";
    if (peakEl) peakEl.textContent = maxMVA.toFixed(1);
}

// ── Click handler for info panel ─────────────────────────────────────
const infoPanel = document.getElementById("info");
const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);

handler.setInputAction((click) => {
    const picked = viewer.scene.pick(click.position);

    if (Cesium.defined(picked) && picked.id && picked.id.properties) {
        const props = picked.id.properties;
        if (props.type && props.type.getValue() === "heatmap") {
            const idx = props.idx.getValue();
            showInfo(idx);
            return;
        }
    }

    if (infoPanel) infoPanel.style.display = "none";
}, Cesium.ScreenSpaceEventType.LEFT_CLICK);

function showInfo(idx) {
    if (!tsData || !infoPanel) return;
    const sub = tsData.substations[idx];
    const val = sub.values[tsIndex] ?? 0;
    const pct = sub.peak_mva > 0 ? (val / sub.peak_mva) : 0;
    const colour = usageToHex(pct);
    const ts = tsData.timestamps[tsIndex] || "";

    infoPanel.style.display = "block";
    document.getElementById("info-name").textContent = sub.name;
    document.getElementById("info-mva").textContent = val.toFixed(2) + " MVA";
    document.getElementById("info-peak").textContent = sub.peak_mva.toFixed(2) + " MVA";
    document.getElementById("info-usage").textContent = (pct * 100).toFixed(1) + "%";
    document.getElementById("info-date").textContent = ts.replace("T", " ").slice(0, 16);
    const bar = document.getElementById("info-bar");
    if (bar) {
        bar.style.width = Math.min(pct * 100, 100) + "%";
        bar.style.background = colour;
    }
}

// ── Search ───────────────────────────────────────────────────────────
const searchInput = document.getElementById("search");
if (searchInput) {
    searchInput.addEventListener("input", (e) => {
        const q = e.target.value.toLowerCase();
        for (const ent of heatEntities) {
            ent.show = q === "" || ent.name.toLowerCase().includes(q);
        }
    });
}

// ── Speed controls ───────────────────────────────────────────────────
document.getElementById("speed-1x")?.addEventListener("click", () => { viewer.clock.multiplier = 60; });
document.getElementById("speed-5x")?.addEventListener("click", () => { viewer.clock.multiplier = 300; });
document.getElementById("speed-30x")?.addEventListener("click", () => { viewer.clock.multiplier = 1800; });
document.getElementById("speed-60x")?.addEventListener("click", () => { viewer.clock.multiplier = 3600; });

// ── Boot ─────────────────────────────────────────────────────────────
async function boot() {
    loadBuildings().catch((e) => console.warn("Buildings:", e));

    try {
        await loadTimeseries();
    } catch (err) {
        console.error("loadTimeseries failed:", err);
        if (statusEl) statusEl.textContent = "Error loading data – see console.";
    }
}

boot();
