"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const model = require("../plugins/maps/model.js");

describe("maps model", () => {
  test("seeds starter layers and rejects a pin without a title", () => {
    const map = model.emptyMap();
    assert.equal(map.layers.length, 3);
    assert.equal(map.layers[0].name, "Water fountains");
    const rejected = model.addMarker(map, { latitude: 1, longitude: 2, title: "  " }, "marker_abc");
    assert.equal(rejected.error, "invalid_marker");
  });

  test("keeps an explicit empty layer list and drops pins on unknown layers", () => {
    const map = model.normalizeMap({ layers: [], markers: [{ id: "marker_a", layerId: "layer_places", latitude: 1, longitude: 2, title: "Gone" }] });
    assert.deepEqual(map.layers, []);
    assert.deepEqual(map.markers, []);
  });

  test("adds, updates, and removes a layer with its pins", () => {
    let map = model.emptyMap();
    const added = model.addLayer(map, { name: "  Shrines  ", color: "red" }, "layer_shrines");
    assert.equal(added.layer.name, "Shrines");
    assert.equal(added.layer.color, "#7c3aed");
    map = added.map;
    const pin = model.addMarker(map, {
      layerId: "layer_shrines",
      latitude: 91,
      longitude: 2,
      title: "Too far"
    }, "marker_bad");
    assert.equal(pin.error, "invalid_marker");
    const kept = model.addMarker(map, {
      layerId: "layer_shrines",
      latitude: 35.6,
      longitude: 139.7,
      title: "Wayside"
    }, "marker_ok");
    map = kept.map;
    assert.equal(map.markers[0].title, "Wayside");
    map = model.removeLayer(map, "layer_shrines").map;
    assert.equal(map.markers.length, 0);
    assert.equal(map.layers.some((layer) => layer.id === "layer_shrines"), false);
  });

  test("measures a degree of longitude at the equator and formats it", () => {
    const meters = model.haversineMeters({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 1 });
    assert.ok(meters > 110000 && meters < 112000);
    assert.equal(model.formatDistance(meters), "111 km");
    assert.equal(model.formatDistance(1500), "1.50 km");
    assert.equal(model.formatDistance(42), "42 m");
  });

  test("the browser plugin does not assign HTML from strings", () => {
    const source = fs.readFileSync(path.join(__dirname, "..", "plugins", "maps", "maps.js"), "utf8");
    assert.equal(source.includes("innerHTML"), false);
    assert.equal(source.includes("insertAdjacentHTML"), false);
  });

  test("only accepts https tile templates", () => {
    assert.equal(model.normalizeTiles({ tileUrl: "javascript:alert(1)" }).url, "https://tile.openstreetmap.org/{z}/{x}/{y}.png");
    assert.equal(model.normalizeTiles({ tileUrl: "http://tiles.example/{z}/{x}/{y}.png" }).url, "https://tile.openstreetmap.org/{z}/{x}/{y}.png");
    assert.equal(
      model.normalizeTiles({ tileUrl: "https://tiles.example/{z}/{x}/{y}.png", attribution: "Local" }).attribution,
      "Local"
    );
  });
});
