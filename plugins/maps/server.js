"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const model = require("./model.js");

function createId(prefix) {
  return `${prefix}${crypto.randomBytes(4).toString("hex")}`;
}

function clientIdOf(request, response) {
  const auth = response.locals?.auth || request.auth || {};
  return String(auth.clientId || "").trim();
}

function userFile(dataDir, clientId) {
  const safe = clientId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
  return path.join(dataDir, "users", `${safe}.json`);
}

function readMap(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return model.normalizeMap(parsed?.map || parsed);
  } catch (error) {
    if (error && error.code === "ENOENT") return model.emptyMap();
    return model.emptyMap();
  }
}

function writeMap(file, map) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, map }, null, 2)}\n`, "utf8");
}

function journalPins(profile, clientId) {
  try {
    const notes = profile.listProfileNotes(clientId, { hydrateAttachments: false });
    return (Array.isArray(notes) ? notes : []).flatMap((note) => {
      const latitude = Number(note?.latitude);
      const longitude = Number(note?.longitude);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return [];
      return [{
        id: String(note.id || ""),
        title: String(note.title || "Journal").slice(0, 120),
        kind: note.kind === "dream" ? "dream" : "waking",
        occurredOn: String(note.occurredOn || ""),
        latitude,
        longitude,
        label: String(note.locationLabel || "").slice(0, 200)
      }];
    });
  } catch (_error) {
    return [];
  }
}

function homePin(profile, clientId) {
  try {
    const summary = profile.getProfileSummary(clientId, { hydrateAttachments: false });
    const location = summary?.location;
    const latitude = Number(location?.latitude);
    const longitude = Number(location?.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
    return {
      latitude,
      longitude,
      label: String(location.label || "").slice(0, 200)
    };
  } catch (_error) {
    return null;
  }
}

module.exports = function register(router, ctx) {
  const { createHttpError } = ctx;
  const profile = ctx.requireApi("src/services/profile-service");

  function fileFor(request, response) {
    const clientId = clientIdOf(request, response);
    if (!clientId) {
      throw createHttpError(401, "auth_required", "Sign in to use Maps.");
    }
    return { clientId, file: userFile(ctx.dataDir, clientId) };
  }

  function payload(clientId, map) {
    return {
      ...map,
      journal: journalPins(profile, clientId),
      home: homePin(profile, clientId),
      tiles: model.normalizeTiles(ctx.readConfig())
    };
  }

  function apply(request, response, result) {
    if (result.error) {
      const status = result.error.endsWith("_not_found") ? 404 : 400;
      throw createHttpError(status, result.error, result.message);
    }
    const { clientId, file } = fileFor(request, response);
    writeMap(file, result.map);
    response.apiSuccess(payload(clientId, result.map));
  }

  router.get("/map", (request, response) => {
    const { clientId, file } = fileFor(request, response);
    response.apiSuccess(payload(clientId, readMap(file)));
  });

  router.patch("/view", (request, response) => {
    const { file } = fileFor(request, response);
    const body = request.body && typeof request.body === "object" ? request.body : {};
    apply(request, response, model.setView(readMap(file), body));
  });

  router.post("/layers", (request, response) => {
    const { file } = fileFor(request, response);
    const body = request.body && typeof request.body === "object" ? request.body : {};
    apply(request, response, model.addLayer(readMap(file), body, createId("layer_")));
  });

  router.patch("/layers/:layerId", (request, response) => {
    const { file } = fileFor(request, response);
    const body = request.body && typeof request.body === "object" ? request.body : {};
    apply(request, response, model.updateLayer(readMap(file), request.params.layerId, body));
  });

  router.delete("/layers/:layerId", (request, response) => {
    const { file } = fileFor(request, response);
    apply(request, response, model.removeLayer(readMap(file), request.params.layerId));
  });

  router.post("/markers", (request, response) => {
    const { file } = fileFor(request, response);
    const body = request.body && typeof request.body === "object" ? request.body : {};
    apply(request, response, model.addMarker(readMap(file), body, createId("marker_")));
  });

  router.patch("/markers/:markerId", (request, response) => {
    const { file } = fileFor(request, response);
    const body = request.body && typeof request.body === "object" ? request.body : {};
    apply(request, response, model.updateMarker(readMap(file), request.params.markerId, body));
  });

  router.delete("/markers/:markerId", (request, response) => {
    const { file } = fileFor(request, response);
    apply(request, response, model.removeMarker(readMap(file), request.params.markerId));
  });
};
