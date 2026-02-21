const urlParams = new URLSearchParams(window.location.search);
const urlToken = urlParams.get("ionToken");
const storedToken = localStorage.getItem("cesiumIonToken");
const fileToken = window.CESIUM_ION_TOKEN;
const ionToken = urlToken || storedToken || fileToken;
const API_BASE = urlParams.get("apiBase") || window.location.origin;
const statusEl = document.getElementById("simHud");

const cellEntities = new Map();
const dataCentres = [];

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

viewer.camera.flyTo({
    destination: Cesium.Cartesian3.fromDegrees(-0.1276, 51.5072, 1800),
    orientation: {
        heading: Cesium.Math.toRadians(15),
        pitch: Cesium.Math.toRadians(-45),
        roll: 0,
    },
    duration: 2,
});

async function loadBuildings() {
    try {
        const buildings = await Cesium.createOsmBuildingsAsync();
        viewer.scene.primitives.add(buildings);
    } catch (error) {
        console.warn("Skipping OSM buildings. Add ?ionToken=YOUR_TOKEN or set window.CESIUM_ION_TOKEN in token.local.js.", error);
    }
}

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

const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
handler.setInputAction((click) => {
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

async function startGridLoop() {
    try {
        await initEnergyGrid();
        if (statusEl) {
            statusEl.textContent = "Energy grid connected.";
        }
    } catch (err) {
        console.warn("initEnergyGrid failed:", err);
        if (statusEl) {
            statusEl.textContent = "Energy grid unavailable. London view still active.";
        }
    }

    setInterval(() => {
        refreshEnergyGrid().catch((err) => {
            console.warn("refreshEnergyGrid failed:", err);
        });
    }, 2000);
}

async function boot() {
    loadBuildings().catch((err) => console.warn("loadBuildings failed:", err));
    startGridLoop().catch((err) => console.warn("startGridLoop failed:", err));
}

boot();
