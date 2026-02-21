const urlParams = new URLSearchParams(window.location.search);
const urlToken  = urlParams.get("ionToken");
const storedToken = localStorage.getItem("cesiumIonToken");
const fileToken = window.CESIUM_ION_TOKEN;
const ionToken  = urlToken || storedToken || fileToken;

if (urlToken) localStorage.setItem("cesiumIonToken", urlToken);
if (ionToken)  Cesium.Ion.defaultAccessToken = ionToken;

// ══════════════════════════════════════════════════════════════════
//  VIEWER
// ══════════════════════════════════════════════════════════════════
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
    infoBox: false,
    selectionIndicator: false,
});

viewer.scene.globe.depthTestAgainstTerrain = false;

viewer.camera.flyTo({
    destination: Cesium.Cartesian3.fromDegrees(-1.15, 52.75, 180000),
    orientation: { heading: 0, pitch: Cesium.Math.toRadians(-70), roll: 0 },
    duration: 2,
});

async function loadBuildings() {
    try {
        const b = await Cesium.createOsmBuildingsAsync();
        viewer.scene.primitives.add(b);
    } catch (e) { console.warn("OSM buildings skipped:", e); }
}

// ══════════════════════════════════════════════════════════════════
//  COLOUR HELPERS
// ══════════════════════════════════════════════════════════════════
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
    return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}00`;
}

// ══════════════════════════════════════════════════════════════════
//  STATE
// ══════════════════════════════════════════════════════════════════
let tsData   = null;
let tsIndex  = 0;
const heatEntities = [];

const HEATMAP_RADIUS = 1500;
const GLOW_RADIUS    = 3000;

// Data centres
const dataCentres = [];
let   placingDC   = false;
let   dcCounter   = 1;

// ══════════════════════════════════════════════════════════════════
//  LOAD TIME-SERIES
// ══════════════════════════════════════════════════════════════════
async function loadTimeseries() {
    const resp = await fetch("grid_timeseries.json");
    if (!resp.ok) throw new Error("grid_timeseries.json not found");
    tsData = await resp.json();

    const start = Cesium.JulianDate.fromIso8601(tsData.timestamps[0]);
    const end   = Cesium.JulianDate.fromIso8601(tsData.timestamps[tsData.timestamps.length - 1]);

    viewer.clock.startTime   = start.clone();
    viewer.clock.stopTime    = end.clone();
    viewer.clock.currentTime = start.clone();
    viewer.clock.clockRange  = Cesium.ClockRange.LOOP_STOP;
    viewer.clock.multiplier  = 1800;
    viewer.timeline.zoomTo(start, end);

    const dateEl = document.getElementById("current-date");
    if (dateEl) dateEl.textContent = tsData.day;

    for (let i = 0; i < tsData.substations.length; i++) {
        const sub = tsData.substations[i];
        const position = Cesium.Cartesian3.fromDegrees(sub.lng, sub.lat);

        const coreEnt = viewer.entities.add({
            position, name: sub.name,
            ellipse: {
                semiMajorAxis: HEATMAP_RADIUS,
                semiMinorAxis: HEATMAP_RADIUS,
                material: new Cesium.ColorMaterialProperty(
                    new Cesium.CallbackProperty(() => getUsageColor(i, 0.55), false)),
                height: 5,
            },
            properties: { idx: i, type: "heatmap" },
        });

        viewer.entities.add({
            position,
            ellipse: {
                semiMajorAxis: GLOW_RADIUS,
                semiMinorAxis: GLOW_RADIUS,
                material: new Cesium.ColorMaterialProperty(
                    new Cesium.CallbackProperty(() => getUsageColor(i, 0.18), false)),
                height: 2,
            },
        });

        viewer.entities.add({
            position,
            ellipse: {
                semiMajorAxis: GLOW_RADIUS * 1.8,
                semiMinorAxis: GLOW_RADIUS * 1.8,
                material: new Cesium.ColorMaterialProperty(
                    new Cesium.CallbackProperty(() => getUsageColor(i, 0.07), false)),
                height: 1,
            },
        });

        heatEntities.push(coreEnt);
    }

    updateStatsPanel();
    startClockTick();
    document.getElementById("last-updated").textContent =
        new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function getUsageColor(idx, alpha) {
    if (!tsData) return Cesium.Color.TRANSPARENT;
    const sub = tsData.substations[idx];
    if (!sub || sub.peak_mva <= 0) return Cesium.Color.TRANSPARENT;
    return usageToCesiumColor((sub.values[tsIndex] ?? 0) / sub.peak_mva, alpha);
}

// ══════════════════════════════════════════════════════════════════
//  CLOCK TICK
// ══════════════════════════════════════════════════════════════════
function startClockTick() {
    viewer.clock.onTick.addEventListener(() => {
        if (!tsData) return;
        const iso = Cesium.JulianDate.toIso8601(viewer.clock.currentTime).slice(0, 19);
        let best = 0, bestD = Infinity;
        for (let i = 0; i < tsData.timestamps.length; i++) {
            const d = Math.abs(Date.parse(iso) - Date.parse(tsData.timestamps[i].slice(0, 19)));
            if (d < bestD) { bestD = d; best = i; }
        }
        if (best !== tsIndex) {
            tsIndex = best;
            updateTimeDisplay();
        }
    });
}

function updateTimeDisplay() {
    if (!tsData) return;
    const ts = tsData.timestamps[tsIndex];
    const el = document.getElementById("current-time");
    if (el) el.textContent = ts ? ts.slice(11, 16) : "--:--";
    updateStatsPanel();
    updateGridStatus();
}

function updateStatsPanel() {
    if (!tsData) return;
    let totalPct = 0, maxMVA = 0, count = 0;
    for (const sub of tsData.substations) {
        if (sub.peak_mva <= 0) continue;
        const val = sub.values[tsIndex] ?? 0;
        totalPct += val / sub.peak_mva;
        if (val > maxMVA) maxMVA = val;
        count++;
    }
    const el = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
    el("st-count", count);
    el("st-avg", count > 0 ? (totalPct / count * 100).toFixed(1) + "%" : "–");
    el("st-peak", maxMVA.toFixed(1));
}

function updateGridStatus() {
    if (!tsData) return;
    let maxPct = 0;
    for (const sub of tsData.substations) {
        if (sub.peak_mva <= 0) continue;
        const pct = (sub.values[tsIndex] ?? 0) / sub.peak_mva;
        if (pct > maxPct) maxPct = pct;
    }
    const badge = document.getElementById("grid-status");
    if (!badge) return;
    if (maxPct > 0.95) {
        badge.textContent = "GRID: CRITICAL";
        badge.className = "topbar-badge crit";
    } else if (maxPct > 0.8) {
        badge.textContent = "GRID: WARNING";
        badge.className = "topbar-badge warn";
    } else {
        badge.textContent = "GRID: NORMAL";
        badge.className = "topbar-badge ok";
    }
}

// ══════════════════════════════════════════════════════════════════
//  CLICK: INFO PANEL OR DATA CENTRE PLACEMENT
// ══════════════════════════════════════════════════════════════════
const infoPanel = document.getElementById("info");
const handler   = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);

handler.setInputAction((click) => {
    // If placing data centre
    if (placingDC) {
        const pos = getGroundPosition(click.position);
        if (!Cesium.defined(pos)) return;
        const carto = Cesium.Cartographic.fromCartesian(pos);
        const lon = Cesium.Math.toDegrees(carto.longitude);
        const lat = Cesium.Math.toDegrees(carto.latitude);
        const h   = Math.max(0, carto.height);
        placeDataCentre(lon, lat, h);
        return;
    }

    // Check if clicked on a heatmap entity
    const picked = viewer.scene.pick(click.position);
    if (Cesium.defined(picked) && picked.id && picked.id.properties) {
        const props = picked.id.properties;
        if (props.type && props.type.getValue() === "heatmap") {
            showSubstationInfo(props.idx.getValue());
            return;
        }
    }
    if (infoPanel) infoPanel.style.display = "none";
}, Cesium.ScreenSpaceEventType.LEFT_CLICK);

function showSubstationInfo(idx) {
    if (!tsData || !infoPanel) return;
    const sub = tsData.substations[idx];
    const val = sub.values[tsIndex] ?? 0;
    const pct = sub.peak_mva > 0 ? val / sub.peak_mva : 0;
    infoPanel.style.display = "block";
    document.getElementById("info-name").textContent  = sub.name;
    document.getElementById("info-mva").textContent   = val.toFixed(2) + " MVA";
    document.getElementById("info-peak").textContent  = sub.peak_mva.toFixed(2) + " MVA";
    document.getElementById("info-usage").textContent = (pct * 100).toFixed(1) + "%";
    document.getElementById("info-date").textContent  = (tsData.timestamps[tsIndex] || "").replace("T", " ").slice(0, 16);
    const bar = document.getElementById("info-bar");
    if (bar) { bar.style.width = Math.min(pct * 100, 100) + "%"; bar.style.background = usageToHex(pct); }
}

function getGroundPosition(sp) {
    if (viewer.scene.pickPositionSupported) {
        const p = viewer.scene.pickPosition(sp);
        if (Cesium.defined(p)) return p;
    }
    const ray = viewer.camera.getPickRay(sp);
    if (!ray) return undefined;
    const gp = viewer.scene.globe.pick(ray, viewer.scene);
    if (Cesium.defined(gp)) return gp;
    return viewer.camera.pickEllipsoid(sp, viewer.scene.globe.ellipsoid);
}

// ══════════════════════════════════════════════════════════════════
//  DATA CENTRE PLACEMENT
// ══════════════════════════════════════════════════════════════════
const DC_SIZES = {
    5:   { w: 30,  d: 20,  h: 15,  label: "Edge" },
    15:  { w: 50,  d: 35,  h: 25,  label: "Small" },
    50:  { w: 80,  d: 60,  h: 40,  label: "Medium" },
    100: { w: 120, d: 80,  h: 55,  label: "Large" },
    250: { w: 180, d: 120, h: 70,  label: "Hyperscale" },
    500: { w: 260, d: 180, h: 85,  label: "Mega Campus" },
};

function placeDataCentre(lon, lat, groundH) {
    const nameEl  = document.getElementById("dc-name");
    const capEl   = document.getElementById("dc-capacity");
    const pueEl   = document.getElementById("dc-pue");
    const coolEl  = document.getElementById("dc-cooling");

    const name     = nameEl.value || `DC-${dcCounter}`;
    const capacity = parseInt(capEl.value);
    const pue      = parseFloat(pueEl.value) || 1.3;
    const cooling  = coolEl.value;
    const sz       = DC_SIZES[capacity] || DC_SIZES[50];

    const dc = { name, capacity, pue, cooling, lon, lat, id: dcCounter };
    dataCentres.push(dc);
    dcCounter++;

    // Auto-increment name
    nameEl.value = `DC-${String(dcCounter).padStart(3, "0")}`;

    // 3D entity: main building
    const colour = capacity >= 250
        ? Cesium.Color.fromCssColorString("#e53935").withAlpha(0.85)
        : capacity >= 100
            ? Cesium.Color.fromCssColorString("#fb8c00").withAlpha(0.85)
            : Cesium.Color.fromCssColorString("#38bdba").withAlpha(0.85);

    viewer.entities.add({
        name: name,
        position: Cesium.Cartesian3.fromDegrees(lon, lat, groundH + sz.h / 2),
        box: {
            dimensions: new Cesium.Cartesian3(sz.w, sz.d, sz.h),
            material: new Cesium.ColorMaterialProperty(colour),
            outline: true,
            outlineColor: Cesium.Color.WHITE.withAlpha(0.6),
        },
        label: {
            text: `${name}\n${capacity} MW`,
            font: "12px JetBrains Mono",
            fillColor: Cesium.Color.WHITE,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 2,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            pixelOffset: new Cesium.Cartesian2(0, -sz.h - 10),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
    });

    // Ground footprint ring
    viewer.entities.add({
        position: Cesium.Cartesian3.fromDegrees(lon, lat),
        ellipse: {
            semiMajorAxis: Math.max(sz.w, sz.d) * 2,
            semiMinorAxis: Math.max(sz.w, sz.d) * 2,
            material: colour.withAlpha(0.12),
            outline: true,
            outlineColor: colour.withAlpha(0.4),
            height: 1,
        },
    });

    placingDC = false;
    document.getElementById("btn-place").classList.remove("active");
    document.getElementById("place-hint").textContent = `${name} placed at ${lat.toFixed(4)}, ${lon.toFixed(4)}`;
    document.body.style.cursor = "default";

    updateDCFeed();
}

function updateDCFeed() {
    const tbody = document.getElementById("dc-feed");
    const countEl = document.getElementById("dc-count");
    const summEl  = document.getElementById("dc-summary");
    if (!tbody) return;

    if (dataCentres.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" style="color:var(--text-dim)">No data centres placed</td></tr>';
        if (countEl) countEl.textContent = "0";
        if (summEl)  summEl.textContent  = "Total demand: 0 MW";
        return;
    }

    let totalMW = 0;
    let rows = "";
    for (const dc of dataCentres) {
        totalMW += dc.capacity;
        const loadPct = (60 + Math.random() * 30).toFixed(0);
        let badge;
        if (dc.capacity >= 250)     badge = '<span class="badge high">HIGH</span>';
        else if (dc.capacity >= 100) badge = '<span class="badge medium">MED</span>';
        else                         badge = '<span class="badge low">LOW</span>';
        rows += `<tr><td>${dc.name}</td><td>${dc.capacity}</td><td>${loadPct}%</td><td>${badge}</td></tr>`;
    }
    tbody.innerHTML = rows;
    if (countEl) countEl.textContent = dataCentres.length;
    if (summEl)  summEl.textContent  = `Total demand: ${totalMW} MW · PUE-adjusted: ${(totalMW * 1.3).toFixed(0)} MW`;
}

// ══════════════════════════════════════════════════════════════════
//  UI WIRING
// ══════════════════════════════════════════════════════════════════
// Place button toggle
document.getElementById("btn-place")?.addEventListener("click", () => {
    placingDC = !placingDC;
    const btn = document.getElementById("btn-place");
    btn.classList.toggle("active", placingDC);
    document.getElementById("place-hint").textContent = placingDC
        ? "Click the map to place the data centre."
        : "Click 'Place Data Centre' to begin.";
    document.body.style.cursor = placingDC ? "crosshair" : "default";
});

// Clear all
document.getElementById("btn-clear-dc")?.addEventListener("click", () => {
    dataCentres.length = 0;
    dcCounter = 1;
    document.getElementById("dc-name").value = "DC-001";
    // Remove DC entities (keep substations which are first N*3 entities)
    const keepCount = (tsData?.substations.length ?? 0) * 3;
    const all = viewer.entities.values.slice();
    for (let i = keepCount; i < all.length; i++) {
        viewer.entities.remove(all[i]);
    }
    updateDCFeed();
    document.getElementById("place-hint").textContent = "All data centres cleared.";
});

// Search
document.getElementById("search")?.addEventListener("input", (e) => {
    const q = e.target.value.toLowerCase();
    for (const ent of heatEntities) {
        ent.show = q === "" || ent.name.toLowerCase().includes(q);
    }
});

// Speed buttons
const speedBtns = [
    { id: "speed-1x",  mult: 60 },
    { id: "speed-5x",  mult: 300 },
    { id: "speed-30x", mult: 1800 },
    { id: "speed-60x", mult: 3600 },
];
for (const sb of speedBtns) {
    document.getElementById(sb.id)?.addEventListener("click", () => {
        viewer.clock.multiplier = sb.mult;
        for (const s of speedBtns) {
            document.getElementById(s.id)?.classList.toggle("active", s.id === sb.id);
        }
    });
}

// Refresh
document.getElementById("btn-refresh")?.addEventListener("click", () => location.reload());

// ══════════════════════════════════════════════════════════════════
//  BOOT
// ══════════════════════════════════════════════════════════════════
async function boot() {
    loadBuildings().catch((e) => console.warn("Buildings:", e));
    try {
        await loadTimeseries();
    } catch (err) {
        console.error("loadTimeseries failed:", err);
    }
}

boot();
