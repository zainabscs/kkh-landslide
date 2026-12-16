(function () {
  "use strict";
  var K = window.KKH;
  var $ = function (id) { return document.getElementById(id); };
  var DATA = "data/";
  var readout = $("readout");

  var TERRAIN_TILES = ["https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png"];
  var ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function getJson(file, optional) {
    return fetch(DATA + file).then(function (r) {
      if (!r.ok) { if (optional) return null; throw new Error(file + " (" + r.status + ")"); }
      return r.json();
    }).catch(function (e) { if (optional) return null; throw e; });
  }

  async function main() {
    var meta, segGeo, segCells, ptsGeo, results;
    try {
      var L = await Promise.all([getJson("meta.json"), getJson("segments.geojson"), getJson("segments_cells.json"),
                                 getJson("landslides.geojson"), getJson("model_results.json", true)]);
      meta = L[0]; segGeo = L[1]; segCells = L[2]; ptsGeo = L[3]; results = L[4];
    } catch (e) {
      readout.textContent = "Could not load the data files: " + e.message +
        ". Open this page through a web server (for example: python -m http.server), not by double-clicking the file.";
      return;
    }

    var W = meta.width, H = meta.height, b = meta.bounds;           // b = [west, south, east, north]
    var work = document.createElement("canvas");
    work.width = W; work.height = H;
    var wctx = work.getContext("2d", { willReadFrequently: true });
    async function loadGray(file) {
      var img = new Image();
      img.src = DATA + file;
      await img.decode();
      wctx.clearRect(0, 0, W, H);
      wctx.drawImage(img, 0, 0);
      return K.decodeGray(wctx.getImageData(0, 0, W, H).data);
    }
    var grids = await Promise.all(meta.factors.map(function (f) { return loadGray(f.file); }));
    var rf = meta.rf ? await loadGray(meta.rf.file) : null;
    if (!rf) { $("md-rf").disabled = true; }

    var feats = segGeo.features;
    var ids = feats.map(function (f) { return f.properties.id; });
    var byId = {};
    feats.forEach(function (f) { byId[f.properties.id] = f; });

    // extent of the highway pieces (this is what "zoom to the highway" shows)
    var x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    feats.forEach(function (f) { f.geometry.coordinates.forEach(function (p) {
      x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }); });
    var roadBounds = [[x0, y0], [x1, y1]];

    // ---------- state ----------
    var defaultVals = meta.factors.map(function (f) { return Math.round(f.weight * 100); });
    var vals = defaultVals.slice();
    var mode = "ahp", S = null, minClass = 1, is3D = false, selectedId = "", measuring = false, mpts = [];
    var segEdges = meta.class_edges;
    var COL = K.CLASS_COLORS.map(function (c) { return "rgb(" + c.join(",") + ")"; });

    // ---------- header texts ----------
    $("stat-ls").textContent = String(meta.counts.landslides);
    $("stat-seg").textContent = String(meta.counts.segments);
    $("ls-count").textContent = String(ptsGeo.features.length);
    $("credits").textContent = meta.credits;
    if (results && results.cv && results.cv.neg_matched && results.cv.neg_matched["Random forest"]) {
      $("stat-auc").textContent = results.cv.neg_matched["Random forest"].mean_auc.toFixed(2);
      $("stat-auc-box").hidden = false;
    }
    $("cr-note").textContent = meta.consistency_ratio != null
      ? "The default weights pass the AHP consistency check (ratio " + meta.consistency_ratio + ", must be below 0.1). Weights you set by hand are not checked."
      : "";

    // ---------- sliders ----------
    var pctEls = [], inputs = [];
    meta.factors.forEach(function (f, i) {
      var d = el("div", "slider");
      var top = el("div", "top");
      top.appendChild(el("span", null, f.label));
      var pct = el("span", "pct");
      top.appendChild(pct);
      var input = document.createElement("input");
      input.type = "range"; input.min = "0"; input.max = "100"; input.step = "1"; input.value = String(vals[i]);
      input.setAttribute("aria-label", f.label + " weight");
      input.addEventListener("input", function () { vals[i] = parseInt(input.value, 10); updatePct(); schedule(); });
      d.appendChild(top); d.appendChild(input);
      $("sliders").appendChild(d);
      pctEls.push(pct); inputs.push(input);
    });
    function updatePct() {
      var w = K.normalise(vals);
      for (var i = 0; i < w.length; i++) pctEls[i].textContent = Math.round(w[i] * 100) + " %";
    }
    updatePct();

    // ---------- map ----------
    var ESRI_DARK = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}";
    var ESRI_DARK_LABELS = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}";
    var ESRI_ATTR = "https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png?key=cb1_5r5e_1_373e5ec0bfeeb35d4d1bde61";
    var map = new maplibregl.Map({
      container: "map", maxPitch: 80, minZoom: 5, maxZoom: 17,
      style: { version: 8,
        sources: {
          dark: { type: "raster", tiles: [ESRI_DARK], tileSize: 256, maxzoom: 16, attribution: ESRI_ATTR },
          darkref: { type: "raster", tiles: [ESRI_DARK_LABELS], tileSize: 256, maxzoom: 16 },
          sat: { type: "raster", tiles: [ESRI], tileSize: 256, maxzoom: 19, attribution: "Imagery &copy; Esri and its data providers" },
          osm: { type: "raster", tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"], tileSize: 256, maxzoom: 19, attribution: "&copy; OpenStreetMap contributors" },
          dem: { type: "raster-dem", tiles: TERRAIN_TILES, tileSize: 256, maxzoom: 14, encoding: "terrarium",
                 attribution: "Terrain: AWS Terrain Tiles (SRTM, GMTED and others)" }
        },
        layers: [
          { id: "ground", type: "background", paint: { "background-color": "#0b1a28" } },
          { id: "dark", type: "raster", source: "dark" },
          { id: "sat", type: "raster", source: "sat", layout: { visibility: "none" } },
          { id: "osm", type: "raster", source: "osm", layout: { visibility: "none" } },
          { id: "hills", type: "hillshade", source: "dem",
            paint: { "hillshade-exaggeration": 0.5, "hillshade-shadow-color": "#000000", "hillshade-highlight-color": "#ffffff", "hillshade-accent-color": "#000000" } },
          { id: "darkref", type: "raster", source: "darkref" }
        ] },
      bounds: roadBounds, fitBoundsOptions: { padding: { top: 90, bottom: 90, left: 40, right: 400 } }
    });
    map.addControl(new maplibregl.NavigationControl({ showCompass: true, visualizePitch: true }), "top-right");
    map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-right");

    var out = document.createElement("canvas");
    out.width = W; out.height = H;
    var octx = out.getContext("2d");
    var corners = [[b[0], b[3]], [b[2], b[3]], [b[2], b[1]], [b[0], b[1]]];
    function paintUrl(rgba) { octx.putImageData(new ImageData(rgba, W, H), 0, 0); return out.toDataURL("image/png"); }

    function lineColor(edges) {
      return ["step", ["coalesce", ["get", "score"], -1], "#7f8c99", 0, COL[0], edges[0], COL[1], edges[1], COL[2], edges[2], COL[3]];
    }
    var lineWidth = function (a, z) { return ["interpolate", ["linear"], ["zoom"], 6, a, 12, z]; };

    // ---------- scoring and redraw ----------
    function className(score) {
      if (score !== score) return "no data";
      return mode === "ahp" ? meta.class_names[K.classIndex(score, segEdges)]
        : ["lowest quarter", "second quarter", "third quarter", "highest quarter"][K.classIndex(score, segEdges)];
    }
    function fmt(score) { return score !== score ? "n/a" : (mode === "ahp" ? score.toFixed(2) : score.toFixed(3)); }

    function updateSegments() {
      if (mode === "ahp") {
        var sc = K.segmentScores(S, segCells, ids);
        feats.forEach(function (f) { f.properties.score = sc[f.properties.id]; });
        segEdges = meta.class_edges;
      } else {
        feats.forEach(function (f) { f.properties.score = f.properties.rf_score; });
        var arr = feats.map(function (f) { return f.properties.score; });
        segEdges = [K.quantile(arr, 0.25), K.quantile(arr, 0.5), K.quantile(arr, 0.75)];
      }
      if (map.getSource("seg")) {
        map.getSource("seg").setData(segGeo);
        map.setPaintProperty("seg", "line-color", lineColor(segEdges));
      }
      rankList();
      if (selectedId) showPiece(byId[selectedId], false);
    }

    function legend() {
      var elL = $("legend");
      elL.textContent = "";
      if (mode === "ahp") {
        var e = meta.class_edges, labels = [
          meta.class_names[0] + " (below " + e[0] + ")", meta.class_names[1] + " (" + e[0] + " to " + e[1] + ")",
          meta.class_names[2] + " (" + e[1] + " to " + e[2] + ")", meta.class_names[3] + " (" + e[2] + " and above)"];
        var wrap = el("div", "legend");
        labels.forEach(function (t, i) {
          var item = el("span", i < minClass ? "subtle" : null);
          var chip = el("span", "chip"); chip.style.background = COL[i];
          item.appendChild(chip); item.appendChild(document.createTextNode(t + (i < minClass ? " (hidden)" : "")));
          wrap.appendChild(item);
        });
        elL.appendChild(wrap);
        elL.appendChild(el("p", "small", "Score from 1 (low) to 9 (very high), as in the reference paper. Cells below the chosen level are not drawn."));
      } else {
        elL.appendChild(el("div", "grad"));
        var lab = el("div", "gradlab"); lab.appendChild(el("span", null, "lower")); lab.appendChild(el("span", null, "higher relative susceptibility"));
        elL.appendChild(lab);
        elL.appendChild(el("p", "small", "Highway pieces are coloured in four groups by rank (quartiles of their mean score)."));
      }
    }

    function refresh() {
      var url;
      if (mode === "ahp") {
        S = K.combine(grids, K.normalise(vals), meta.q);
        url = paintUrl(K.colorizeClasses(S, meta.class_edges, 255, minClass));
      } else {
        url = paintUrl(K.colorizeRamp(rf, 255));
      }
      var src = map.getSource("susc");
      if (src) src.updateImage({ url: url, coordinates: corners });
      updateSegments();
      legend();
    }
    var timer = null;
    function schedule() { clearTimeout(timer); timer = setTimeout(refresh, 60); }

    // ---------- highway ranking and the piece panel ----------
    function bboxOf(f) {
      var x0_ = 1e9, y0_ = 1e9, x1_ = -1e9, y1_ = -1e9;
      f.geometry.coordinates.forEach(function (p) { x0_ = Math.min(x0_, p[0]); x1_ = Math.max(x1_, p[0]); y0_ = Math.min(y0_, p[1]); y1_ = Math.max(y1_, p[1]); });
      return [[x0_, y0_], [x1_, y1_]];
    }
    function zoomToPiece(f) {
      map.fitBounds(bboxOf(f), { padding: { top: 120, bottom: 120, left: 60, right: 420 }, maxZoom: 12.5, duration: 1400 });
    }
    function rankList() {
      var box = $("rank"); box.textContent = "";
      feats.filter(function (f) { return f.properties.score === f.properties.score; })
        .sort(function (a, c) { return c.properties.score - a.properties.score; }).slice(0, 10)
        .forEach(function (f, i) {
          var btn = el("button");
          btn.type = "button";
          btn.appendChild(el("span", null, (i + 1) + ". km " + f.properties.km_from + " to " + f.properties.km_to));
          btn.appendChild(el("span", "pct", fmt(f.properties.score)));
          btn.addEventListener("click", function () { showPiece(f, true); });
          box.appendChild(btn);
        });
    }
    function showPiece(f, zoom) {
      var p = f.properties;
      selectedId = p.id;
      if (map.getLayer("seg-sel")) map.setFilter("seg-sel", ["==", ["get", "id"], p.id]);
      $("piece").hidden = false;
      $("piece-title").textContent = "Highway piece " + p.id;
      $("piece-sub").textContent = "about km " + p.km_from + " to " + p.km_to + " from the southern end";
      $("piece-score").textContent = fmt(p.score);
      $("piece-class").textContent = className(p.score);
      var box = $("piece-contrib"); box.textContent = "";
      if (mode === "ahp") {
        var parts = K.contributions(grids, K.normalise(vals), segCells[p.id], meta.q);
        var mx = Math.max.apply(null, parts.map(function (c) { return c.contribution || 0; })) || 1, top = 0;
        parts.forEach(function (c, i) {
          var row = el("div", "b");
          row.appendChild(el("span", null, meta.factors[i].label.replace("Distance to ", "")));
          var tr = el("div", "track"), fill = el("div", "fill");
          fill.style.width = Math.round((c.contribution || 0) / mx * 100) + "%";
          tr.appendChild(fill); row.appendChild(tr);
          row.appendChild(el("span", "pct", c.mean === c.mean ? c.mean.toFixed(1) : "n/a"));
          box.appendChild(row);
          if ((c.contribution || 0) > (parts[top].contribution || 0)) top = i;
        });
        $("piece-why").textContent = "Biggest push: " + meta.factors[top].label.toLowerCase() + ". Bars show weight x mean rating; the number is the mean rating (1 to 9).";
      } else {
        $("piece-why").textContent = "The random forest is a black box here. Switch to the AHP view to see what drives a score; its global importances are in the Understand section.";
      }
      $("piece-note").textContent = "Averaged over " + p.cells + " map cells (about 290 m) within 1.5 km of this piece. Relative susceptibility, not a probability.";
      if (zoom) zoomToPiece(f);
    }
    $("piece-zoom").addEventListener("click", function () { if (selectedId) zoomToPiece(byId[selectedId]); });

    // ---------- identify tool: read every layer at the clicked cell ----------
    function identify(ll) {
      var idx = K.cellIndex(ll.lng, ll.lat, b, W, H);
      var box = el("div");
      box.appendChild(el("b", null, ll.lat.toFixed(4) + "\u00b0 N, " + ll.lng.toFixed(4) + "\u00b0 E"));
      if (idx < 0 || grids[0][idx] === 0) {
        box.appendChild(el("div", "small", "No data here: this is outside the 10 km corridor around the highway."));
      } else {
        var w = K.normalise(vals), num = 0, den = 0, lines = [];
        meta.factors.forEach(function (f, i) {
          var r = grids[i][idx];
          if (r > 0) { num += w[i] * r / meta.q; den += w[i]; lines.push(f.label + ": " + (r / meta.q).toFixed(1) + " of 9"); }
        });
        var s = den > 0 ? num / den : NaN;
        box.appendChild(el("div", null, "AHP score " + s.toFixed(2) + " (" + meta.class_names[K.classIndex(s, meta.class_edges)] + ")"));
        lines.forEach(function (t) { box.appendChild(el("div", "small", t)); });
        if (rf && rf[idx] > 0) {
          box.appendChild(el("div", "small", "Random forest: " + K.rfValue(rf[idx], meta.rf.lo, meta.rf.hi).toFixed(3) + " (relative)"));
        }
        box.appendChild(el("div", "small", "Values are averages over a cell of about 290 m."));
      }
      new maplibregl.Popup({ closeButton: true, maxWidth: "280px" }).setLngLat(ll).setDOMContent(box).addTo(map);
    }

    // ---------- measure tool ----------
    function updateMeasure() {
      var fc = { type: "FeatureCollection", features: [] };
      if (mpts.length > 1) fc.features.push({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: mpts } });
      mpts.forEach(function (p) { fc.features.push({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: p } }); });
      if (map.getSource("measure")) map.getSource("measure").setData(fc);
      $("measure-out").textContent = mpts.length > 1 ? "Measured: " + K.pathLengthKm(mpts).toFixed(2) + " km (straight lines between your clicks)"
        : (measuring ? "Click points on the map to measure a distance." : "");
    }
    function setMeasure(on) {
      measuring = on;
      $("tool-measure").setAttribute("aria-pressed", String(on));
      map.getCanvas().style.cursor = on ? "crosshair" : "";
      updateMeasure();
    }

    // ---------- fly along the highway ----------
    var step = Math.max(1, Math.floor(feats.length / 10)), way = [];
    feats.forEach(function (f, i) { if (i % step === 0) { var c = f.geometry.coordinates; way.push(c[Math.floor(c.length / 2)]); } });
    var touring = false, tourI = 0, tourTimer = null;
    function stopTour() {
      touring = false; clearTimeout(tourTimer);
      $("tool-tour").setAttribute("aria-pressed", "false"); $("tool-tour").textContent = "Fly along the road";
    }
    function tourStep() {
      if (!touring) return;
      if (tourI >= way.length) { stopTour(); return; }
      var c = way[tourI++];
      map.flyTo({ center: c, zoom: 10.6, pitch: is3D ? 62 : 25, bearing: -20 + (tourI * 9) % 50, duration: 5000, essential: true });
      map.once("moveend", function () { if (touring) tourTimer = setTimeout(tourStep, 600); });
    }
    function startTour() {
      touring = true; tourI = 0;
      $("tool-tour").setAttribute("aria-pressed", "true"); $("tool-tour").textContent = "Stop the flight";
      tourStep();
    }

    // ---------- 2D / 3D, basemap, mode ----------
    var currentBase = "dark", darkErrors = 0;
    function setBasemap(id) {
      currentBase = id;
      var show = { dark: ["dark", "darkref"], relief: ["darkref"], sat: ["sat"], osm: ["osm"] }[id];
      ["dark", "darkref", "sat", "osm"].forEach(function (k) { vis(k, show.indexOf(k) >= 0); });
      ["dark", "relief", "sat", "osm"].forEach(function (k) { $("bm-" + k).setAttribute("aria-pressed", String(k === id)); });
      if (id === "relief") {                        // relief only: the shading must be visible
        $("lay-hills").checked = true; vis("hills", true);
        map.setPaintProperty("hills", "hillshade-exaggeration", 0.8);
      } else {
        map.setPaintProperty("hills", "hillshade-exaggeration", 0.5);
      }
    }
    function set3D(on) {
      is3D = on;
      $("v-3d").setAttribute("aria-pressed", String(on)); $("v-2d").setAttribute("aria-pressed", String(!on));
      $("exag-row").hidden = !on;
      if (on) {
        map.setTerrain({ source: "dem", exaggeration: parseFloat($("exag").value) });
        map.easeTo({ pitch: 62, bearing: -15, duration: 1000 });
      } else {
        map.setTerrain(null);
        map.easeTo({ pitch: 0, bearing: 0, duration: 800 });
      }
    }
    function setMode(m) {
      mode = m;
      $("md-ahp").setAttribute("aria-pressed", String(m === "ahp")); $("md-rf").setAttribute("aria-pressed", String(m === "rf"));
      $("tune").style.display = m === "ahp" ? "" : "none";
      $("min-class").disabled = m !== "ahp";
      refresh();
    }
    function zoomToRoad() {
      map.fitBounds(roadBounds, { padding: { top: 90, bottom: 90, left: 40, right: 400 }, duration: 1500, pitch: is3D ? 55 : 0, bearing: 0 });
    }

    $("bm-dark").addEventListener("click", function () { setBasemap("dark"); });
    $("bm-relief").addEventListener("click", function () { setBasemap("relief"); });
    $("bm-sat").addEventListener("click", function () { setBasemap("sat"); });
    $("bm-osm").addEventListener("click", function () { setBasemap("osm"); });
    $("v-2d").addEventListener("click", function () { if (is3D) set3D(false); });
    $("v-3d").addEventListener("click", function () { if (!is3D) set3D(true); });
    $("md-ahp").addEventListener("click", function () { setMode("ahp"); });
    $("md-rf").addEventListener("click", function () { if (rf) setMode("rf"); });
    $("exag").addEventListener("input", function () { if (is3D) map.setTerrain({ source: "dem", exaggeration: parseFloat($("exag").value) }); });
    $("reset").addEventListener("click", function () {
      vals = defaultVals.slice(); inputs.forEach(function (inp, i) { inp.value = String(vals[i]); }); updatePct(); refresh();
    });
    $("opacity").addEventListener("input", function () { if (map.getLayer("susc")) map.setPaintProperty("susc", "raster-opacity", $("opacity").value / 100); });
    $("min-class").addEventListener("change", function () { minClass = parseInt($("min-class").value, 10); refresh(); });
    function vis(id, on) { if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none"); }
    $("lay-susc").addEventListener("change", function () { vis("susc", $("lay-susc").checked); });
    $("lay-seg").addEventListener("change", function () { var on = $("lay-seg").checked; ["seg-casing", "seg-hover", "seg-sel", "seg"].forEach(function (id) { vis(id, on); }); });
    $("lay-ls").addEventListener("change", function () { vis("ls", $("lay-ls").checked); });
    $("lay-hills").addEventListener("change", function () { vis("hills", $("lay-hills").checked); });
    $("tool-zoom").addEventListener("click", zoomToRoad);
    $("nav-zoom").addEventListener("click", zoomToRoad);
    $("hero-explore").addEventListener("click", function () { $("hero").hidden = true; $("show-hero").hidden = false; zoomToRoad(); });
    $("hero-close").addEventListener("click", function () { $("hero").hidden = true; $("show-hero").hidden = false; });
    $("show-hero").addEventListener("click", function () { $("hero").hidden = false; $("show-hero").hidden = true; });
    $("tool-tour").addEventListener("click", function () { if (touring) stopTour(); else startTour(); });
    $("tool-measure").addEventListener("click", function () { setMeasure(!measuring); });
    $("tool-clear").addEventListener("click", function () { mpts = []; if (measuring) setMeasure(false); else updateMeasure(); });
    $("nav-tune").addEventListener("click", function () { $("side").scrollTo ? $("side").scrollTo({ top: $("tune").offsetTop - 20 }) : 0; });

    // ---------- results and importance (Understand section) ----------
    function renderResults() {
      var box = $("results"); box.textContent = "";
      if (!results || !results.cv) {
        box.appendChild(el("p", "small", "The test results will appear here once model_results.json (from Step 8) is copied into the data folder."));
        return;
      }
      var titles = { neg_random: "Easy test: random non-landslide places", neg_matched: "Hard test: non-landslide places matched to the landslides by distance from the road" };
      Object.keys(titles).forEach(function (neg) {
        var g = results.cv[neg];
        if (!g) return;
        box.appendChild(el("h4", null, titles[neg]));
        Object.keys(g).forEach(function (model) {
          var m = g[model], leak = /random split/i.test(model);
          var row = el("div", "barrow" + (leak ? " leak" : ""));
          row.appendChild(el("span", null, model));
          var tr = el("div", "track"), fill = el("div", "fill");
          var pct = function (v) { return Math.max(0, Math.min(100, (v - 0.5) / 0.5 * 100)); };
          fill.style.width = pct(m.mean_auc) + "%";
          tr.appendChild(fill);
          var wh = el("div", "whisker");
          wh.style.left = pct(m.mean_auc - m.std_auc) + "%"; wh.style.width = (pct(m.mean_auc + m.std_auc) - pct(m.mean_auc - m.std_auc)) + "%";
          tr.appendChild(wh);
          row.appendChild(tr);
          row.appendChild(el("span", "val", m.mean_auc.toFixed(2) + " \u00b1 " + m.std_auc.toFixed(2)));
          box.appendChild(row);
        });
      });
      var imp = results.permutation_importance_neg_matched, ib = $("importance");
      ib.textContent = "";
      if (imp) {
        var keys = Object.keys(imp).sort(function (a, c) { return imp[c] - imp[a]; });
        var mx = Math.max.apply(null, keys.map(function (k) { return Math.max(imp[k], 0); })) || 1;
        keys.forEach(function (k) {
          var row = el("div", "barrow");
          row.appendChild(el("span", null, k));
          var tr = el("div", "track"), fill = el("div", "fill");
          fill.style.width = Math.max(0, imp[k]) / mx * 100 + "%";
          tr.appendChild(fill); row.appendChild(tr);
          row.appendChild(el("span", "val", imp[k].toFixed(3)));
          ib.appendChild(row);
        });
      }
    }
    renderResults();

    // ---------- map layers ----------
    map.on("load", function () {
      S = K.combine(grids, K.normalise(vals), meta.q);
      map.addSource("susc", { type: "image", url: paintUrl(K.colorizeClasses(S, meta.class_edges, 255, minClass)), coordinates: corners });
      map.addLayer({ id: "susc", type: "raster", source: "susc",
                     paint: { "raster-opacity": $("opacity").value / 100, "raster-resampling": "linear", "raster-fade-duration": 0 } }, "darkref");
      map.addSource("seg", { type: "geojson", data: segGeo });
      var lc = { "line-cap": "round", "line-join": "round" };
      map.addLayer({ id: "seg-casing", type: "line", source: "seg", layout: lc,
                     paint: { "line-color": "#000000", "line-width": lineWidth(6, 12), "line-opacity": 0.8 } });
      map.addLayer({ id: "seg-hover", type: "line", source: "seg", layout: lc, filter: ["==", ["get", "id"], ""],
                     paint: { "line-color": "#ffffff", "line-width": lineWidth(9, 16), "line-opacity": 0.95 } });
      map.addLayer({ id: "seg-sel", type: "line", source: "seg", layout: lc, filter: ["==", ["get", "id"], ""],
                     paint: { "line-color": "#63d8f7", "line-width": lineWidth(10, 18), "line-opacity": 1 } });
      map.addLayer({ id: "seg", type: "line", source: "seg", layout: lc,
                     paint: { "line-color": lineColor(meta.class_edges), "line-width": lineWidth(3.5, 8) } });
      map.addSource("ls", { type: "geojson", data: ptsGeo });
      map.addLayer({ id: "ls", type: "circle", source: "ls", layout: { visibility: "none" },
                     paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 7, 2.5, 12, 6], "circle-color": "#ffffff",
                              "circle-stroke-color": "#08131f", "circle-stroke-width": 1.2 } });
      map.addSource("measure", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({ id: "measure-line", type: "line", source: "measure", filter: ["==", ["geometry-type"], "LineString"],
                     paint: { "line-color": "#ffd24d", "line-width": 3, "line-dasharray": [2, 1] } });
      map.addLayer({ id: "measure-pts", type: "circle", source: "measure", filter: ["==", ["geometry-type"], "Point"],
                     paint: { "circle-radius": 5, "circle-color": "#ffd24d", "circle-stroke-color": "#08131f", "circle-stroke-width": 1.5 } });

      map.on("mousemove", function (e) {
        var hit = map.queryRenderedFeatures(e.point, { layers: ["seg"] });
        map.setFilter("seg-hover", ["==", ["get", "id"], hit.length ? hit[0].properties.id : ""]);
        if (!measuring) map.getCanvas().style.cursor = hit.length ? "pointer" : "";
        var t = e.lngLat.lat.toFixed(4) + "\u00b0 N  " + e.lngLat.lng.toFixed(4) + "\u00b0 E  |  zoom " + map.getZoom().toFixed(1);
        if (is3D && map.queryTerrainElevation) {
          var z = map.queryTerrainElevation(e.lngLat);
          if (z != null) t += "  |  elevation " + Math.round(z).toLocaleString("en-US") + " m";
        } else {
          t += "  |  switch to 3D terrain to read elevation";
        }
        readout.textContent = t;
      });
      map.on("click", function (e) {
        if (measuring) { mpts.push([e.lngLat.lng, e.lngLat.lat]); updateMeasure(); return; }
        var hit = map.queryRenderedFeatures(e.point, { layers: ["seg"] });
        if (hit.length) { showPiece(byId[hit[0].properties.id] || hit[0], false); return; }
        identify(e.lngLat);
      });
      map.on("dragstart", stopTour);
      map.on("error", function (e) {
        if (e && e.sourceId === "dark" && currentBase === "dark" && ++darkErrors >= 3) {
          setBasemap("relief");
          readout.textContent = "The dark basemap could not be loaded, so the relief-only view is shown. You can still pick Satellite or Streets.";
        }
      });

      updateSegments();
      legend();
      readout.textContent = meta.counts.segments + " highway pieces, " + meta.counts.landslides + " landslide points. Click a highway piece, or any coloured cell.";
    });

    setMode("ahp");
    window.__kkh = { map: map };      // handy for the browser console
  }

  main().catch(function (e) { readout.textContent = "Something went wrong: " + e.message; console.error(e); });
})();
