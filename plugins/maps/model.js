"use strict";

const MAX_LAYERS = 40;
const MAX_MARKERS = 2000;
const MAX_NAME = 60;
const MAX_TITLE = 80;
const MAX_NOTE = 500;
const ID_PATTERN = /^[a-z][a-z0-9_]{0,40}$/;
const DEFAULT_TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";

const STARTER_LAYERS = Object.freeze([
  { id: "layer_fountains", name: "Water fountains", color: "#2563eb" },
  { id: "layer_libraries", name: "Street libraries", color: "#15803d" },
  { id: "layer_places", name: "Places", color: "#c2410c" }
]);

const LAYER_COLORS = Object.freeze([
  "#2563eb", "#15803d", "#c2410c", "#7c3aed", "#0f766e", "#be123c", "#a16207", "#334155"
]);

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

function coord(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return round6(number);
}

function text(value, max) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function colorOf(value, fallback) {
  const raw = String(value || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : fallback;
}

function idOf(value) {
  const raw = String(value || "").trim();
  return ID_PATTERN.test(raw) ? raw : "";
}

function emptyMap() {
  return {
    view: { latitude: 20, longitude: 0, zoom: 2 },
    layers: STARTER_LAYERS.map((layer) => ({ ...layer, visible: true })),
    markers: [],
    showJournal: true,
    showHome: true
  };
}

function normalizeView(input, fallback) {
  const source = input && typeof input === "object" ? input : {};
  const base = fallback || emptyMap().view;
  const latitude = coord(source.latitude ?? source.lat, -90, 90);
  const longitude = coord(source.longitude ?? source.lng ?? source.lon, -180, 180);
  const zoomRaw = Number(source.zoom);
  const zoom = Number.isFinite(zoomRaw) ? Math.max(2, Math.min(19, Math.round(zoomRaw))) : base.zoom;
  return {
    latitude: latitude == null ? base.latitude : latitude,
    longitude: longitude == null ? base.longitude : longitude,
    zoom
  };
}

function normalizeLayer(input, index) {
  if (!input || typeof input !== "object") return null;
  const id = idOf(input.id);
  const name = text(input.name, MAX_NAME);
  if (!id || !name) return null;
  return {
    id,
    name,
    color: colorOf(input.color, LAYER_COLORS[index % LAYER_COLORS.length]),
    visible: input.visible !== false
  };
}

function normalizeMarker(input, layerIds) {
  if (!input || typeof input !== "object") return null;
  const id = idOf(input.id);
  const layerId = idOf(input.layerId);
  const latitude = coord(input.latitude ?? input.lat, -90, 90);
  const longitude = coord(input.longitude ?? input.lng ?? input.lon, -180, 180);
  const title = text(input.title, MAX_TITLE);
  if (!id || !layerId || !layerIds.has(layerId) || latitude == null || longitude == null || !title) return null;
  const createdAt = String(input.createdAt || "").trim();
  return {
    id,
    layerId,
    latitude,
    longitude,
    title,
    note: text(input.note, MAX_NOTE),
    createdAt: /^\d{4}-\d{2}-\d{2}T/.test(createdAt) ? createdAt : new Date(0).toISOString()
  };
}

function normalizeMap(input) {
  if (!input || typeof input !== "object" || !Array.isArray(input.layers)) {
    return emptyMap();
  }
  const layers = [];
  const seen = new Set();
  for (const raw of input.layers) {
    if (layers.length >= MAX_LAYERS) break;
    const layer = normalizeLayer(raw, layers.length);
    if (!layer || seen.has(layer.id)) continue;
    seen.add(layer.id);
    layers.push(layer);
  }
  const layerIds = new Set(layers.map((layer) => layer.id));
  const markers = [];
  const markerIds = new Set();
  for (const raw of Array.isArray(input.markers) ? input.markers : []) {
    if (markers.length >= MAX_MARKERS) break;
    const marker = normalizeMarker(raw, layerIds);
    if (!marker || markerIds.has(marker.id)) continue;
    markerIds.add(marker.id);
    markers.push(marker);
  }
  return {
    view: normalizeView(input.view),
    layers,
    markers,
    showJournal: input.showJournal !== false,
    showHome: input.showHome !== false
  };
}

function fail(code, message) {
  return { error: code, message };
}

function addLayer(map, input, id) {
  const current = normalizeMap(map);
  if (!idOf(id)) return fail("invalid_layer", "Layer id is invalid.");
  if (current.layers.some((layer) => layer.id === id)) return fail("invalid_layer", "That layer already exists.");
  if (current.layers.length >= MAX_LAYERS) {
    return fail("layer_limit", `A map can hold at most ${MAX_LAYERS} layers.`);
  }
  const name = text(input?.name, MAX_NAME);
  if (!name) return fail("invalid_layer", "A layer name is required.");
  const layer = {
    id,
    name,
    color: colorOf(input?.color, LAYER_COLORS[current.layers.length % LAYER_COLORS.length]),
    visible: true
  };
  return { map: { ...current, layers: current.layers.concat(layer) }, layer };
}

function updateLayer(map, layerId, input) {
  const current = normalizeMap(map);
  const id = idOf(layerId);
  const index = current.layers.findIndex((layer) => layer.id === id);
  if (index < 0) return fail("layer_not_found", "That layer was not found.");
  const layer = { ...current.layers[index] };
  if (input && Object.prototype.hasOwnProperty.call(input, "name")) {
    const name = text(input.name, MAX_NAME);
    if (!name) return fail("invalid_layer", "A layer name is required.");
    layer.name = name;
  }
  if (input && Object.prototype.hasOwnProperty.call(input, "color")) {
    layer.color = colorOf(input.color, layer.color);
  }
  if (input && Object.prototype.hasOwnProperty.call(input, "visible")) {
    layer.visible = input.visible !== false;
  }
  const layers = current.layers.slice();
  layers[index] = layer;
  return { map: { ...current, layers }, layer };
}

function removeLayer(map, layerId) {
  const current = normalizeMap(map);
  const id = idOf(layerId);
  if (!current.layers.some((layer) => layer.id === id)) {
    return fail("layer_not_found", "That layer was not found.");
  }
  return {
    map: {
      ...current,
      layers: current.layers.filter((layer) => layer.id !== id),
      markers: current.markers.filter((marker) => marker.layerId !== id)
    }
  };
}

function addMarker(map, input, id) {
  const current = normalizeMap(map);
  if (!idOf(id)) return fail("invalid_marker", "Marker id is invalid.");
  if (current.markers.some((marker) => marker.id === id)) return fail("invalid_marker", "That pin already exists.");
  if (current.markers.length >= MAX_MARKERS) {
    return fail("marker_limit", `A map can hold at most ${MAX_MARKERS} pins.`);
  }
  if (!current.layers.length) return fail("invalid_marker", "Add a layer before placing a pin.");
  const layerId = idOf(input?.layerId) || current.layers[0].id;
  const marker = normalizeMarker({ ...input, id, layerId, createdAt: new Date().toISOString() }, new Set(current.layers.map((layer) => layer.id)));
  if (!marker) return fail("invalid_marker", "A pin needs a title and a valid location.");
  return { map: { ...current, markers: current.markers.concat(marker) }, marker };
}

function updateMarker(map, markerId, input) {
  const current = normalizeMap(map);
  const id = idOf(markerId);
  const index = current.markers.findIndex((marker) => marker.id === id);
  if (index < 0) return fail("marker_not_found", "That pin was not found.");
  const previous = current.markers[index];
  const marker = normalizeMarker({
    ...previous,
    ...(input && typeof input === "object" ? input : {}),
    id: previous.id,
    createdAt: previous.createdAt
  }, new Set(current.layers.map((layer) => layer.id)));
  if (!marker) return fail("invalid_marker", "A pin needs a title and a valid location.");
  const markers = current.markers.slice();
  markers[index] = marker;
  return { map: { ...current, markers }, marker };
}

function removeMarker(map, markerId) {
  const current = normalizeMap(map);
  const id = idOf(markerId);
  if (!current.markers.some((marker) => marker.id === id)) {
    return fail("marker_not_found", "That pin was not found.");
  }
  return { map: { ...current, markers: current.markers.filter((marker) => marker.id !== id) } };
}

function setView(map, input) {
  const current = normalizeMap(map);
  const next = { ...current, view: normalizeView(input, current.view) };
  if (input && Object.prototype.hasOwnProperty.call(input, "showJournal")) {
    next.showJournal = input.showJournal !== false;
  }
  if (input && Object.prototype.hasOwnProperty.call(input, "showHome")) {
    next.showHome = input.showHome !== false;
  }
  return { map: next };
}

function haversineMeters(from, to) {
  const latitudeA = coord(from?.latitude ?? from?.lat, -90, 90);
  const longitudeA = coord(from?.longitude ?? from?.lng, -180, 180);
  const latitudeB = coord(to?.latitude ?? to?.lat, -90, 90);
  const longitudeB = coord(to?.longitude ?? to?.lng, -180, 180);
  if (latitudeA == null || longitudeA == null || latitudeB == null || longitudeB == null) return null;
  const earth = 6371000;
  const phi1 = latitudeA * Math.PI / 180;
  const phi2 = latitudeB * Math.PI / 180;
  const dPhi = (latitudeB - latitudeA) * Math.PI / 180;
  const dLambda = (longitudeB - longitudeA) * Math.PI / 180;
  const h = Math.sin(dPhi / 2) ** 2 + Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
  return earth * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function formatDistance(meters) {
  if (!Number.isFinite(meters) || meters < 0) return "";
  if (meters < 1000) return `${Math.round(meters)} m`;
  const km = meters / 1000;
  return km < 10 ? `${km.toFixed(2)} km` : `${Math.round(km)} km`;
}

function normalizeTiles(config) {
  const source = config && typeof config === "object" ? config : {};
  const url = String(source.tileUrl || "").trim();
  const safe = /^https:\/\/[^\s]*\{z\}[^\s]*\{x\}[^\s]*\{y\}[^\s]*$/.test(url) ? url : DEFAULT_TILE_URL;
  const maxRaw = Number(source.maxZoom);
  return {
    url: safe,
    attribution: text(source.attribution, 180) || "© OpenStreetMap contributors",
    minZoom: 2,
    maxZoom: Number.isFinite(maxRaw) ? Math.max(2, Math.min(19, Math.round(maxRaw))) : 19
  };
}

module.exports = {
  MAX_LAYERS,
  MAX_MARKERS,
  emptyMap,
  normalizeMap,
  addLayer,
  updateLayer,
  removeLayer,
  addMarker,
  updateMarker,
  removeMarker,
  setView,
  haversineMeters,
  formatDistance,
  normalizeTiles,
  idOf
};
