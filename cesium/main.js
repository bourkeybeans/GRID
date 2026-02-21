const urlParams = new URLSearchParams(window.location.search);
const urlToken = urlParams.get("ionToken");
const storedToken = localStorage.getItem("cesiumIonToken");
const fileToken = window.CESIUM_ION_TOKEN;
const ionToken = urlToken || storedToken || fileToken;
const API_BASE = urlParams.get("apiBase") || window.location.origin;
const statusEl = document.getElementById("simHud");

const cellEntities = new Map();
const dataCentres = [];
const substationEntities = [];

if (urlToken) {
    localStorage.setItem("cesiumIonToken", urlToken);
}

if (ionToken) {
    Cesium.Ion.defaultAccessToken = ionToken;
}

const viewer = new Cesium.Viewer("cesiumContainer", {
    terrain: ionToken ? Cesium.Terrain.fromWorldTerrain() : undefined,
    timeline: false,
    animation: false,
    shouldAnimate: true,
    baseLayerPicker: false,
});

viewer.scene.globe.depthTestAgainstTerrain = true;

// ── Fly to East Midlands region ──────────────────────────────────────
viewer.camera.flyTo({
    destination: Cesium.Cartesian3.fromDegrees(-1.15, 52.75, 120000),
    orientation: {
        heading: Cesium.Math.toRadians(0),
        pitch: Cesium.Math.toRadians(-55),
        roll: 0,
    },
    duration: 2,
});

// ── OSM Buildings ────────────────────────────────────────────────────
async function loadBuildings() {
    try {
        const buildings = await Cesium.createOsmBuildingsAsync();
        viewer.scene.primitives.add(buildings);
    } catch (error) {
        console.warn("Skipping OSM buildings. Add ?ionToken=YOUR_TOKEN or set window.CESIUM_ION_TOKEN in token.local.js.", error);
    }
}

// ── Original energy grid (London) ────────────────────────────────────
function colourForStress(s) {
    if (s < 0.5) return Cesium.Color.GREEN.withAlpha(0.30);
    if (s < 0.9) return Cesium.Color.YELLOW.withAlpha(0.35);
    if (s < 1.1) return Cesium.Color.ORANGE.withAlpha(0.40);
    return Cesium.Color.RED.withAlpha(0.50);
}

async function fetchEnergyGrid() {
    const res = await fetch(`${API_BASE}/energy-grid`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            west: -0.20,
            south: 51.47,
            east: -0.05,
            north: 51.56,
            dlat: 0.004,
            dlon: 0.006,
            heatwave: 1.0,
            include_datacentres: true,
        }),
    });

    if (!res.ok) {
        throw new Error(`energy-grid failed: ${res.status}`);
    }

    return await res.json();
}

async function initEnergyGrid() {
    if (cellEntities.size > 0) {
        return;
    }

    const data = await fetchEnergyGrid();
    for (const c of data.cells) {
        const ent = viewer.entities.add({
            name: `EnergyCell ${c.id}`,
            rectangle: {
                coordinates: Cesium.Rectangle.fromDegrees(c.west, c.south, c.east, c.north),
                material: colourForStress(c.stress),
                height: 0,
            },
        });

        cellEntities.set(c.id, ent);
    }
}

async function refreshEnergyGrid() {
    if (cellEntities.size === 0) {
        return;
    }

    const data = await fetchEnergyGrid();
    for (const c of data.cells) {
        const ent = cellEntities.get(c.id);
        if (!ent) continue;
        ent.rectangle.material = colourForStress(c.stress);
    }
}

// ── Transformer usage colour ─────────────────────────────────────────
function usageColour(pct) {
    const t = Math.max(0, Math.min(1, pct / 100));
    if (t < 0.5) {
        const s = t / 0.5;
        return new Cesium.Color(s, 1.0, 0.0, 0.85);
    }
    const s = (t - 0.5) / 0.5;
    return new Cesium.Color(1.0, 1.0 - s, 0.0, 0.85);
}

function usageGlowColour(pct) {
    const t = Math.max(0, Math.min(1, pct / 100));
    if (t < 0.5) {
        const s = t / 0.5;
        return new Cesium.Color(s, 1.0, 0.0, 0.25);
    }
    const s = (t - 0.5) / 0.5;
    return new Cesium.Color(1.0, 1.0 - s, 0.0, 0.25);
}

// ── Load transformer GeoJSON ─────────────────────────────────────────
async function loadTransformerData() {
    const resp = await fetch("grid_usage.geojson");
    if (!resp.ok) throw new Error("Failed to load grid_usage.geojson");
    const geojson = await resp.json();

    const features = geojson.features;
    let totalPct = 0;
    let maxMVA = 0;
    let count = 0;

    for (const f of features) {
        const p = f.properties;
        const [lng, lat] = f.geometry.coordinates;
        const pct = p.usage_pct;
        const colour = usageColour(pct);
        const glow = usageGlowColour(pct);

        const columnHeight = Math.max(200, p.peak_mva * 120);

        const ent = viewer.entities.add({
            name: p.name,
            position: Cesium.Cartesian3.fromDegrees(lng, lat, columnHeight / 2),
            cylinder: {
                length: columnHeight,
                topRadius: 250,
                bottomRadius: 250,
                material: new Cesium.ColorMaterialProperty(colour),
                outline: true,
                outlineColor: colour.withAlpha(0.4),
                outlineWidth: 1,
            },
            properties: {
                latest_mva: p.latest_mva,
                peak_mva: p.peak_mva,
                usage_pct: p.usage_pct,
                colour: p.colour,
                latest_date: p.latest_date,
                substation_raw: p.substation_raw,
                type: "transformer",
            },
        });

        // Ground glow disc
        viewer.entities.add({
            position: Cesium.Cartesian3.fromDegrees(lng, lat),
            ellipse: {
                semiMajorAxis: 600,
                semiMinorAxis: 600,
                material: new Cesium.ColorMaterialProperty(glow),
                height: 1,
            },
        });

        substationEntities.push(ent);
        totalPct += pct;
        if (p.peak_mva > maxMVA) maxMVA = p.peak_mva;
        count++;
    }

    // Update HUD stats
    const countEl = document.getElementById("st-count");
    const avgEl = document.getElementById("st-avg");
    const peakEl = document.getElementById("st-peak");
    if (countEl) countEl.textContent = count;
    if (avgEl) avgEl.textContent = (totalPct / count).toFixed(1) + "%";
    if (peakEl) peakEl.textContent = maxMVA.toFixed(1);

    if (statusEl) {
        statusEl.textContent = `${count} transformer substations loaded.`;
    }

    return features;
}

// ── Click handler for transformer info ───────────────────────────────
const infoPanel = document.getElementById("info");
const origHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);

origHandler.setInputAction((click) => {
    const picked = viewer.scene.pick(click.position);

    if (Cesium.defined(picked) && picked.id && picked.id.properties) {
        const props = picked.id.properties;
        if (props.type && props.type.getValue() === "transformer") {
            showInfoPanel(picked.id.name, {
                latest_mva: props.latest_mva.getValue(),
                peak_mva: props.peak_mva.getValue(),
                usage_pct: props.usage_pct.getValue(),
                colour: props.colour.getValue(),
                latest_date: props.latest_date.getValue(),
            });
            return;
        }
    }

    // Fall through to place data centre
    const pickedPosition = getGroundPosition(click.position);
    if (!Cesium.defined(pickedPosition)) {
        return;
    }

    const cartographic = Cesium.Cartographic.fromCartesian(pickedPosition);
    const lon = Cesium.Math.toDegrees(cartographic.longitude);
    const lat = Cesium.Math.toDegrees(cartographic.latitude);
    const height = Math.max(0, cartographic.height);

    placeDataCentre(lon, lat, height);
}, Cesium.ScreenSpaceEventType.LEFT_CLICK);

function showInfoPanel(name, p) {
    if (!infoPanel) return;
    infoPanel.style.display = "block";
    document.getElementById("info-name").textContent = name;
    document.getElementById("info-mva").textContent = p.latest_mva + " MVA";
    document.getElementById("info-peak").textContent = p.peak_mva + " MVA";
    document.getElementById("info-usage").textContent = p.usage_pct + "%";
    document.getElementById("info-date").textContent = (p.latest_date || "").replace("T", " ").slice(0, 16);
    const bar = document.getElementById("info-bar");
    if (bar) {
        bar.style.width = Math.min(p.usage_pct, 100) + "%";
        bar.style.background = p.colour;
    }
}

// ── Data centre placement ────────────────────────────────────────────
function getGroundPosition(screenPosition) {
    if (viewer.scene.pickPositionSupported) {
        const picked = viewer.scene.pickPosition(screenPosition);
        if (Cesium.defined(picked)) {
            return picked;
        }
    }

    const ray = viewer.camera.getPickRay(screenPosition);
    if (!ray) {
        return undefined;
    }

    const globePick = viewer.scene.globe.pick(ray, viewer.scene);
    if (Cesium.defined(globePick)) {
        return globePick;
    }

    return viewer.camera.pickEllipsoid(screenPosition, viewer.scene.globe.ellipsoid);
}

function placeDataCentre(lon, lat, height) {
    dataCentres.push({ lon, lat, height });

    viewer.entities.add({
        name: "Data Centre",
        position: Cesium.Cartesian3.fromDegrees(lon, lat, height + 50),
        box: {
            dimensions: new Cesium.Cartesian3(50, 50, 100),
            material: new Cesium.ColorMaterialProperty(Cesium.Color.CYAN.withAlpha(0.8)),
            outline: true,
            outlineColor: Cesium.Color.WHITE,
        },
    });
}

// ── Search ───────────────────────────────────────────────────────────
const searchInput = document.getElementById("search");
if (searchInput) {
    searchInput.addEventListener("input", (e) => {
        const q = e.target.value.toLowerCase();
        for (const ent of substationEntities) {
            const match = q === "" || ent.name.toLowerCase().includes(q);
            ent.show = match;
        }
    });
}

// ── Fly-to buttons ───────────────────────────────────────────────────
const flyEMBtn = document.getElementById("fly-east-midlands");
const flyLDNBtn = document.getElementById("fly-london");

if (flyEMBtn) {
    flyEMBtn.addEventListener("click", () => {
        viewer.camera.flyTo({
            destination: Cesium.Cartesian3.fromDegrees(-1.15, 52.75, 120000),
            orientation: {
                heading: 0,
                pitch: Cesium.Math.toRadians(-55),
                roll: 0,
            },
            duration: 1.5,
        });
    });
}

if (flyLDNBtn) {
    flyLDNBtn.addEventListener("click", () => {
        viewer.camera.flyTo({
            destination: Cesium.Cartesian3.fromDegrees(-0.1276, 51.5072, 1800),
            orientation: {
                heading: Cesium.Math.toRadians(15),
                pitch: Cesium.Math.toRadians(-45),
                roll: 0,
            },
            duration: 1.5,
        });
    });
}

// ── Energy grid loop (London cells) ──────────────────────────────────
async function startGridLoop() {
    try {
        await initEnergyGrid();
    } catch (err) {
        console.warn("initEnergyGrid failed (OK if no backend):", err);
    }

    setInterval(() => {
        refreshEnergyGrid().catch((err) => {
            console.warn("refreshEnergyGrid:", err);
        });
    }, 2000);
}

// ── Boot ─────────────────────────────────────────────────────────────
async function boot() {
    loadBuildings().catch((err) => console.warn("loadBuildings:", err));

    try {
        await loadTransformerData();
    } catch (err) {
        console.error("loadTransformerData failed:", err);
        if (statusEl) {
            statusEl.textContent = "Error loading transformer data – see console.";
        }
    }

    startGridLoop().catch((err) => console.warn("startGridLoop:", err));
}

boot();
