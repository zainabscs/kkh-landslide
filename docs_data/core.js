/* Pure functions for the KKH susceptibility web map. No browser needed, so they can be tested with Node. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.KKH = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var CLASS_NAMES = ["Low", "Moderate", "High", "Very high"];
  var CLASS_COLORS = [[44, 123, 182], [255, 255, 191], [253, 174, 97], [215, 25, 28]];
  // simple dark-to-bright ramp for the random forest view
  var RAMP = [[0, 0, 4], [87, 16, 110], [188, 55, 84], [249, 142, 9], [252, 255, 164]];

  // take the red channel of RGBA pixels (our pictures are grayscale, so R = G = B)
  function decodeGray(rgba) {
    var n = rgba.length / 4, out = new Uint8Array(n);
    for (var i = 0; i < n; i++) out[i] = rgba[4 * i];
    return out;
  }

  function normalise(w) {
    var s = 0, i;
    for (i = 0; i < w.length; i++) s += w[i];
    var out = new Array(w.length);
    for (i = 0; i < w.length; i++) out[i] = s > 0 ? w[i] / s : 1 / w.length;
    return out;
  }

  // weighted overlay: S = sum(w * rating) / sum(w), over the factors that have data in that cell
  function combine(grids, weights, q) {
    var n = grids[0].length, k = grids.length, S = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var num = 0, den = 0;
      for (var f = 0; f < k; f++) {
        var r = grids[f][i];
        if (r > 0) { num += weights[f] * r; den += weights[f]; }
      }
      S[i] = den > 0 ? num / (den * q) : NaN;
    }
    return S;
  }

  function classIndex(s, edges) {
    var c = 0;
    for (var i = 0; i < edges.length; i++) if (s >= edges[i]) c++;
    return c;
  }

  function colorizeClasses(S, edges, alpha, minClass) {
    var out = new Uint8ClampedArray(S.length * 4), lo = minClass || 0;
    for (var i = 0; i < S.length; i++) {
      var s = S[i];
      if (s !== s) continue;                       // NaN stays transparent
      var ci = classIndex(s, edges);
      if (ci < lo) continue;                       // hidden class stays transparent
      var col = CLASS_COLORS[ci];
      out[4 * i] = col[0]; out[4 * i + 1] = col[1]; out[4 * i + 2] = col[2]; out[4 * i + 3] = alpha;
    }
    return out;
  }

  function ramp(t) {
    t = Math.max(0, Math.min(1, t));
    var x = t * (RAMP.length - 1), i = Math.min(RAMP.length - 2, Math.floor(x)), f = x - i;
    var a = RAMP[i], b = RAMP[i + 1];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
  }

  function colorizeRamp(grid, alpha) {
    var out = new Uint8ClampedArray(grid.length * 4);
    for (var i = 0; i < grid.length; i++) {
      var v = grid[i];
      if (v === 0) continue;
      var c = ramp((v - 1) / 254);
      out[4 * i] = c[0]; out[4 * i + 1] = c[1]; out[4 * i + 2] = c[2]; out[4 * i + 3] = alpha;
    }
    return out;
  }

  // mean score of each highway piece over the map cells it owns
  function segmentScores(S, cellsById, ids) {
    var out = {};
    for (var k = 0; k < ids.length; k++) {
      var cells = cellsById[ids[k]], sum = 0, n = 0;
      for (var j = 0; j < cells.length; j++) {
        var s = S[cells[j]];
        if (s === s) { sum += s; n++; }
      }
      out[ids[k]] = n ? sum / n : NaN;
    }
    return out;
  }

  function quantile(values, p) {
    var a = values.filter(function (v) { return v === v; }).sort(function (x, y) { return x - y; });
    if (!a.length) return NaN;
    var pos = (a.length - 1) * p, lo = Math.floor(pos), hi = Math.ceil(pos);
    return a[lo] + (a[hi] - a[lo]) * (pos - lo);
  }

  // what drives the score of one highway piece: mean rating of each factor over the piece's cells,
  // times its (normalised) weight. The contributions add up to about the piece's score.
  function contributions(grids, weights, cells, q) {
    var k = grids.length, sums = [], cnt = [], f, j;
    for (f = 0; f < k; f++) { sums.push(0); cnt.push(0); }
    for (j = 0; j < cells.length; j++) {
      for (f = 0; f < k; f++) {
        var r = grids[f][cells[j]];
        if (r > 0) { sums[f] += r; cnt[f]++; }
      }
    }
    var out = [];
    for (f = 0; f < k; f++) {
      var mean = cnt[f] ? sums[f] / cnt[f] / q : NaN;
      out.push({ mean: mean, weight: weights[f], contribution: mean === mean ? mean * weights[f] : 0 });
    }
    return out;
  }

  // ---- GIS helpers -------------------------------------------------------------------------
  var D2R = Math.PI / 180;
  function mercY(latDeg) { return Math.log(Math.tan(Math.PI / 4 + latDeg * D2R / 2)); }
  function invMercY(y) { return (2 * Math.atan(Math.exp(y)) - Math.PI / 2) / D2R; }

  // which cell of the web grid contains this lon/lat? (-1 if outside). bounds = [west, south, east, north];
  // the grid is evenly spaced in Web Mercator, so x is linear in longitude and y is linear in mercY(latitude).
  function cellIndex(lon, lat, bounds, W, H) {
    var fx = (lon - bounds[0]) / (bounds[2] - bounds[0]);
    var fy = (mercY(bounds[3]) - mercY(lat)) / (mercY(bounds[3]) - mercY(bounds[1]));
    if (!(fx >= 0 && fx < 1 && fy >= 0 && fy < 1)) return -1;
    return Math.floor(fy * H) * W + Math.floor(fx * W);
  }

  // centre of a grid cell as [lon, lat]
  function cellLonLat(index, bounds, W, H) {
    var row = Math.floor(index / W), col = index % W;
    var lon = bounds[0] + (col + 0.5) / W * (bounds[2] - bounds[0]);
    var y = mercY(bounds[3]) - (row + 0.5) / H * (mercY(bounds[3]) - mercY(bounds[1]));
    return [lon, invMercY(y)];
  }

  function haversineKm(a, b) {                     // a, b = [lon, lat]
    var R = 6371.0088, dLat = (b[1] - a[1]) * D2R, dLon = (b[0] - a[0]) * D2R;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(a[1] * D2R) * Math.cos(b[1] * D2R) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function pathLengthKm(points) {
    var t = 0;
    for (var i = 1; i < points.length; i++) t += haversineKm(points[i - 1], points[i]);
    return t;
  }

  // stored random-forest picture value (1..255) back to the score, using the stretch saved in meta.json
  function rfValue(v, lo, hi) { return v === 0 ? NaN : lo + (v - 1) / 254 * (hi - lo); }

  return {
    CLASS_NAMES: CLASS_NAMES, CLASS_COLORS: CLASS_COLORS,
    decodeGray: decodeGray, normalise: normalise, combine: combine, classIndex: classIndex,
    colorizeClasses: colorizeClasses, colorizeRamp: colorizeRamp, ramp: ramp,
    segmentScores: segmentScores, quantile: quantile, contributions: contributions, mercY: mercY, invMercY: invMercY, cellIndex: cellIndex, cellLonLat: cellLonLat, haversineKm: haversineKm, pathLengthKm: pathLengthKm, rfValue: rfValue
  };
});
