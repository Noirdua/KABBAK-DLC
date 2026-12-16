/* maps.js — personal map: OpenStreetMap base, custom layers, GPS, distances, journal pins. */
(function () {
  "use strict";

  const COLORS = ["#2563eb", "#15803d", "#c2410c", "#7c3aed", "#0f766e", "#be123c", "#a16207", "#334155"];
  let libraryPromise = null;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function hexColor(value, fallback) {
    const raw = String(value || "").trim();
    return /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : fallback;
  }

  function haversine(from, to) {
    const earth = 6371000;
    const phi1 = from.latitude * Math.PI / 180;
    const phi2 = to.latitude * Math.PI / 180;
    const dPhi = (to.latitude - from.latitude) * Math.PI / 180;
    const dLambda = (to.longitude - from.longitude) * Math.PI / 180;
    const h = Math.sin(dPhi / 2) ** 2 + Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
    return earth * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function formatDistance(meters) {
    if (!Number.isFinite(meters) || meters < 0) return "";
    if (meters < 1000) return `${Math.round(meters)} m`;
    const km = meters / 1000;
    return km < 10 ? `${km.toFixed(2)} km` : `${Math.round(km)} km`;
  }

  function nextColor(current) {
    const index = COLORS.indexOf(hexColor(current, ""));
    return COLORS[(index + 1) % COLORS.length];
  }

  function api(helpers, method, path, body) {
    const name = encodeURIComponent(helpers.pluginName || "maps");
    return helpers.requestJson(method, `/api/v1/plugins/${name}/server${path}`, body);
  }

  function blobUrl(blob) {
    return URL.createObjectURL(blob);
  }

  function loadLibrary(helpers) {
    if (window.L && typeof window.L.map === "function") return Promise.resolve(window.L);
    if (window.leaflet && typeof window.leaflet.map === "function") {
      window.L = window.leaflet;
      return Promise.resolve(window.L);
    }
    if (!libraryPromise) {
      const name = encodeURIComponent(helpers.pluginName || "maps");
      libraryPromise = (async () => {
        const cssBlob = await helpers.requestBlob("GET", `/api/v1/plugins/${name}/leaflet.css`);
        const cssUrl = blobUrl(cssBlob);
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = cssUrl;
        link.dataset.pluginAsset = helpers.pluginName || "maps";
        document.head.appendChild(link);
        const jsBlob = await helpers.requestBlob("GET", `/api/v1/plugins/${name}/leaflet.js`);
        const jsUrl = blobUrl(jsBlob);
        await new Promise((resolve, reject) => {
          const script = document.createElement("script");
          script.src = jsUrl;
          script.dataset.pluginAsset = helpers.pluginName || "maps";
          script.onload = () => resolve();
          script.onerror = () => reject(new Error("Map library failed to load."));
          document.head.appendChild(script);
        });
        const lib = window.L || window.leaflet;
        if (!lib || typeof lib.map !== "function") {
          throw new Error("Map library failed to start.");
        }
        window.L = lib;
        return lib;
      })().catch((error) => {
        libraryPromise = null;
        throw error;
      });
    }
    return libraryPromise;
  }

  function mount(root, helpers) {
    let cancelled = false;
    let state = null;
    let map = null;
    let pins = null;
    let measureLayer = null;
    let gpsLayer = null;
    let mode = "pan";
    let gps = null;
    let watchId = null;
    let measure = [];
    let place = null;
    let suppressView = false;
    let viewTimer = 0;
    let searchTimer = 0;

    const app = el("div", "maps-app");
    const bar = el("div", "maps-bar");
    const searchForm = el("form", "maps-search");
    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.placeholder = "Search a place";
    searchInput.setAttribute("aria-label", "Search a place");
    const searchBtn = el("button", "", "Search");
    searchBtn.type = "submit";
    searchForm.append(searchInput, searchBtn);
    const locateBtn = el("button", "", "GPS");
    const measureBtn = el("button", "", "Measure");
    const addBtn = el("button", "", "Add pin");
    const fitBtn = el("button", "", "Fit");
    const layersBtn = el("button", "maps-layers-toggle", "Layers");
    const status = el("div", "maps-status");
    const coords = el("div", "maps-status");
    bar.append(searchForm, locateBtn, measureBtn, addBtn, fitBtn, layersBtn, status, coords);
    const stage = el("div", "maps-stage");
    const canvas = el("div", "maps-canvas");
    const panel = el("div", "maps-panel");
    const results = el("div", "maps-results");
    stage.append(canvas, panel);
    app.append(bar, results, stage);
    root.replaceChildren(app);

    function setStatus(text, isError) {
      status.textContent = text || "";
      status.classList.toggle("is-error", Boolean(isError));
    }

    function setMode(next) {
      mode = next;
      measureBtn.classList.toggle("is-active", mode === "measure");
      addBtn.classList.toggle("is-active", mode === "place");
      canvas.classList.toggle("is-crosshair", mode === "measure" || mode === "place");
      if (mode !== "measure") {
        measure = [];
        measureLayer?.clearLayers();
      }
      if (mode !== "place") place = null;
      renderPanel();
    }

    function distanceFromGps(point) {
      if (!gps) return "";
      return formatDistance(haversine(gps, point));
    }

    function popupNode(lines, actions) {
      const box = el("div", "maps-popup");
      lines.filter(Boolean).forEach((line, index) => {
        box.appendChild(index === 0 ? el("strong", "", line) : el("div", "", line));
      });
      (actions || []).forEach((action) => {
        const button = el("button", "", action.label);
        button.type = "button";
        button.addEventListener("click", (event) => {
          event.preventDefault();
          action.run();
        });
        box.appendChild(button);
      });
      return box;
    }

    function redrawPins() {
      if (!map || !pins || !state) return;
      pins.clearLayers();
      const L = window.L;
      const layers = new Map((state.layers || []).map((layer) => [layer.id, layer]));
      (state.markers || []).forEach((marker) => {
        const layer = layers.get(marker.layerId);
        if (!layer || layer.visible === false) return;
        const dot = L.circleMarker([marker.latitude, marker.longitude], {
          radius: 8,
          color: "#ffffff",
          weight: 2,
          fillColor: hexColor(layer.color, "#2563eb"),
          fillOpacity: 0.95
        });
        const away = distanceFromGps(marker);
        dot.bindPopup(popupNode(
          [marker.title, marker.note, layer.name, away ? `${away} from you` : ""],
          [
            { label: "Edit", run: () => beginEdit(marker) },
            { label: "Delete", run: () => removeMarker(marker.id) }
          ]
        ));
        pins.addLayer(dot);
      });
      if (state.showJournal !== false) {
        (state.journal || []).forEach((entry) => {
          const dot = L.circleMarker([entry.latitude, entry.longitude], {
            radius: 7,
            color: "#7c3aed",
            weight: 2,
            fillColor: "#c4b5fd",
            fillOpacity: 0.95
          });
          const away = distanceFromGps(entry);
          const when = [entry.kind === "dream" ? "Dream" : "Journal", entry.occurredOn].filter(Boolean).join(" · ");
          dot.bindPopup(popupNode(
            [entry.title, when, entry.label, away ? `${away} from you` : ""],
            [{ label: "Open journal", run: () => helpers.ui?.openSection?.("journal") }]
          ));
          pins.addLayer(dot);
        });
      }
      if (state.showHome !== false && state.home) {
        const home = state.home;
        const dot = L.circleMarker([home.latitude, home.longitude], {
          radius: 9,
          color: "#111827",
          weight: 2,
          fillColor: "#f8fafc",
          fillOpacity: 1
        });
        const away = distanceFromGps(home);
        dot.bindPopup(popupNode(["Home", home.label, away ? `${away} from you` : ""]));
        pins.addLayer(dot);
      }
    }

    function visiblePoints() {
      if (!state) return [];
      const layers = new Map((state.layers || []).map((layer) => [layer.id, layer]));
      const points = (state.markers || [])
        .filter((marker) => layers.get(marker.layerId)?.visible !== false)
        .map((marker) => [marker.latitude, marker.longitude]);
      if (state.showJournal !== false) {
        (state.journal || []).forEach((entry) => points.push([entry.latitude, entry.longitude]));
      }
      if (state.showHome !== false && state.home) points.push([state.home.latitude, state.home.longitude]);
      if (gps) points.push([gps.latitude, gps.longitude]);
      return points;
    }

    function fit() {
      const points = visiblePoints();
      if (!map || !points.length) {
        setStatus("Nothing to fit yet.", true);
        return;
      }
      if (points.length === 1) {
        map.setView(points[0], 14);
        return;
      }
      map.fitBounds(points, { padding: [28, 28] });
    }

    function currentView() {
      if (!map) return state?.view || { latitude: 20, longitude: 0, zoom: 2 };
      const center = map.getCenter();
      return { latitude: center.lat, longitude: center.lng, zoom: map.getZoom() };
    }

    function saveView() {
      if (!map || !state || suppressView) return;
      window.clearTimeout(viewTimer);
      viewTimer = window.setTimeout(() => {
        const center = map.getCenter();
        api(helpers, "PATCH", "/view", {
          latitude: center.lat,
          longitude: center.lng,
          zoom: map.getZoom(),
          showJournal: state.showJournal !== false,
          showHome: state.showHome !== false
        }).then((next) => {
          if (!cancelled && next) state.view = next.view;
        }).catch(() => {});
      }, 400);
    }

    function applyState(next) {
      state = next;
      redrawPins();
      renderPanel();
    }

    async function mutate(method, path, body) {
      try {
        const next = await api(helpers, method, path, body);
        if (!cancelled) applyState(next);
        return next;
      } catch (error) {
        setStatus(error?.message || "Could not save the map.", true);
        return null;
      }
    }

    function beginEdit(marker) {
      place = {
        id: marker.id,
        latitude: marker.latitude,
        longitude: marker.longitude,
        title: marker.title,
        note: marker.note || "",
        layerId: marker.layerId
      };
      mode = "place";
      measureBtn.classList.remove("is-active");
      addBtn.classList.add("is-active");
      canvas.classList.add("is-crosshair");
      panel.classList.add("is-open");
      renderPanel();
      setStatus("Click the map to move the pin, then save.");
    }

    function removeMarker(id) {
      void mutate("DELETE", `/markers/${encodeURIComponent(id)}`);
    }

    function renderMeasure() {
      if (!measureLayer) return;
      measureLayer.clearLayers();
      if (measure.length < 1) return;
      const L = window.L;
      measure.forEach((point) => {
        measureLayer.addLayer(L.circleMarker(point, { radius: 4, color: "#111827", fillColor: "#fbbf24", fillOpacity: 1, weight: 1 }));
      });
      if (measure.length > 1) {
        measureLayer.addLayer(L.polyline(measure, { color: "#fbbf24", weight: 3 }));
        let total = 0;
        for (let i = 1; i < measure.length; i += 1) {
          total += haversine(
            { latitude: measure[i - 1].lat, longitude: measure[i - 1].lng },
            { latitude: measure[i].lat, longitude: measure[i].lng }
          );
        }
        setStatus(`Distance ${formatDistance(total)}`);
      }
    }

    function drawGps() {
      if (!gpsLayer) return;
      gpsLayer.clearLayers();
      if (!gps || !window.L) return;
      gpsLayer.addLayer(window.L.circleMarker([gps.latitude, gps.longitude], {
        radius: 6,
        color: "#1d4ed8",
        weight: 2,
        fillColor: "#60a5fa",
        fillOpacity: 0.9
      }));
      if (Number.isFinite(gps.accuracy) && gps.accuracy > 0) {
        gpsLayer.addLayer(window.L.circle([gps.latitude, gps.longitude], {
          radius: gps.accuracy,
          color: "#60a5fa",
          weight: 1,
          fillOpacity: 0.12
        }));
      }
    }

    function renderPanel() {
      panel.replaceChildren();
      if (!state) {
        panel.appendChild(el("p", "", "Loading map…"));
        return;
      }
      panel.appendChild(el("h2", "", "Layers"));
      (state.layers || []).forEach((layer) => {
        const row = el("div", "maps-layer");
        const toggle = document.createElement("input");
        toggle.type = "checkbox";
        toggle.checked = layer.visible !== false;
        toggle.setAttribute("aria-label", `Show ${layer.name}`);
        toggle.addEventListener("change", () => {
          void mutate("PATCH", `/layers/${encodeURIComponent(layer.id)}`, { visible: toggle.checked });
        });
        const swatch = el("i", "maps-swatch");
        swatch.style.background = hexColor(layer.color, "#2563eb");
        swatch.title = "Change color";
        swatch.addEventListener("click", () => {
          void mutate("PATCH", `/layers/${encodeURIComponent(layer.id)}`, { color: nextColor(layer.color) });
        });
        const count = (state.markers || []).filter((marker) => marker.layerId === layer.id).length;
        const label = el("span", "", layer.name);
        const meta = el("small", "", String(count));
        const remove = el("button", "", "Delete");
        remove.type = "button";
        remove.addEventListener("click", () => {
          if (remove.dataset.confirm !== "1") {
            remove.dataset.confirm = "1";
            remove.textContent = count ? "Delete pins?" : "Confirm";
            return;
          }
          void mutate("DELETE", `/layers/${encodeURIComponent(layer.id)}`);
        });
        row.append(toggle, swatch, label, meta, remove);
        panel.appendChild(row);
      });

      const add = el("form", "maps-add");
      const name = document.createElement("input");
      name.placeholder = "New layer";
      name.setAttribute("aria-label", "New layer name");
      name.maxLength = 60;
      const create = el("button", "", "Add layer");
      create.type = "submit";
      add.append(name, create);
      add.addEventListener("submit", (event) => {
        event.preventDefault();
        const value = name.value.trim();
        if (!value) return;
        name.value = "";
        void mutate("POST", "/layers", { name: value });
      });
      panel.appendChild(add);

      const journalRow = el("label", "maps-layer");
      const journalToggle = document.createElement("input");
      journalToggle.type = "checkbox";
      journalToggle.checked = state.showJournal !== false;
      journalToggle.addEventListener("change", () => {
        state.showJournal = journalToggle.checked;
        redrawPins();
        const view = currentView();
        void mutate("PATCH", "/view", {
          ...view,
          showJournal: journalToggle.checked,
          showHome: state.showHome !== false
        });
      });
      journalRow.append(journalToggle, el("span", "", `Journal (${(state.journal || []).length})`));
      panel.appendChild(journalRow);

      const homeRow = el("label", "maps-layer");
      const homeToggle = document.createElement("input");
      homeToggle.type = "checkbox";
      homeToggle.checked = state.showHome !== false;
      homeToggle.disabled = !state.home;
      homeToggle.addEventListener("change", () => {
        state.showHome = homeToggle.checked;
        redrawPins();
        const view = currentView();
        void mutate("PATCH", "/view", {
          ...view,
          showJournal: state.showJournal !== false,
          showHome: homeToggle.checked
        });
      });
      homeRow.append(homeToggle, el("span", "", state.home ? "Home" : "Home (set a profile location)"));
      panel.appendChild(homeRow);

      if (mode === "place") {
        const form = el("form", "maps-form");
        form.appendChild(el("h2", "", place?.id ? "Edit pin" : "New pin"));
        const title = document.createElement("input");
        title.placeholder = "Name";
        title.maxLength = 80;
        title.required = true;
        title.value = place?.title || "";
        const note = document.createElement("textarea");
        note.placeholder = "Note";
        note.maxLength = 500;
        note.value = place?.note || "";
        const layerSelect = document.createElement("select");
        (state.layers || []).forEach((layer) => {
          const option = el("option", "", layer.name);
          option.value = layer.id;
          layerSelect.appendChild(option);
        });
        if (place?.layerId) layerSelect.value = place.layerId;
        const coords = el("small", "", place
          ? `${Number(place.latitude).toFixed(5)}, ${Number(place.longitude).toFixed(5)}`
          : "Click the map, or use GPS.");
        const here = el("button", "", "Use my location");
        here.type = "button";
        here.addEventListener("click", () => {
          if (!gps) {
            locate(false);
            setStatus("Waiting for GPS…");
            return;
          }
          place = { ...(place || {}), latitude: gps.latitude, longitude: gps.longitude, title: title.value, note: note.value, layerId: layerSelect.value };
          coords.textContent = `${gps.latitude.toFixed(5)}, ${gps.longitude.toFixed(5)}`;
        });
        const save = el("button", "", "Save pin");
        save.type = "submit";
        const cancel = el("button", "", "Cancel");
        cancel.type = "button";
        cancel.addEventListener("click", () => setMode("pan"));
        form.append(title, note, layerSelect, coords, here, save, cancel);
        form.addEventListener("submit", (event) => {
          event.preventDefault();
          if (!place || !Number.isFinite(Number(place.latitude))) {
            setStatus("Click the map to choose a spot.", true);
            return;
          }
          const body = {
            title: title.value.trim(),
            note: note.value.trim(),
            layerId: layerSelect.value,
            latitude: Number(place.latitude),
            longitude: Number(place.longitude)
          };
          if (!body.title) {
            setStatus("A pin needs a name.", true);
            return;
          }
          const path = place.id ? `/markers/${encodeURIComponent(place.id)}` : "/markers";
          const method = place.id ? "PATCH" : "POST";
          mutate(method, path, body).then((next) => {
            if (next) setMode("pan");
          });
        });
        panel.appendChild(form);
      } else if (!(state.journal || []).length) {
        panel.appendChild(el("p", "", "Journal entries show here after they are saved with a location."));
      }
    }

    function showResults(items) {
      results.replaceChildren();
      if (!items?.length) return;
      items.slice(0, 5).forEach((item) => {
        const button = el("button", "maps-result");
        button.type = "button";
        button.append(el("span", "", item.display_name || "Place"), el("small", "", "Go"));
        button.addEventListener("click", () => {
          const lat = Number(item.lat);
          const lng = Number(item.lon);
          if (!Number.isFinite(lat) || !Number.isFinite(lng) || !map) return;
          map.setView([lat, lng], 15);
          results.replaceChildren();
        });
        results.appendChild(button);
      });
    }

    async function search(query) {
      const q = String(query || "").trim();
      if (q.length < 2) {
        results.replaceChildren();
        return;
      }
      setStatus("Searching…");
      try {
        const response = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&q=${encodeURIComponent(q)}`);
        if (!response.ok) throw new Error("search failed");
        const items = await response.json();
        if (cancelled) return;
        showResults(Array.isArray(items) ? items : []);
        setStatus(items?.length ? "" : "No places found.", !items?.length);
      } catch (_error) {
        setStatus("Place search is unavailable.", true);
      }
    }

    function applyGps(position, recenter) {
      gps = {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracy: position.coords.accuracy
      };
      drawGps();
      redrawPins();
      if (recenter && map) map.setView([gps.latitude, gps.longitude], Math.max(map.getZoom(), 15));
      setStatus(`GPS ±${Math.round(gps.accuracy || 0)} m`);
    }

    function locate(recenter) {
      if (!navigator.geolocation) {
        setStatus("GPS is not available in this browser.", true);
        return;
      }
      setStatus("Locating…");
      navigator.geolocation.getCurrentPosition(
        (position) => applyGps(position, recenter),
        () => setStatus("Could not read GPS.", true),
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 }
      );
      if (watchId == null) {
        watchId = navigator.geolocation.watchPosition(
          (position) => applyGps(position, false),
          () => {},
          { enableHighAccuracy: true, maximumAge: 10000 }
        );
      }
    }

    function capturePlaceForm() {
      const title = panel.querySelector(".maps-form input");
      const note = panel.querySelector(".maps-form textarea");
      const layer = panel.querySelector(".maps-form select");
      if (!title) return;
      place = {
        ...(place || {}),
        title: title.value,
        note: note?.value || "",
        layerId: layer?.value || place?.layerId || ""
      };
    }

    function onMapClick(event) {
      if (mode === "measure") {
        measure.push(event.latlng);
        renderMeasure();
        return;
      }
      if (mode === "place") {
        capturePlaceForm();
        place = {
          ...(place || {}),
          latitude: event.latlng.lat,
          longitude: event.latlng.lng
        };
        renderPanel();
        setStatus("Pin placed. Name it and save.");
      }
    }

    async function start() {
      try {
        await loadLibrary(helpers);
        const loaded = await api(helpers, "GET", "/map");
        if (cancelled) return;
        state = loaded;
        const L = window.L;
        const tiles = state.tiles || {};
        map = L.map(canvas, {
          zoomControl: false,
          minZoom: tiles.minZoom || 2,
          maxZoom: tiles.maxZoom || 19,
          attributionControl: true
        });
        L.control.zoom({ position: "topleft" }).addTo(map);
        L.control.scale({ imperial: false, metric: true }).addTo(map);
        L.tileLayer(tiles.url || "https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
          attribution: tiles.attribution || "© OpenStreetMap contributors",
          maxZoom: tiles.maxZoom || 19
        }).addTo(map);
        pins = L.layerGroup().addTo(map);
        measureLayer = L.layerGroup().addTo(map);
        gpsLayer = L.layerGroup().addTo(map);
        const view = state.view || { latitude: 20, longitude: 0, zoom: 2 };
        suppressView = true;
        if (state.home && view.zoom <= 2) {
          map.setView([state.home.latitude, state.home.longitude], 13);
        } else {
          map.setView([view.latitude, view.longitude], view.zoom || 2);
        }
        suppressView = false;
        map.on("click", onMapClick);
        map.on("moveend", saveView);
        map.on("mousemove", (event) => {
          coords.textContent = `${event.latlng.lat.toFixed(5)}, ${event.latlng.lng.toFixed(5)}`;
        });
        redrawPins();
        renderPanel();
        window.setTimeout(() => map?.invalidateSize(), 0);
      } catch (error) {
        if (cancelled) return;
        root.replaceChildren(el("p", "maps-message", error?.message || "Maps could not start. Reload DLC or restart the API, then open this page again."));
      }
    }

    locateBtn.addEventListener("click", () => locate(true));
    measureBtn.addEventListener("click", () => setMode(mode === "measure" ? "pan" : "measure"));
    addBtn.addEventListener("click", () => {
      if (mode === "place") {
        setMode("pan");
        return;
      }
      place = { title: "", note: "", layerId: state?.layers?.[0]?.id || "" };
      setMode("place");
      panel.classList.add("is-open");
      setStatus("Click the map to drop a pin.");
    });
    fitBtn.addEventListener("click", fit);
    layersBtn.addEventListener("click", () => panel.classList.toggle("is-open"));
    searchForm.addEventListener("submit", (event) => {
      event.preventDefault();
      void search(searchInput.value);
    });
    searchInput.addEventListener("input", () => {
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => search(searchInput.value), 700);
    });
    const onResize = () => map?.invalidateSize();
    window.addEventListener("resize", onResize);
    const stopSection = helpers.ui?.onSectionChange?.((detail) => {
      if (String(detail?.activeSection || "") === "maps") {
        window.setTimeout(() => map?.invalidateSize(), 0);
      }
    });
    const onKey = (event) => {
      if (event.key === "Escape") setMode("pan");
    };
    document.addEventListener("keydown", onKey);
    renderPanel();
    void start();

    return () => {
      cancelled = true;
      window.clearTimeout(viewTimer);
      window.clearTimeout(searchTimer);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("keydown", onKey);
      if (typeof stopSection === "function") stopSection();
      if (watchId != null && navigator.geolocation) navigator.geolocation.clearWatch(watchId);
      map?.remove();
      map = null;
    };
  }

  const host = window.TaroTimePluginHost;
  if (!host || typeof host.register !== "function") {
    return;
  }
  host.register({
    id: "maps",
    name: "Maps",
    kind: "gui",
    version: "1.0.0",
    section: { id: "maps", label: "Maps" },
    mount
  });
})();
