const urlParams = new URLSearchParams(window.location.search);
const urlToken = urlParams.get("ionToken");
const storedToken = localStorage.getItem("cesiumIonToken");
const fileToken = window.CESIUM_ION_TOKEN;
const ionToken = urlToken || storedToken || fileToken;
const statusEl = document.getElementById("simHud");
const BACKEND_INTENSITY_ENDPOINT = "/api/london-intensity";
const API_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const SIM_INTERVAL_MS = 1000;
const SIM_STEP_MINUTES = 5;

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

loadBuildings();

const gridCells = [];
const GRID_SIZE = 0.01;
const cityCenter = { lon: -0.1276, lat: 51.5072 };
let simTime = new Date();
let londonIntensitySeries = [];
let lastApiUpdate = null;
let lastApiError = null;

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function formatHourMinute(date) {
    return date.toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Europe/London",
    });
}

function distanceToCenter(lon, lat) {
    return Math.hypot(lon - cityCenter.lon, lat - cityCenter.lat);
}

function inferLoadType(lon, lat) {
    const distance = distanceToCenter(lon, lat);
    if (distance < 0.009) {
        return "commercial";
    }
    if (lat < 51.5) {
        return "transport";
    }
    return "residential";
}

function parseLondonSeries(payload) {
    if (!payload || !Array.isArray(payload.data) || payload.data.length === 0) {
        return [];
    }

    const firstEntry = payload.data[0] || {};
    const periods = Array.isArray(firstEntry.data) ? firstEntry.data : payload.data;

    return periods
        .map((period) => {
            const intensity = period.intensity || {};
            const value = period.value ?? intensity.actual ?? intensity.forecast;
            return {
                from: new Date(period.from),
                to: new Date(period.to),
                value,
                index: period.index ?? intensity.index ?? "unknown",
            };
        })
        .filter(
            (period) =>
                Number.isFinite(period.value) &&
                !Number.isNaN(period.from.getTime()) &&
                !Number.isNaN(period.to.getTime())
        );
}

function getPeriodForTime(date) {
    if (londonIntensitySeries.length === 0) {
        return null;
    }
    for (const period of londonIntensitySeries) {
        if (date >= period.from && date < period.to) {
            return period;
        }
    }
    return londonIntensitySeries[londonIntensitySeries.length - 1];
}

async function fetchLondonIntensity() {
    const response = await fetch(BACKEND_INTENSITY_ENDPOINT);
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }

    const payload = await response.json();
    const series = Array.isArray(payload.periods)
        ? parseLondonSeries({ data: payload.periods })
        : [];
    if (series.length === 0) {
        throw new Error(payload.error || "No regional intensity periods returned.");
    }

    londonIntensitySeries = series;
    lastApiUpdate = payload.generated_at ? new Date(payload.generated_at) : new Date();
    lastApiError = null;
}

function commercialCurve(hour) {
    const morning = Math.exp(-0.5 * Math.pow((hour - 9) / 2.2, 2));
    const midday = Math.exp(-0.5 * Math.pow((hour - 13) / 2.8, 2));
    return 0.45 + 0.35 * morning + 0.45 * midday;
}

function residentialCurve(hour) {
    const breakfast = Math.exp(-0.5 * Math.pow((hour - 7.5) / 2, 2));
    const evening = Math.exp(-0.5 * Math.pow((hour - 19) / 2.5, 2));
    return 0.4 + 0.28 * breakfast + 0.62 * evening;
}

function transportCurve(hour) {
    const amRush = Math.exp(-0.5 * Math.pow((hour - 8) / 1.7, 2));
    const pmRush = Math.exp(-0.5 * Math.pow((hour - 17.5) / 2.1, 2));
    return 0.55 + 0.42 * amRush + 0.4 * pmRush;
}

function typeCurve(loadType, hour) {
    if (loadType === "commercial") {
        return commercialCurve(hour);
    }
    if (loadType === "transport") {
        return transportCurve(hour);
    }
    return residentialCurve(hour);
}

function utilizationColor(utilization) {
    if (utilization < 0.55) {
        return Cesium.Color.LIME.withAlpha(0.28);
    }
    if (utilization < 0.8) {
        return Cesium.Color.YELLOW.withAlpha(0.35);
    }
    if (utilization < 1) {
        return Cesium.Color.ORANGE.withAlpha(0.45);
    }
    return Cesium.Color.RED.withAlpha(0.55);
}

function renderStatus(currentPeriod) {
    if (!statusEl) {
        return;
    }

    const simClockText = formatHourMinute(simTime);
    if (!currentPeriod) {
        const fallback = lastApiError
            ? `API issue: ${lastApiError}`
            : "Waiting for National Grid API data...";
        statusEl.innerHTML =
            `London Sim Time: ${simClockText}<br>` +
            `${fallback}`;
        return;
    }

    const updatedText = lastApiUpdate
        ? lastApiUpdate.toLocaleTimeString("en-GB", {
            hour: "2-digit",
            minute: "2-digit",
            timeZone: "Europe/London",
        })
        : "n/a";

    statusEl.innerHTML =
        `London Sim Time: ${simClockText}<br>` +
        `Grid Carbon Intensity: ${Math.round(currentPeriod.value)} gCO2/kWh (${currentPeriod.index})<br>` +
        `API Updated: ${updatedText}`;
}

function runSimulationStep() {
    simTime = new Date(simTime.getTime() + SIM_STEP_MINUTES * 60 * 1000);
    const londonParts = new Intl.DateTimeFormat("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
        timeZone: "Europe/London",
    }).formatToParts(simTime);
    const hour = Number(londonParts.find((part) => part.type === "hour")?.value || "0");
    const minute = Number(londonParts.find((part) => part.type === "minute")?.value || "0");
    const londonHour = hour + minute / 60;

    const currentPeriod = getPeriodForTime(simTime);
    const intensity = currentPeriod ? currentPeriod.value : 180;
    const intensityFactor = 0.8 + clamp((intensity - 90) / 300, 0, 1) * 0.55;

    for (const cell of gridCells) {
        const shape = typeCurve(cell.loadType, londonHour);
        const stochastic = 1 + (Math.random() * 2 - 1) * 0.05;
        const demand = cell.capacity * shape * cell.spatialFactor * intensityFactor * stochastic;
        const utilization = clamp(demand / cell.capacity, 0, 1.6);

        cell.energyLoad = demand;
        cell.entity.rectangle.material = utilizationColor(utilization);
        cell.entity.rectangle.extrudedHeight = 80 + demand * 2.2;
    }

    renderStatus(currentPeriod);
}

for (let lon = -0.15; lon < -0.10; lon += GRID_SIZE) {
    for (let lat = 51.49; lat < 51.52; lat += GRID_SIZE) {
        const loadType = inferLoadType(lon, lat);
        const capacityByType = {
            residential: 120,
            commercial: 160,
            transport: 100,
        };
        const capacity = capacityByType[loadType];
        const distance = distanceToCenter(lon, lat);
        const spatialFactor = 0.85 + (1 - clamp(distance / 0.03, 0, 1)) * 0.3;
        const cell = viewer.entities.add({
            position: Cesium.Cartesian3.fromDegrees(lon, lat, 0),
            rectangle: {
                coordinates: Cesium.Rectangle.fromDegrees(
                    lon,
                    lat,
                    lon + GRID_SIZE,
                    lat + GRID_SIZE
                ),
                material: Cesium.Color.GREEN.withAlpha(0.2),
                height: 0,
                extrudedHeight: 120,
            },
        });

        gridCells.push({
            lon,
            lat,
            loadType,
            spatialFactor,
            energyLoad: 0,
            capacity,
            entity: cell,
        });
    }
}

fetchLondonIntensity().catch((error) => {
    lastApiError = error.message;
    console.warn("National Grid API fetch failed.", error);
});

setInterval(() => {
    fetchLondonIntensity().catch((error) => {
        lastApiError = error.message;
        console.warn("National Grid API refresh failed.", error);
    });
}, API_REFRESH_INTERVAL_MS);

setInterval(runSimulationStep, SIM_INTERVAL_MS);
runSimulationStep();
