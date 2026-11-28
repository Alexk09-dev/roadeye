/* RoadEye — driver threat radar
   Live GPS map + 150 m forward radar with distinct alert sounds. All data is local. */

(() => {
  "use strict";

  /* ------------------------------------------------------------------ types */
  const TYPES = {
    radar: { label: "Speed radar", short: "RADAR", color: "#f5b301", glyph: "◎", radius: 150 },
    laser: { label: "Laser / lidar", short: "LASER", color: "#ff8a00", glyph: "⌖", radius: 150 },
    police: { label: "Police", short: "POLICE", color: "#3d8bff", glyph: "★", radius: 150 },
    checkpoint: { label: "Checkpoint", short: "CHECKPOINT", color: "#a855f7", glyph: "⛔", radius: 150 },
    hazard: { label: "Hazard", short: "HAZARD", color: "#ff4d4d", glyph: "⚠", radius: 120 },
    accident: { label: "Accident", short: "ACCIDENT", color: "#ff6b2c", glyph: "✕", radius: 150 },
  };

  const RING_RADIUS = 150; // metres shown on the map + radar
  const KEYS = {
    points: "roadeye.points.v1",
    settings: "roadeye.settings.v1",
    pin: "roadeye.pin.v1",
    intro: "roadeye.intro.v1",
  };
  const DEFAULTS = { sound: true, vibrate: true, aheadOnly: true, wake: true };

  const $ = (sel) => document.querySelector(sel);
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /* ------------------------------------------------------------------ state */
  const state = {
    points: loadPoints(),
    settings: loadSettings(),
    pin: localStorage.getItem(KEYS.pin) || "1234",
    pos: null, // {lat, lng}
    accuracy: null,
    speed: 0, // m/s
    heading: null, // deg, 0 = north
    lastFixAt: 0,
    admin: false,
    placing: false,
    placeType: "radar",
    editingId: null,
    pendingLatLng: null,
    modalType: "radar",
    detected: [],
    alerting: [],
    primary: null,
    mapReady: false,
    following: true,
    wakeLock: null,
    installEvent: null,
    lastCycle: 0,
  };

  function loadPoints() {
    try {
      const raw = JSON.parse(localStorage.getItem(KEYS.points) || "[]");
      if (!Array.isArray(raw)) return [];
      return raw.filter((p) => p && TYPES[p.type] && Number.isFinite(p.lat) && Number.isFinite(p.lng)).map(normalizePoint);
    } catch {
      return [];
    }
  }

  function normalizePoint(p) {
    return {
      id: p.id || uid(),
      type: TYPES[p.type] ? p.type : "hazard",
      label: String(p.label || TYPES[p.type]?.label || "Threat").slice(0, 60),
      lat: Number(p.lat),
      lng: Number(p.lng),
      radius: clamp(Number(p.radius) || RING_RADIUS, 30, 1000),
      created: p.created || Date.now(),
    };
  }

  function loadSettings() {
    try {
      return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEYS.settings) || "{}") };
    } catch {
      return { ...DEFAULTS };
    }
  }

  function savePoints() {
    try {
      localStorage.setItem(KEYS.points, JSON.stringify(state.points));
    } catch {
      toast("Could not save threats (storage full or blocked).", true);
    }
  }
  function saveSettings() {
    try {
      localStorage.setItem(KEYS.settings, JSON.stringify(state.settings));
    } catch {}
    if (cloud && cloud.signedIn) cloud.saveSettings(state.settings);
  }

  /* ------------------------------------------------------------------ cloud */
  const cloud = window.RoadEyeCloud || null;
  let cloudAppliedFor = null;
  let cloudFirstPull = false;
  let nonAdminWarned = false;

  const cloudConfigured = () => Boolean(cloud && cloud.configured);

  function setAuthMsg(text, bad) {
    const el = $("#authMsg");
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
    el.classList.toggle("bad", Boolean(bad));
  }

  function renderAccountUI() {
    const signedIn = Boolean(cloud && cloud.enabled && cloud.signedIn);
    const configured = cloudConfigured();
    $("#btnAccount").classList.toggle("signed-in", signedIn);
    $("#btnAccount").title = signedIn ? `Signed in as ${cloud.email}` : "Account";
    $("#authForm").hidden = signedIn || !configured;
    $("#authIntro").hidden = signedIn || !configured;
    $("#authSetup").hidden = configured;
    $("#authAccount").hidden = !signedIn;
    if (signedIn) {
      $("#authEmailOut").textContent = cloud.email || "Signed in";
      $("#authRole").textContent = cloud.isAdmin ? "Map owner · can add threats" : "Driver · shared map, read only";
    }
  }

  function redrawThreats() {
    for (const [, layer] of threatLayers) {
      layer.marker.remove();
      layer.circle.remove();
    }
    threatLayers.clear();
    syncThreatLayers();
    renderAdminList();
    renderAdminCount();
    evaluateThreats();
  }

  function applyRemoteThreats(list) {
    const incoming = (list || [])
      .filter((p) => p && TYPES[p.type] && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))
      .map(normalizePoint);
    const first = cloudFirstPull;
    cloudFirstPull = false;

    if (first && cloud && cloud.isAdmin) {
      // Merge what is already on this device so nothing is lost, then share the union.
      const merged = new Map(incoming.map((p) => [p.id, p]));
      let added = false;
      for (const p of state.points) {
        if (!merged.has(p.id)) {
          merged.set(p.id, p);
          added = true;
        }
      }
      state.points = [...merged.values()];
      savePoints();
      redrawThreats();
      if (added) {
        toast("Uploading the threats saved on this device to the shared map.");
        cloud.upsertMany(state.points);
      }
      return;
    }

    // A driver with device-only points keeps them while the shared map is empty.
    if (first && !incoming.length && state.points.length) return;

    state.points = incoming;
    savePoints();
    redrawThreats();
  }

  function applyRemoteSettings(row) {
    if (!row) {
      // First sign-in on this account: keep the settings already on this device.
      if (cloud && cloud.signedIn) cloud.saveSettings(state.settings);
      return;
    }
    state.settings = {
      sound: row.sound !== false,
      vibrate: row.vibrate !== false,
      aheadOnly: row.ahead_only !== false,
      wake: row.wake !== false,
    };
    saveSettings();
    updateAdminUI();
    $("#btnSound").classList.toggle("muted", !state.settings.sound);
  }

  // Only the map owner writes to the shared map; the RLS policies enforce it too.
  function cloudPush() {
    if (!cloud || !cloud.signedIn) return;
    if (!cloud.isAdmin) {
      if (!nonAdminWarned) {
        nonAdminWarned = true;
        toast("Saved on this device only — the shared map can be changed by its owner.", true);
      }
      return;
    }
    cloud.upsertMany(state.points);
  }

  function cloudRemove(id) {
    if (cloud && cloud.signedIn && cloud.isAdmin) cloud.remove(id);
  }

  function cloudClear() {
    if (cloud && cloud.signedIn && cloud.isAdmin) cloud.clearAll();
  }

  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : "p" + Math.random().toString(36).slice(2) + Date.now());
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  /* -------------------------------------------------------------- geo maths */
  const R_EARTH = 6371008.8;
  const rad = (d) => (d * Math.PI) / 180;
  const deg = (r) => (r * 180) / Math.PI;

  function haversine(a, b) {
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const la1 = rad(a.lat);
    const la2 = rad(b.lat);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
    return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function bearing(a, b) {
    const la1 = rad(a.lat);
    const la2 = rad(b.lat);
    const dLng = rad(b.lng - a.lng);
    const y = Math.sin(dLng) * Math.cos(la2);
    const x = Math.cos(la1) * Math.sin(la2) - Math.sin(la1) * Math.cos(la2) * Math.cos(dLng);
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }

  function destination(from, dist, brg) {
    const d = dist / R_EARTH;
    const la1 = rad(from.lat);
    const lo1 = rad(from.lng);
    const b = rad(brg);
    const la2 = Math.asin(Math.sin(la1) * Math.cos(d) + Math.cos(la1) * Math.sin(d) * Math.cos(b));
    const lo2 = lo1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la1), Math.cos(d) - Math.sin(la1) * Math.sin(la2));
    return { lat: deg(la2), lng: ((deg(lo2) + 540) % 360) - 180 };
  }

  const signedDelta = (a, b) => ((b - a + 540) % 360) - 180;
  const smoothAngle = (prev, next, k) => (prev == null ? next : (prev + signedDelta(prev, next) * k + 360) % 360);

  /* --------------------------------------------------------------- audio fx */
  const audio = {
    ctx: null,
    init() {
      try {
        if (!this.ctx) {
          const AC = window.AudioContext || window.webkitAudioContext;
          if (!AC) return;
          this.ctx = new AC();
        }
        if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
      } catch {
        this.ctx = null;
      }
    },
    tone(freq, dur, opts = {}) {
      if (!this.ctx) return;
      const { type = "sine", gain = 0.14, at = 0, slideTo = null } = opts;
      const t0 = this.ctx.currentTime + at;
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(30, freq), t0);
      if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(30, slideTo), t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.001, gain), t0 + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g).connect(this.ctx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    },
    play(type, urgency = 0.5) {
      if (!this.ctx) return;
      try {
        this._play(type, urgency);
      } catch {}
    },
    _play(type, urgency) {
      const g = 0.75 + 0.5 * clamp(urgency, 0, 1);
      switch (type) {
        case "radar":
          this.tone(1500, 0.07, { type: "square", gain: 0.12 * g });
          this.tone(1950, 0.07, { type: "square", gain: 0.11 * g, at: 0.11 });
          break;
        case "laser":
          for (let i = 0; i < 3; i++)
            this.tone(2400, 0.055, { type: "square", gain: 0.1 * g, at: i * 0.085, slideTo: 1700 });
          break;
        case "police":
          this.tone(680, 0.4, { type: "sawtooth", gain: 0.1 * g, slideTo: 1280 });
          this.tone(1280, 0.28, { type: "sawtooth", gain: 0.08 * g, at: 0.42, slideTo: 760 });
          break;
        case "checkpoint":
          for (let i = 0; i < 3; i++) this.tone(430, 0.09, { type: "triangle", gain: 0.17 * g, at: i * 0.14 });
          break;
        case "accident":
          this.tone(780, 0.16, { type: "sawtooth", gain: 0.12 * g, slideTo: 520 });
          this.tone(780, 0.16, { type: "sawtooth", gain: 0.12 * g, at: 0.2, slideTo: 520 });
          break;
        case "hazard":
        default:
          this.tone(900, 0.09, { type: "sine", gain: 0.15 * g });
          this.tone(705, 0.12, { type: "sine", gain: 0.15 * g, at: 0.14 });
          break;
      }
    },
  };

  function vibrationFor(type, urgency) {
    const strong = clamp(urgency, 0, 1) > 0.66;
    switch (type) {
      case "police":
        return strong ? [180, 70, 180] : [120, 80, 120];
      case "checkpoint":
        return [70, 60, 70, 60, 70];
      case "hazard":
        return [90, 70, 90];
      default:
        return strong ? [60, 40, 60] : [45];
    }
  }

  /* -------------------------------------------------------------------- map */
  const map = L.map("map", { zoomControl: false, attributionControl: true, worldCopyJump: true }).setView([30, 10], 3);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
  }).addTo(map);
  L.control.zoom({ position: "bottomright" }).addTo(map);

  const userMarker = L.marker([0, 0], {
    icon: L.divIcon({
      className: "user-wrap",
      html: '<div class="user-dot"><div class="user-arrow"></div></div>',
      iconSize: [26, 26],
      iconAnchor: [13, 13],
    }),
    zIndexOffset: 1000,
    interactive: false,
  });

  const accuracyCircle = L.circle([0, 0], {
    radius: 1,
    color: "#3d8bff",
    weight: 1,
    opacity: 0.4,
    fillColor: "#3d8bff",
    fillOpacity: 0.09,
    interactive: false,
  });

  const headingCone = L.polygon([], {
    color: "#ffb020",
    weight: 1,
    opacity: 0.5,
    fillColor: "#ffb020",
    fillOpacity: 0.07,
    interactive: false,
  });

  const detectRing = L.circle([0, 0], {
    radius: RING_RADIUS,
    color: "#ffb020",
    weight: 1,
    opacity: 0.28,
    dashArray: "4 7",
    fill: false,
    interactive: false,
  });

  const threatLayers = new Map(); // id -> {marker, circle}

  function threatIcon(type, alerting) {
    const t = TYPES[type] || TYPES.hazard;
    return L.divIcon({
      className: "threat-wrap",
      html: `<div class="threat-pin${alerting ? " alert" : ""}" style="--c:${t.color}"><span>${t.glyph}</span></div>`,
      iconSize: [30, 30],
      iconAnchor: [15, 15],
    });
  }

  function syncThreatLayers() {
    const alive = new Set();
    for (const p of state.points) {
      alive.add(p.id);
      let layer = threatLayers.get(p.id);
      if (!layer) {
        const marker = L.marker([p.lat, p.lng], { icon: threatIcon(p.type, false) })
          .addTo(map)
          .on("click", () => onThreatClick(p.id));
        const circle = L.circle([p.lat, p.lng], {
          radius: p.radius,
          color: TYPES[p.type].color,
          weight: 1,
          opacity: 0.28,
          fillColor: TYPES[p.type].color,
          fillOpacity: 0.05,
          interactive: false,
        }).addTo(map);
        layer = { marker, circle, type: p.type, alerting: false, radius: p.radius };
        threatLayers.set(p.id, layer);
      }
      layer.marker.setLatLng([p.lat, p.lng]);
      layer.circle.setLatLng([p.lat, p.lng]).setRadius(p.radius).setStyle({ color: TYPES[p.type].color, fillColor: TYPES[p.type].color });
      if (layer.type !== p.type) {
        layer.type = p.type;
        layer.marker.setIcon(threatIcon(p.type, layer.alerting));
      }
      if (layer.radius !== p.radius) layer.radius = p.radius;
    }
    for (const [id, layer] of threatLayers) {
      if (!alive.has(id)) {
        layer.marker.remove();
        layer.circle.remove();
        threatLayers.delete(id);
      }
    }
    updateMarkersAlertState();
  }

  function updateMarkersAlertState() {
    const alerting = new Set(state.alerting.map((a) => a.point.id));
    for (const [id, layer] of threatLayers) {
      const is = alerting.has(id);
      if (is !== layer.alerting) {
        layer.alerting = is;
        layer.marker.setIcon(threatIcon(layer.type, is));
      }
    }
  }

  function onThreatClick(id) {
    const p = state.points.find((x) => x.id === id);
    if (!p) return;
    const t = TYPES[p.type];
    const rel = state.pos ? relTo(p) : null;
    const distTxt = rel ? `${Math.round(rel.dist)} m${rel.ahead ? " ahead" : " nearby"}` : t.label;
    const html = state.admin
      ? `<div class="popup-title">${esc(p.label)}</div><div class="popup-sub">${t.label} · radius ${p.radius} m</div>
         <div class="popup-actions"><button data-edit="${p.id}">Edit</button><button class="del" data-del="${p.id}">Delete</button></div>`
      : `<div class="popup-title">${esc(p.label)}</div><div class="popup-sub">${t.label} · ${distTxt}</div>`;
    const popup = L.popup({ closeButton: true, offset: [0, -12] }).setLatLng([p.lat, p.lng]).setContent(html).openOn(map);
    if (state.admin) {
      const el = popup.getElement();
      el?.querySelector("[data-edit]")?.addEventListener("click", () => {
        map.closePopup();
        openThreatModal(p);
      });
      el?.querySelector("[data-del]")?.addEventListener("click", () => {
        map.closePopup();
        deletePoint(p.id);
      });
    }
  }

  map.on("click", (e) => {
    if (!state.admin || !state.placing) return;
    openThreatModal(null, e.latlng);
  });

  /* -------------------------------------------------------------- GPS + HUD */
  let lastFix = null;

  function startGeo() {
    if (!("geolocation" in navigator)) {
      setGpsStatus("No GPS support", "bad");
      toast("This browser does not expose a GPS location.", true);
      return;
    }
    if (!window.isSecureContext) {
      setGpsStatus("Needs HTTPS", "bad");
      toast("GPS only works on HTTPS or localhost. Deploy/open this page over HTTPS to use it on your phone.", true);
    }
    navigator.geolocation.watchPosition(onFix, onGeoError, {
      enableHighAccuracy: true,
      maximumAge: 1000,
      timeout: 20000,
    });
  }

  function onGeoError(err) {
    const map_ = {
      1: "Location permission denied. Allow location for this site, then reload.",
      2: "GPS signal unavailable. Move outdoors and check location services.",
      3: "GPS timed out. Still trying…",
    };
    setGpsStatus(err.code === 3 ? "GPS retrying…" : "No GPS", "bad");
    if (err.code !== 3) toast(map_[err.code] || "Could not read your location.", true);
  }

  function onFix(pos) {
    if (!state.mapReady) {
      state.mapReady = true;
      map.flyTo([pos.coords.latitude, pos.coords.longitude], 17, { duration: 0.8 });
    }
    const c = pos.coords;
    const next = { lat: c.latitude, lng: c.longitude };
    const now = Date.now();

    if (lastFix) {
      const moved = haversine(lastFix, next);
      const dt = (now - state.lastFixAt) / 1000;
      if (moved > 2 && dt > 0) {
        const moveBrg = bearing(lastFix, next);
        state.heading = smoothAngle(state.heading, moveBrg, 0.4);
      }
      if (c.speed != null && !isNaN(c.speed)) state.speed = Math.max(0, c.speed);
      else if (dt > 0.5) state.speed = moved / dt;
    } else if (c.speed != null && !isNaN(c.speed)) {
      state.speed = Math.max(0, c.speed);
    }
    if (c.heading != null && !isNaN(c.heading) && (state.speed > 1.2 || state.heading == null)) {
      state.heading = c.heading;
    }
    if (state.heading == null) state.heading = 0;

    state.pos = next;
    state.accuracy = c.accuracy;
    state.lastFixAt = now;
    lastFix = next;

    updateUserLayer();
    evaluateThreats();
    renderHud();
    if (nav.active && nav.fromMap && nav.dest) {
      nav.fromMap = false;
      planRoute(nav.dest);
    } else if (nav.active) {
      updateNavProgress();
    }
    setGpsStatus(`GPS ±${Math.round(c.accuracy || 0)} m`, "ok");
    if (state.admin && now - lastAdminListAt > 3000) {
      lastAdminListAt = now;
      renderAdminList();
    }
  }

  let lastAdminListAt = 0;

  function setGpsStatus(text, cls) {
    const el = $("#gpsStatus");
    el.textContent = text;
    el.className = cls || "";
  }

  function updateUserLayer() {
    if (!state.pos) return;
    const latlng = [state.pos.lat, state.pos.lng];
    if (!map.hasLayer(userMarker)) {
      userMarker.setLatLng(latlng).addTo(map);
      accuracyCircle.addTo(map);
      headingCone.addTo(map);
      detectRing.addTo(map);
    }
    userMarker.setLatLng(latlng);
    accuracyCircle.setLatLng(latlng).setRadius(Math.max(3, state.accuracy || 0));
    detectRing.setLatLng(latlng);

    const h = state.heading || 0;
    const p1 = destination(state.pos, 90, h - 24);
    const p2 = destination(state.pos, 90, h + 24);
    headingCone.setLatLngs([latlng, [p1.lat, p1.lng], [p2.lat, p2.lng]]);

    const arrow = userMarker.getElement()?.querySelector(".user-arrow");
    if (arrow) arrow.style.transform = `rotate(${h}deg)`;

    if (state.following) map.panTo(latlng, { animate: true, duration: 0.4, noMoveStart: true });
  }

  function renderHud() {
    $("#hudSpeed").textContent = Math.round(state.speed * 3.6);
    $("#hudAcc").textContent = state.accuracy ? Math.round(state.accuracy) : "–";
    const n = state.detected.length;
    $("#hudThreats").textContent = n;
    $("#hudThreats").parentElement.classList.toggle("hot", n > 0 && state.alerting.length > 0);
  }

  /* ------------------------------------------------------------ threat calc */
  function relTo(p) {
    const base = state.pos;
    const dist = haversine(base, p);
    const brg = bearing(base, p);
    const rel = signedDelta(state.heading || 0, brg);
    const forward = dist * Math.cos(rad(rel));
    const lateral = dist * Math.sin(rad(rel));
    return { dist, brg, rel, forward, lateral, ahead: Math.abs(rel) <= 65, point: p };
  }

  function evaluateThreats() {
    if (!state.pos) return;
    const all = state.points
      .map(relTo)
      .filter((o) => o.dist <= o.point.radius)
      .sort((a, b) => a.dist - b.dist);

    state.detected = all;
    const moving = state.speed * 3.6 > 8;
    state.alerting = all.filter((o) => {
      if (!state.settings.aheadOnly) return true;
      if (!moving) return true; // standing still: warn about anything close
      if (o.ahead) return true;
      return o.dist < 45; // side/behind but very close
    });
    state.primary = state.alerting[0] || null;
    updateMarkersAlertState();
    renderBanner();
    renderThreatList();
    scheduleAlert();
  }

  let lastSoundAt = 0;
  let lastSoundType = null;

  function scheduleAlert() {
    const p = state.primary;
    if (!p) {
      lastSoundType = null;
      return;
    }
    const ratio = clamp(p.dist / Math.max(1, p.point.radius), 0, 1);
    const interval = 280 + 1250 * Math.pow(ratio, 1.6);
    const now = performance.now();
    if (now - lastSoundAt < interval) return;
    lastSoundAt = now;
    lastSoundType = p.point.type;
    if (state.settings.sound) {
      audio.init();
      audio.play(p.point.type, 1 - ratio);
    }
    if (state.settings.vibrate && navigator.vibrate) {
      try {
        navigator.vibrate(vibrationFor(p.point.type, 1 - ratio));
      } catch {}
    }
  }

  function renderBanner() {
    const banner = $("#banner");
    const p = state.primary;
    if (!p) {
      banner.classList.remove("show", "urgent");
      return;
    }
    const t = TYPES[p.point.type];
    const ratio = clamp(p.dist / Math.max(1, p.point.radius), 0, 1);
    banner.style.setProperty("--bc", t.color);
    $("#bannerType").textContent = t.short;
    $("#bannerDist").textContent = `${Math.round(p.dist)} m`;
    $("#bannerDir").textContent = p.ahead ? "AHEAD" : "BEHIND / SIDE";
    banner.classList.add("show");
    banner.classList.toggle("urgent", ratio < 0.4);
  }

  function renderThreatList() {
    const list = $("#threatList");
    if (!state.detected.length) {
      list.innerHTML = '<li class="threat-empty">Scanning — nothing within 150 m.</li>';
      return;
    }
    list.innerHTML = state.detected
      .slice(0, 8)
      .map((o) => {
        const t = TYPES[o.point.type];
        return `<li class="threat-item${o.ahead ? " ahead" : ""}" style="--c:${t.color}">
          <span class="dot"></span>
          <span class="name">${esc(o.point.label)}</span>
          <span class="arrow" style="transform:rotate(${Math.round(o.rel)}deg)">▲</span>
          <span class="dist">${Math.round(o.dist)} m</span>
        </li>`;
      })
      .join("");
  }

  /* --------------------------------------------------------------- radar UI */
  const canvas = $("#radarCanvas");
  const ctx = canvas.getContext("2d");
  let radarSize = 140;
  let sweep = 0;
  let lastDraw = 0;

  function resizeRadar() {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width) return;
    radarSize = Math.round(rect.width);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(radarSize * dpr);
    canvas.height = Math.round(radarSize * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function drawRadar(ts) {
    requestAnimationFrame(drawRadar);
    if (ts - lastDraw < 30) return;
    lastDraw = ts;
    if (!radarSize) resizeRadar();

    const size = radarSize;
    const cx = size / 2;
    const cy = size / 2;
    const R = size / 2 - 5;
    const scale = R / RING_RADIUS;

    ctx.clearRect(0, 0, size, size);

    const bg = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
    bg.addColorStop(0, "rgba(16, 33, 28, 0.96)");
    bg.addColorStop(1, "rgba(6, 13, 12, 0.98)");
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = "rgba(56, 211, 159, 0.16)";
    ctx.lineWidth = 1;
    for (let m = 50; m <= RING_RADIUS; m += 50) {
      const r = m * scale;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(cx - R, cy);
    ctx.lineTo(cx + R, cy);
    ctx.moveTo(cx, cy - R);
    ctx.lineTo(cx, cy + R);
    ctx.stroke();

    // 60° forward cone
    ctx.fillStyle = "rgba(255, 176, 32, 0.06)";
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, R, -Math.PI / 2 - Math.PI / 3, -Math.PI / 2 + Math.PI / 3);
    ctx.closePath();
    ctx.fill();

    // sweep
    sweep = (sweep + 0.055) % (Math.PI * 2);
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.clip();
    ctx.translate(cx, cy);
    ctx.rotate(sweep);
    const wedge = ctx.createLinearGradient(0, 0, R, 0);
    wedge.addColorStop(0, "rgba(56, 211, 159, 0.24)");
    wedge.addColorStop(1, "rgba(56, 211, 159, 0)");
    ctx.fillStyle = wedge;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, R, -0.55, 0);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(56, 211, 159, 0.55)";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(R, 0);
    ctx.stroke();
    ctx.restore();

    // blips
    const alert = new Set(state.alerting.map((a) => a.point.id));
    for (const o of state.detected) {
      const t = TYPES[o.point.type];
      const x = cx + o.lateral * scale;
      const y = cy - o.forward * scale;
      const d = Math.hypot(x - cx, y - cy);
      if (d > R) continue;
      const isAlert = alert.has(o.point.id);
      ctx.beginPath();
      ctx.arc(x, y, isAlert ? 4.6 : 3.4, 0, Math.PI * 2);
      ctx.fillStyle = t.color;
      ctx.shadowColor = t.color;
      ctx.shadowBlur = isAlert ? 11 : 6;
      ctx.fill();
      ctx.shadowBlur = 0;
    }

    // self marker
    ctx.fillStyle = "#eaf4ff";
    ctx.beginPath();
    ctx.moveTo(cx, cy - 6);
    ctx.lineTo(cx - 4.5, cy + 4.5);
    ctx.lineTo(cx + 4.5, cy + 4.5);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = "rgba(255,255,255,0.12)";
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.stroke();
  }
  requestAnimationFrame(drawRadar);

  /* ------------------------------------------------------------- admin: UI */
  function pinOk() {
    return state.admin;
  }

  function askPin() {
    $("#pinModal").hidden = false;
    $("#pinError").textContent = "";
    $("#pinInput").value = "";
    setTimeout(() => $("#pinInput").focus(), 40);
  }

  $("#pinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const val = $("#pinInput").value.trim();
    if (val === state.pin) {
      state.admin = true;
      $("#pinModal").hidden = true;
      updateAdminUI();
      toast("Admin mode unlocked. Tap the map to add threats.");
    } else {
      $("#pinError").textContent = "Wrong PIN.";
      $("#pinInput").select();
    }
  });
  $("#pinCancel").addEventListener("click", () => ($("#pinModal").hidden = true));

  $("#btnAdmin").addEventListener("click", () => {
    audio.init();
    if (state.admin) {
      closeAdmin();
      return;
    }
    askPin();
  });
  $("#adminClose").addEventListener("click", closeAdmin);

  function closeAdmin() {
    state.admin = false;
    state.placing = false;
    $("#adminPanel").classList.remove("open");
    $("#adminPanel").setAttribute("aria-hidden", "true");
    $("#btnAdmin").classList.remove("active");
    map.getContainer().style.cursor = "";
    updateAdminUI();
  }

  function updateAdminUI() {
    $("#btnAdmin").classList.toggle("active", state.admin);
    $("#adminPanel").classList.toggle("open", state.admin);
    $("#adminPanel").setAttribute("aria-hidden", String(!state.admin));
    $("#btnPlace").classList.toggle("active", state.placing);
    $("#btnPlace").textContent = state.placing ? "Tap map to place… (on)" : "📍 Tap map to place";
    map.getContainer().style.cursor = state.placing ? "crosshair" : "";
    $("#setSound").checked = state.settings.sound;
    $("#setVibrate").checked = state.settings.vibrate;
    $("#setAhead").checked = state.settings.aheadOnly;
    $("#setWake").checked = state.settings.wake;
    $("#btnSound").classList.toggle("muted", !state.settings.sound);
    $("#btnFollow").classList.toggle("active", state.following);
    renderAdminList();
    renderAdminCount();
  }

  function renderTypeChips(container, selected, onPick) {
    container.innerHTML = Object.entries(TYPES)
      .map(
        ([key, t]) =>
          `<button type="button" class="chip${key === selected ? " active" : ""}" style="--c:${t.color}" data-type="${key}"><span class="glyph">${t.glyph}</span>${t.label}</button>`
      )
      .join("");
    container.querySelectorAll("[data-type]").forEach((btn) => {
      btn.addEventListener("click", () => {
        onPick(btn.dataset.type);
        container.querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c === btn));
      });
    });
  }

  function renderAdminList() {
    const list = $("#adminList");
    if (!list) return;
    if (!state.points.length) {
      list.innerHTML = '<li class="admin-empty">No threats yet. Pick a type above and tap the map.</li>';
      return;
    }
    const sorted = [...state.points].sort((a, b) => {
      if (!state.pos) return a.label.localeCompare(b.label);
      return haversine(state.pos, a) - haversine(state.pos, b);
    });
    list.innerHTML = sorted
      .map((p) => {
        const t = TYPES[p.type];
        const d = state.pos ? `${Math.round(haversine(state.pos, p))} m away` : `${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}`;
        return `<li class="admin-item" style="--c:${t.color}">
          <span class="glyph">${t.glyph}</span>
          <span class="info"><b>${esc(p.label)}</b><span>${t.label} · ${p.radius} m · ${d}</span></span>
          <button class="mini" data-locate="${p.id}" title="Show on map">🎯</button>
          <button class="mini" data-edit="${p.id}" title="Edit">✎</button>
          <button class="mini del" data-del="${p.id}" title="Delete">🗑</button>
        </li>`;
      })
      .join("");
    list.querySelectorAll("[data-locate]").forEach((b) =>
      b.addEventListener("click", () => {
        const p = state.points.find((x) => x.id === b.dataset.locate);
        if (!p) return;
        state.following = false;
        map.flyTo([p.lat, p.lng], 17, { duration: 0.7 });
      })
    );
    list.querySelectorAll("[data-edit]").forEach((b) =>
      b.addEventListener("click", () => {
        const p = state.points.find((x) => x.id === b.dataset.edit);
        if (p) openThreatModal(p);
      })
    );
    list.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", () => deletePoint(b.dataset.del)));
  }

  function renderAdminCount() {
    $("#adminCount").textContent = String(state.points.length);
  }

  $("#btnPlace").addEventListener("click", () => {
    state.placing = !state.placing;
    updateAdminUI();
    if (state.placing) toast("Tap anywhere on the map to drop the selected threat type.");
  });

  $("#btnHere").addEventListener("click", () => {
    if (!state.pos) {
      toast("No GPS fix yet — wait for the location dot.", true);
      return;
    }
    openThreatModal(null, L.latLng(state.pos.lat, state.pos.lng));
  });

  /* -------------------------------------------------------- admin: CRUD flow */
  function openThreatModal(point, latlng) {
    state.editingId = point ? point.id : null;
    state.pendingLatLng = latlng || (point ? L.latLng(point.lat, point.lng) : null);
    state.modalType = point ? point.type : state.placeType;

    $("#threatModalTitle").textContent = point ? "Edit threat" : "New threat";
    const ll = state.pendingLatLng;
    $("#threatCoords").textContent = ll ? `${ll.lat.toFixed(5)}, ${ll.lng.toFixed(5)}` : "";
    $("#threatName").value = point ? point.label : "";
    $("#threatRadius").value = point ? point.radius : TYPES[state.modalType].radius || RING_RADIUS;
    $("#radiusValue").textContent = `${$("#threatRadius").value} m`;
    renderTypeChips($("#modalTypeChips"), state.modalType, (t) => (state.modalType = t));
    $("#threatModal").hidden = false;
    setTimeout(() => $("#threatName").focus(), 60);
  }

  function closeThreatModal() {
    $("#threatModal").hidden = true;
    state.editingId = null;
    state.pendingLatLng = null;
  }

  $("#threatCancel").addEventListener("click", closeThreatModal);
  $("#threatRadius").addEventListener("input", (e) => ($("#radiusValue").textContent = `${e.target.value} m`));
  $("#threatModal").addEventListener("click", (e) => {
    if (e.target.id === "threatModal") closeThreatModal();
  });

  $("#threatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const ll = state.pendingLatLng;
    if (!ll) return;
    const radius = clamp(Number($("#threatRadius").value) || RING_RADIUS, 30, 1000);
    const label = $("#threatName").value.trim() || TYPES[state.modalType].label;
    if (state.editingId) {
      const p = state.points.find((x) => x.id === state.editingId);
      if (p) Object.assign(p, { type: state.modalType, label, radius });
      toast("Threat updated.");
    } else {
      state.points.push({
        id: uid(),
        type: state.modalType,
        label,
        lat: ll.lat,
        lng: ll.lng,
        radius,
        created: Date.now(),
      });
      toast(`${label} added.`);
    }
    savePoints();
    cloudPush();
    syncThreatLayers();
    renderAdminList();
    renderAdminCount();
    evaluateThreats();
    closeThreatModal();
  });

  function deletePoint(id) {
    const p = state.points.find((x) => x.id === id);
    if (!p) return;
    if (!confirm(`Delete "${p.label}"?`)) return;
    state.points = state.points.filter((x) => x.id !== id);
    savePoints();
    cloudRemove(id);
    const layer = threatLayers.get(id);
    if (layer) {
      layer.marker.remove();
      layer.circle.remove();
      threatLayers.delete(id);
    }
    renderAdminList();
    renderAdminCount();
    evaluateThreats();
    toast("Threat deleted.");
  }

  $("#btnClear").addEventListener("click", () => {
    if (!state.points.length) return;
    if (!confirm(`Delete all ${state.points.length} threats from this device?`)) return;
    state.points = [];
    savePoints();
    cloudClear();
    for (const [, layer] of threatLayers) {
      layer.marker.remove();
      layer.circle.remove();
    }
    threatLayers.clear();
    renderAdminList();
    renderAdminCount();
    evaluateThreats();
    toast("All threats removed.");
  });

  $("#btnExport").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify({ app: "roadeye", version: 1, points: state.points }, null, 2)], {
      type: "application/json",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `roadeye-threats-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    toast(`Exported ${state.points.length} threats.`);
  });

  $("#btnImport").addEventListener("click", () => $("#importFile").click());
  $("#importFile").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const arr = Array.isArray(data) ? data : data.points;
      if (!Array.isArray(arr)) throw new Error("no points");
      const incoming = arr
        .filter((p) => p && TYPES[p.type] && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))
        .map((p) => normalizePoint({ ...p, id: p.id || uid() }));
      if (!incoming.length) throw new Error("empty");
      const existing = new Set(state.points.map((p) => p.id));
      for (const p of incoming) if (!existing.has(p.id)) state.points.push(p);
      savePoints();
      cloudPush();
      syncThreatLayers();
      renderAdminList();
      renderAdminCount();
      evaluateThreats();
      toast(`Imported ${incoming.length} threats.`);
    } catch {
      toast("That file is not a valid RoadEye export.", true);
    } finally {
      e.target.value = "";
    }
  });

  $("#btnDemo").addEventListener("click", () => {
    const base = state.pos || (() => {
      const c = map.getCenter();
      return { lat: c.lat, lng: c.lng };
    })();
    const h = state.heading || 0;
    const mk = (type, dist, off, name) => {
      const at = destination(base, dist, (h + off + 360) % 360);
      return { id: uid(), type, label: name, lat: at.lat, lng: at.lng, radius: 150, created: Date.now() };
    };
    state.points.push(
      mk("radar", 135, 0, "Test speed radar"),
      mk("police", 95, 12, "Test police patrol"),
      mk("hazard", 45, -10, "Test hazard")
    );
    savePoints();
    cloudPush();
    syncThreatLayers();
    renderAdminList();
    renderAdminCount();
    evaluateThreats();
    state.following = true;
    toast("Added 3 test threats ahead of you.");
  });

  /* ---------------------------------------------------------- settings / UI */
  $("#btnSound").addEventListener("click", () => {
    state.settings.sound = !state.settings.sound;
    saveSettings();
    updateAdminUI();
    if (state.settings.sound) {
      audio.init();
      audio.play("radar", 0.8);
      toast("Alert sounds on.");
    } else toast("Alert sounds off.");
  });

  $("#btnFollow").addEventListener("click", () => {
    state.following = !state.following;
    $("#btnFollow").classList.toggle("active", state.following);
    if (state.following && state.pos) map.flyTo([state.pos.lat, state.pos.lng], Math.max(map.getZoom(), 16), { duration: 0.6 });
    else if (state.following) toast("Waiting for GPS…");
    else toast("Map unlocked — drag freely. Tap 🎯 to follow again.");
  });

  $("#setSound").addEventListener("change", (e) => {
    state.settings.sound = e.target.checked;
    saveSettings();
    $("#btnSound").classList.toggle("muted", !state.settings.sound);
    if (state.settings.sound) {
      audio.init();
      audio.play("radar", 0.8);
    }
  });
  $("#setVibrate").addEventListener("change", (e) => {
    state.settings.vibrate = e.target.checked;
    saveSettings();
  });
  $("#setAhead").addEventListener("change", (e) => {
    state.settings.aheadOnly = e.target.checked;
    saveSettings();
    evaluateThreats();
  });
  $("#setWake").addEventListener("change", (e) => {
    state.settings.wake = e.target.checked;
    saveSettings();
    if (e.target.checked) requestWake();
    else releaseWake();
  });

  $("#btnTestSound").addEventListener("click", () => {
    audio.init();
    const t = state.primary?.point.type || state.placeType;
    audio.play(t, 1);
    toast(`Test sound: ${TYPES[t].label}`);
  });

  $("#btnChangePin").addEventListener("click", () => {
    const next = prompt("New admin PIN (3–12 characters):", "");
    if (next == null) return;
    const v = next.trim();
    if (v.length < 3 || v.length > 12) {
      toast("PIN must be 3–12 characters.", true);
      return;
    }
    state.pin = v;
    localStorage.setItem(KEYS.pin, v);
    $("#pinHint").textContent = v;
    toast("Admin PIN changed.");
  });

  $("#radarCollapse").addEventListener("click", () => {
    const card = $("#radarCard");
    card.classList.toggle("collapsed");
    $("#radarCollapse").textContent = card.classList.contains("collapsed") ? "▴" : "▾";
    setTimeout(resizeRadar, 220);
  });

  $("#adminPanel").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      $("#pinModal").hidden = true;
      $("#threatModal").hidden = true;
      if (!introEl.hidden) dismissIntro();
    }
  });

  /* ------------------------------------------------------------- wake lock */
  async function requestWake() {
    if (!state.settings.wake || !("wakeLock" in navigator) || document.visibilityState !== "visible") return;
    try {
      state.wakeLock = await navigator.wakeLock.request("screen");
    } catch {}
  }
  function releaseWake() {
    try {
      state.wakeLock?.release?.();
    } catch {}
    state.wakeLock = null;
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") requestWake();
  });

  /* ---------------------------------------------------------------- toasts */
  function toast(msg, bad = false) {
    const el = document.createElement("div");
    el.className = "toast" + (bad ? " bad" : "");
    el.textContent = msg;
    $("#toasts").appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity .3s";
      setTimeout(() => el.remove(), 320);
    }, 3600);
  }

  /* ---------------------------------------------------- search + directions */
  const NOMINATIM = "https://nominatim.openstreetmap.org/search";
  const PHOTON = "https://photon.komoot.io/api/";
  const OSRM = "https://router.project-osrm.org/route/v1/driving";

  const nav = {
    active: false,
    dest: null,
    route: null,
    marker: null,
    results: [],
    searchAbort: null,
    routeAbort: null,
    stepsOpen: false,
  };

  const routeCasing = L.polyline([], {
    color: "#050a12",
    weight: 12,
    opacity: 0.9,
    lineJoin: "round",
    lineCap: "round",
    interactive: false,
  });
  const routeLine = L.polyline([], {
    color: "#3fb0ff",
    weight: 6,
    opacity: 0.95,
    lineJoin: "round",
    lineCap: "round",
    interactive: false,
  });

  const destIcon = L.divIcon({
    className: "dest-wrap",
    html: '<div class="dest-pin"><span>⚑</span></div>',
    iconSize: [32, 32],
    iconAnchor: [16, 16],
  });

  const fmtDist = (m) => (m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} km` : `${Math.round(m)} m`);
  const fmtDur = (s) => {
    const min = Math.round(s / 60);
    if (min < 1) return "< 1 min";
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    const rest = min % 60;
    return rest ? `${h} h ${rest} min` : `${h} h`;
  };

  function syncPanelMetrics() {
    const panel = $("#searchPanel");
    if (!panel) return;
    const extra = panel.getBoundingClientRect().height + 8;
    document.documentElement.style.setProperty("--banner-extra", `${Math.round(extra)}px`);
  }
  if ("ResizeObserver" in window) new ResizeObserver(syncPanelMetrics).observe($("#searchPanel"));
  window.addEventListener("resize", syncPanelMetrics);

  function setSearchMsg(text, bad) {
    const el = $("#searchMsg");
    el.textContent = text || "";
    el.hidden = !text;
    el.classList.toggle("bad", !!bad);
  }

  function refreshPanels() {
    const searching = !$("#searchResults").hidden || !$("#searchMsg").hidden;
    $("#navSummary").hidden = !(nav.active && !searching);
    syncPanelMetrics();
  }

  function formatNominatim(r) {
    const parts = String(r.display_name || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const label = r.name || parts[0] || "Place";
    const sub = parts.slice(1, 4).join(", ") || r.type || "Place";
    return { label, sub, lat: Number(r.lat), lng: Number(r.lon) };
  }

  function formatPhoton(f) {
    const p = f.properties || {};
    const c = f.geometry?.coordinates || [];
    const label = p.name || p.street || p.city || p.town || "Place";
    const sub =
      [p.street && p.street !== label ? p.street : "", p.housenumber, p.city || p.town || p.village, p.state, p.country]
        .filter(Boolean)
        .join(", ") || "Place";
    return { label, sub, lat: Number(c[1]), lng: Number(c[0]) };
  }

  async function geocode(q, signal) {
    try {
      const url = `${NOMINATIM}?format=jsonv2&addressdetails=1&limit=6&q=${encodeURIComponent(q)}`;
      const res = await fetch(url, { signal, headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error("nominatim");
      const data = await res.json();
      const list = (Array.isArray(data) ? data : [])
        .map(formatNominatim)
        .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
      if (list.length) return list;
    } catch (err) {
      if (err?.name === "AbortError") throw err;
    }
    const res = await fetch(`${PHOTON}?limit=6&q=${encodeURIComponent(q)}`, {
      signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error("photon");
    const data = await res.json();
    return (data.features || [])
      .map(formatPhoton)
      .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
  }

  async function runSearch(q) {
    nav.searchAbort?.abort();
    const ac = new AbortController();
    nav.searchAbort = ac;
    $("#searchResults").hidden = true;
    setSearchMsg("Searching…");
    refreshPanels();
    try {
      const list = await geocode(q, ac.signal);
      renderResults(list);
      if (!list.length) {
        setSearchMsg("No places found. Try a more specific name.");
        refreshPanels();
      }
    } catch (err) {
      if (err?.name === "AbortError") return;
      renderResults([]);
      setSearchMsg("Couldn't reach the map search. Check your connection and try again.", true);
    }
  }

  function renderResults(list) {
    const ul = $("#searchResults");
    nav.results = list;
    if (!list.length) {
      ul.hidden = true;
      ul.innerHTML = "";
      refreshPanels();
      return;
    }
    setSearchMsg("");
    ul.innerHTML = list
      .map(
        (r, i) => `<li><button type="button" class="search-result" data-i="${i}">
          <span class="sr-pin" aria-hidden="true">📍</span>
          <span class="sr-text"><b>${esc(r.label)}</b><span>${esc(r.sub || "")}</span></span>
        </button></li>`
      )
      .join("");
    ul.hidden = false;
    ul.querySelectorAll("[data-i]").forEach((btn) =>
      btn.addEventListener("click", () => pickPlace(nav.results[Number(btn.dataset.i)]))
    );
    refreshPanels();
  }

  let searchTimer = 0;
  $("#searchInput").addEventListener("input", (e) => {
    const q = e.target.value.trim();
    clearTimeout(searchTimer);
    if (q.length < 3) {
      nav.searchAbort?.abort();
      renderResults([]);
      setSearchMsg("");
      refreshPanels();
      return;
    }
    setSearchMsg("Searching…");
    searchTimer = setTimeout(() => runSearch(q), 450);
  });
  $("#searchInput").addEventListener("focus", () => {
    if (nav.results.length) {
      $("#searchResults").hidden = false;
      refreshPanels();
    }
  });
  $("#searchForm").addEventListener("submit", (e) => {
    e.preventDefault();
    clearTimeout(searchTimer);
    const q = $("#searchInput").value.trim();
    if (q.length >= 3) runSearch(q);
  });
  $("#searchClose").addEventListener("click", () => {
    clearTimeout(searchTimer);
    nav.searchAbort?.abort();
    $("#searchInput").value = "";
    renderResults([]);
    setSearchMsg("");
    refreshPanels();
  });

  function showDestMarker(place) {
    if (!nav.marker) {
      nav.marker = L.marker([place.lat, place.lng], {
        icon: destIcon,
        zIndexOffset: 800,
        title: place.label,
      }).addTo(map);
    } else {
      nav.marker.setLatLng([place.lat, place.lng]).addTo(map);
    }
  }

  async function pickPlace(place) {
    if (!place) return;
    setSearchMsg("");
    $("#searchResults").hidden = true;
    $("#searchInput").value = place.label;
    $("#searchInput").blur();
    nav.dest = place;
    showDestMarker(place);
    refreshPanels();
    await planRoute(place);
  }

  async function planRoute(place) {
    const from = state.pos || (() => {
      const c = map.getCenter();
      return { lat: c.lat, lng: c.lng };
    })();
    if (!state.pos) toast("No GPS fix yet — using the map view as your start point.");

    nav.routeAbort?.abort();
    const ac = new AbortController();
    nav.routeAbort = ac;
    nav.active = true;
    nav.fromMap = !state.pos; // replan from the real position once GPS arrives

    $("#navDestName").textContent = place.label;
    $("#navTime").textContent = "…";
    $("#navDist").textContent = "calculating";
    $("#navGlyph").textContent = "↑";
    $("#navInstr").textContent = "Finding the best route…";
    $("#navInstrDist").textContent = "";
    $("#navSteps").hidden = true;
    $("#navSteps").innerHTML = "";
    nav.stepsOpen = false;
    $("#navStepsToggle").setAttribute("aria-expanded", "false");
    $("#navStepsToggle").innerHTML = "Steps <span>▾</span>";
    refreshPanels();

    try {
      const url = `${OSRM}/${from.lng.toFixed(6)},${from.lat.toFixed(6)};${place.lng.toFixed(6)},${place.lat.toFixed(6)}?overview=full&geometries=geojson&steps=true`;
      const res = await fetch(url, { signal: ac.signal });
      if (!res.ok) throw new Error("route request failed");
      const data = await res.json();
      if (data.code !== "Ok" || !data.routes?.length) throw new Error(data.message || "no route");
      applyRoute(data.routes[0], place);
    } catch (err) {
      if (err?.name === "AbortError") return;
      $("#navTime").textContent = "—";
      $("#navDist").textContent = "";
      $("#navInstr").textContent = "No route found";
      $("#navInstrDist").textContent = "Try a place that is reachable by road.";
      toast("Could not get directions to that place.", true);
    }
  }

  function applyRoute(r, place) {
    const coords = (r.geometry?.coordinates || []).map(([lng, lat]) => [lat, lng]);
    if (coords.length < 2) throw new Error("bad geometry");

    const cum = [0];
    for (let i = 1; i < coords.length; i++) {
      cum[i] = cum[i - 1] + haversine(
        { lat: coords[i - 1][0], lng: coords[i - 1][1] },
        { lat: coords[i][0], lng: coords[i][1] }
      );
    }

    const steps = (r.legs?.[0]?.steps || []).map((s) => {
      const loc = s.maneuver?.location;
      let idx = 0;
      if (loc) {
        let best = Infinity;
        for (let i = 0; i < coords.length; i++) {
          const d = (coords[i][0] - loc[1]) ** 2 + (coords[i][1] - loc[0]) ** 2;
          if (d < best) {
            best = d;
            idx = i;
          }
        }
      }
      const name = String(s.name || "").trim();
      return {
        cum: cum[idx],
        dist: Number(s.distance) || 0,
        name,
        glyph: stepGlyph(s.maneuver || {}),
        text: stepText(s.maneuver || {}),
      };
    });

    nav.route = {
      coords,
      cum,
      steps,
      distance: Number(r.distance) || cum[cum.length - 1],
      duration: Number(r.duration) || 0,
    };
    nav.active = true;
    nav.dest = place;

    routeCasing.setLatLngs(coords).addTo(map);
    routeLine.setLatLngs(coords).addTo(map);

    renderSteps();
    updateNavProgress();

    const panelH = $("#searchPanel").getBoundingClientRect().height || 140;
    const maxTop = Math.round(map.getSize().y * 0.45);
    map.fitBounds(L.latLngBounds(coords), {
      paddingTopLeft: [26, Math.min(panelH + 96, maxTop)],
      paddingBottomRight: [26, 150],
    });
  }

  function stepGlyph(m) {
    const mod = m.modifier || "";
    if (m.type === "arrive") return "⚑";
    if (m.type === "depart") return "↑";
    if (m.type === "roundabout" || m.type === "rotary" || m.type === "roundabout turn") return "↻";
    if (m.type === "uturn") return "⤸";
    if (mod.includes("sharp left")) return "↰";
    if (mod.includes("sharp right")) return "↱";
    if (mod.includes("slight left")) return "↖";
    if (mod.includes("slight right")) return "↗";
    if (mod.includes("left")) return "⬅";
    if (mod.includes("right")) return "➡";
    return "↑";
  }

  // Road names are shown separately in the UI, so the instruction stays name-free.
  function stepText(m) {
    const mod = m.modifier || "";
    switch (m.type) {
      case "depart":
        return "Start driving";
      case "arrive":
        return "Arrive at destination";
      case "roundabout":
      case "rotary":
      case "roundabout turn":
        return `Enter the roundabout${m.exit ? ` and take exit ${m.exit}` : ""}`;
      case "merge":
        return `Merge ${mod || "ahead"}`;
      case "fork":
        return `Keep ${mod || "straight"}`;
      case "on ramp":
        return `Take the ramp${mod ? ` ${mod}` : ""}`;
      case "off ramp":
        return `Take the exit${mod ? ` ${mod}` : ""}`;
      case "end of road":
        return `Turn ${mod || "ahead"}`;
      case "new name":
        return "Continue";
      case "continue":
        if (mod.includes("left") || mod.includes("right")) return `Keep ${mod}`;
        return "Continue";
      case "notification":
        return "Continue";
      default:
        return mod ? `Turn ${mod}` : "Continue straight";
    }
  }

  function renderSteps() {
    const ol = $("#navSteps");
    if (!nav.route) {
      ol.innerHTML = "";
      return;
    }
    ol.innerHTML = nav.route.steps
      .filter((s) => s.dist > 0 || s.glyph === "⚑")
      .map(
        (s) => `<li class="nav-step${s.glyph === "⚑" ? " arrive" : ""}">
          <span class="ns-glyph" aria-hidden="true">${s.glyph}</span>
          <span class="ns-text"><b>${esc(s.text)}</b>${s.name ? `<span>${esc(s.name)}</span>` : ""}</span>
          <span class="ns-dist">${s.dist > 0 ? fmtDist(s.dist) : ""}</span>
        </li>`
      )
      .join("");
    refreshPanels();
  }

  function nearestRouteIndex() {
    if (!nav.route || !state.pos) return -1;
    const { coords } = nav.route;
    let best = Infinity;
    let bestI = -1;
    for (let i = 0; i < coords.length; i++) {
      const d = (coords[i][0] - state.pos.lat) ** 2 + (coords[i][1] - state.pos.lng) ** 2;
      if (d < best) {
        best = d;
        bestI = i;
      }
    }
    return Math.sqrt(best) * 111320 > 5000 ? -1 : bestI;
  }

  function updateNavProgress() {
    if (!nav.active || !nav.route) return;
    const { cum, steps, distance, duration } = nav.route;
    const idx = nearestRouteIndex();
    const done = idx >= 0 ? cum[idx] : 0;
    const remaining = Math.max(0, distance - done);
    const timeLeft = duration * (distance > 0 ? remaining / distance : 0);

    $("#navTime").textContent = fmtDur(timeLeft);
    $("#navDist").textContent = `${fmtDist(remaining)} left`;

    if (remaining < 25 && nav.dest && state.pos && haversine(state.pos, nav.dest) < 40) {
      $("#navTime").textContent = "Arrived";
      $("#navDist").textContent = nav.dest.label;
      $("#navGlyph").textContent = "⚑";
      $("#navInstr").textContent = "You have arrived";
      $("#navInstrDist").textContent = "";
      return;
    }

    // The current step stays active for a few metres after its maneuver, so the
    // instruction updates only when the next one is really coming up.
    let next = null;
    for (const s of steps) {
      if (s.cum > done - 8) {
        next = s;
        break;
      }
    }
    if (!next) next = steps[steps.length - 1] || null;
    if (!next) return;

    const to = Math.max(0, next.cum - done);
    const bits = [];
    if (to > 10) bits.push(`in ${fmtDist(to)}`);
    if (next.name) bits.push(next.name);
    $("#navGlyph").textContent = next.glyph;
    $("#navInstr").textContent = next.text;
    $("#navInstrDist").textContent = bits.join(" · ");
  }

  $("#navStepsToggle").addEventListener("click", () => {
    nav.stepsOpen = !nav.stepsOpen;
    $("#navSteps").hidden = !nav.stepsOpen;
    $("#navStepsToggle").setAttribute("aria-expanded", String(nav.stepsOpen));
    $("#navStepsToggle").innerHTML = nav.stepsOpen ? "Hide steps <span>▴</span>" : "Steps <span>▾</span>";
    syncPanelMetrics();
  });

  function endRoute(silent) {
    nav.routeAbort?.abort();
    nav.active = false;
    nav.fromMap = false;
    nav.route = null;
    nav.dest = null;
    routeCasing.remove();
    routeLine.remove();
    if (nav.marker) {
      nav.marker.remove();
      nav.marker = null;
    }
    nav.stepsOpen = false;
    $("#navSteps").hidden = true;
    $("#navSteps").innerHTML = "";
    $("#navStepsToggle").setAttribute("aria-expanded", "false");
    $("#navStepsToggle").innerHTML = "Steps <span>▾</span>";
    $("#searchInput").value = "";
    setSearchMsg("");
    $("#searchResults").hidden = true;
    refreshPanels();
    if (!silent) toast("Route ended.");
  }

  $("#navEnd").addEventListener("click", () => endRoute());
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!$("#searchResults").hidden) {
      $("#searchResults").hidden = true;
      refreshPanels();
    }
    if (document.activeElement === $("#searchInput")) $("#searchInput").blur();
  });

  syncPanelMetrics();

  /* -------------------------------------------------------------- accounts */
  const authButtons = ["authSignIn", "authSignUp", "authMagic", "authReset"].map((id) => $("#" + id));

  function authBusy(busy) {
    for (const b of authButtons) b.disabled = busy;
  }

  function authFailed(err) {
    setAuthMsg(err?.message || "Something went wrong. Try again.", true);
  }

  function authReady() {
    if (!cloud) {
      setAuthMsg("Cloud sync is not available right now.", true);
      return false;
    }
    if (!cloud.enabled) cloud.init();
    if (!cloud.enabled) {
      setAuthMsg("Cloud sync needs config.js keys and a network connection.", true);
      return false;
    }
    return true;
  }

  function authCredentials() {
    const email = $("#authEmail").value.trim();
    if (!email) {
      setAuthMsg("Enter your email address first.", true);
      $("#authEmail").focus();
      return null;
    }
    return { email, password: $("#authPassword").value };
  }

  $("#btnAccount").addEventListener("click", () => {
    $("#authModal").hidden = false;
    setAuthMsg("");
    renderAccountUI();
    if (cloud && cloud.configured && !cloud.enabled) cloud.init();
    setTimeout(() => {
      if (!cloud || !cloud.signedIn) $("#authEmail").focus();
    }, 80);
  });

  $("#authClose").addEventListener("click", () => ($("#authModal").hidden = true));
  $("#authModal").addEventListener("click", (e) => {
    if (e.target.id === "authModal") $("#authModal").hidden = true;
  });

  $("#authForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!authReady()) return;
    const f = authCredentials();
    if (!f) return;
    if (f.password.length < 6) return setAuthMsg("Password must be at least 6 characters.", true);
    authBusy(true);
    setAuthMsg("");
    try {
      await cloud.signIn(f.email, f.password);
      $("#authPassword").value = "";
      toast("Signed in — loading the shared map.");
    } catch (err) {
      authFailed(err);
    } finally {
      authBusy(false);
    }
  });

  $("#authSignUp").addEventListener("click", async () => {
    if (!authReady()) return;
    const f = authCredentials();
    if (!f) return;
    if (f.password.length < 6) return setAuthMsg("Password must be at least 6 characters.", true);
    authBusy(true);
    setAuthMsg("");
    try {
      const pending = await cloud.signUp(f.email, f.password);
      if (pending) setAuthMsg("Account created — tap the confirmation link in your inbox, then sign in.");
      else toast("Account created. You are signed in.");
    } catch (err) {
      authFailed(err);
    } finally {
      authBusy(false);
    }
  });

  $("#authMagic").addEventListener("click", async () => {
    if (!authReady()) return;
    const email = $("#authEmail").value.trim();
    if (!email) return setAuthMsg("Type your email first, then tap again.", true);
    authBusy(true);
    setAuthMsg("");
    try {
      await cloud.sendMagicLink(email);
      setAuthMsg("Sign-in link sent. Open it on this device to finish.");
    } catch (err) {
      authFailed(err);
    } finally {
      authBusy(false);
    }
  });

  $("#authReset").addEventListener("click", async () => {
    if (!authReady()) return;
    const email = $("#authEmail").value.trim();
    if (!email) return setAuthMsg("Type your email first, then tap again.", true);
    authBusy(true);
    setAuthMsg("");
    try {
      await cloud.sendPasswordReset(email);
      setAuthMsg("Password reset link sent — check your inbox.");
    } catch (err) {
      authFailed(err);
    } finally {
      authBusy(false);
    }
  });

  $("#authRefresh").addEventListener("click", async () => {
    if (!cloud || !cloud.signedIn) return;
    setAuthMsg("Reloading the shared map…");
    cloudFirstPull = false;
    await cloud.pull();
    setAuthMsg("");
    toast("Shared map reloaded.");
  });

  $("#authOut").addEventListener("click", async () => {
    if (!cloud) return;
    await cloud.signOut();
    cloudAppliedFor = null;
    $("#authPassword").value = "";
    renderAccountUI();
    toast("Signed out. The threats on this device are kept.");
  });

  /* ----------------------------------------------------------------- intro */
  const introEl = $("#intro");
  let geoStarted = false;

  function startGeoOnce() {
    if (geoStarted) return;
    geoStarted = true;
    startGeo();
    requestWake();
  }

  function onboardingToasts() {
    setTimeout(() => toast("Tap the screen once to enable alert sounds."), 900);
    if (state.points.length === 0) {
      setTimeout(() => toast("Open ⚙ → PIN 1234 to add radars, police and hazards to the map."), 3200);
    }
  }

  function hideIntro(markSeen) {
    introEl.classList.add("hide");
    document.body.classList.remove("intro-open");
    if (markSeen) {
      try {
        localStorage.setItem(KEYS.intro, "1");
      } catch {}
    }
    setTimeout(() => {
      introEl.hidden = true;
      introEl.classList.remove("hide");
      resizeRadar();
    }, 360);
  }

  function dismissIntro() {
    hideIntro(true);
    if (!geoStarted) {
      startGeoOnce();
      onboardingToasts();
    }
  }

  function showIntro() {
    introEl.hidden = false;
    introEl.scrollTop = 0;
    document.body.classList.add("intro-open");
    introEl.classList.remove("hide");
  }

  $("#introStart").addEventListener("click", () => {
    audio.init();
    dismissIntro();
  });

  $("#btnInfo").addEventListener("click", showIntro);

  /* ------------------------------------------------------------------- PWA */
  if ("serviceWorker" in navigator && window.isSecureContext) {
    // Reload once when an updated worker takes over. Without this an already
    // open page can keep running yesterday's app.js next to today's HTML.
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloadedForUpdate = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || reloadedForUpdate) return;
      reloadedForUpdate = true;
      window.location.reload();
    });
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    });
  }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    state.installEvent = e;
    $("#btnInstall").hidden = false;
  });
  $("#btnInstall").addEventListener("click", async () => {
    if (!state.installEvent) return;
    state.installEvent.prompt();
    await state.installEvent.userChoice.catch(() => {});
    state.installEvent = null;
    $("#btnInstall").hidden = true;
  });
  window.addEventListener("appinstalled", () => {
    $("#btnInstall").hidden = true;
    toast("RoadEye installed.");
  });

  /* ------------------------------------------------------------------- boot */
  function boot() {
    resizeRadar();
    window.addEventListener("resize", resizeRadar);

    $("#btnSound").classList.toggle("muted", !state.settings.sound);
    $("#btnFollow").classList.toggle("active", state.following);
    $("#pinHint").textContent = state.pin;
    renderTypeChips($("#typeChips"), state.placeType, (t) => (state.placeType = t));

    if (cloud) {
      cloud.on("auth", () => {
        renderAccountUI();
        if (!cloud.signedIn) {
          cloudAppliedFor = null;
          return;
        }
        const id = cloud.user?.id || "";
        if (id && id !== cloudAppliedFor) {
          cloudAppliedFor = id;
          cloudFirstPull = true;
          cloud.pull();
        }
      });
      cloud.on("threats", applyRemoteThreats);
      cloud.on("settings", applyRemoteSettings);
      cloud.on("error", (msg) => {
        setAuthMsg(msg, true);
        toast(msg, true);
      });
      cloud.init();
    }
    renderAccountUI();

    syncThreatLayers();
    renderAdminList();
    renderAdminCount();
    updateAdminUI();
    renderHud();

    document.addEventListener(
      "pointerdown",
      () => {
        audio.init();
      },
      { once: true }
    );

    if (state.points.length) {
      const c = state.points[0];
      map.setView([c.lat, c.lng], 14);
    }

    let introSeen = false;
    try {
      introSeen = localStorage.getItem(KEYS.intro) === "1";
    } catch {}

    if (introSeen) {
      introEl.hidden = true;
      startGeoOnce();
      onboardingToasts();
    } else {
      introEl.hidden = false;
      document.body.classList.add("intro-open");
    }

    // Evaluate even when the GPS is momentarily quiet.
    setInterval(() => {
      if (state.pos) evaluateThreats();
    }, 900);

    $("#pinHint").textContent = state.pin;
  }

  boot();
})();
