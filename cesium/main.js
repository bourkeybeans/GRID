// Replace with your Cesium Ion token
Cesium.Ion.defaultAccessToken = "YOUR_TOKEN_HERE";

const viewer = new Cesium.Viewer("cesiumContainer", {

    terrain: Cesium.Terrain.fromWorldTerrain(),

    timeline: false,
    animation: false,

    shouldAnimate: true,

    baseLayerPicker: false,

});

// Fly to London
viewer.camera.flyTo({

    destination: Cesium.Cartesian3.fromDegrees(
        -0.1276,
        51.5072,
        2000
    ),

    orientation: {
        heading: Cesium.Math.toRadians(20),
        pitch: Cesium.Math.toRadians(-35),
        roll: 0,
    },

});

// Load real 3D buildings
async function loadBuildings() {

    const buildings = await Cesium.createOsmBuildingsAsync();

    viewer.scene.primitives.add(buildings);

}

loadBuildings();