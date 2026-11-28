/* RoadEye cloud — optional accounts + shared threat map on Supabase.
 *
 * Loaded after config.js and supabase-js, before app.js.
 * If config.js has no keys, or the library fails to load, `configured`
 * stays false and the app keeps working fully offline on localStorage.
 *
 * Public API (window.RoadEyeCloud):
 *   configured / enabled / signedIn / isAdmin / email / user
 *   on(event, fn)            events: "auth" | "threats" | "settings" | "error"
 *   init()
 *   signIn(email, password) / signUp(email, password) -> needsConfirmation
 *   sendMagicLink(email) / sendPasswordReset(email) / signOut()
 *   pull()
 *   upsertMany(points) / remove(id) / clearAll() / saveSettings(settings)
 */
(() => {
  "use strict";

  const cfg = window.ROADEYE_CONFIG || {};
  const URL_BASE = String(cfg.supabaseUrl || "").trim().replace(/\/+$/, "");
  const ANON_KEY = String(cfg.supabaseAnonKey || "").trim();

  const listeners = new Map();
  let client = null;
  let session = null;
  let profile = null;
  let settingsTimer = 0;

  function on(event, fn) {
    if (!listeners.has(event)) listeners.set(event, []);
    listeners.get(event).push(fn);
  }

  function emit(event, payload) {
    for (const fn of listeners.get(event) || []) {
      try {
        fn(payload);
      } catch (err) {
        console.error("[RoadEye cloud]", err);
      }
    }
  }

  function fail(message) {
    const err = new Error(message);
    emit("error", message);
    return err;
  }

  function friendly(message) {
    const m = String(message || "");
    if (/invalid login credentials/i.test(m)) return "Wrong email or password.";
    if (/email not confirmed/i.test(m)) return "Confirm your email first — check your inbox.";
    if (/user already registered/i.test(m)) return "That email already has an account. Sign in instead.";
    if (/failed to fetch|network/i.test(m)) return "No connection to the cloud. Check your network.";
    if (/rate limit|too many/i.test(m)) return "Too many attempts — wait a minute and try again.";
    return m || "Something went wrong. Try again.";
  }

  const redirectTo = () => window.location.origin + window.location.pathname;

  function rowToPoint(row) {
    return {
      id: String(row.id),
      type: row.type,
      label: row.label,
      lat: Number(row.lat),
      lng: Number(row.lng),
      radius: Number(row.radius) || 150,
      created: Date.parse(row.created) || Date.now(),
    };
  }

  function pointToRow(point) {
    return {
      id: String(point.id),
      type: point.type,
      label: String(point.label || "Threat").slice(0, 60),
      lat: Number(point.lat),
      lng: Number(point.lng),
      radius: Math.round(Number(point.radius) || 150),
      created: new Date(Number(point.created) || Date.now()).toISOString(),
      updated_at: new Date().toISOString(),
    };
  }

  /* -------------------------------------------------------------- lifecycle */
  function init() {
    if (client || !api.configured) return;
    const lib = window.supabase;
    if (!lib || typeof lib.createClient !== "function") {
      emit("error", "Cloud library did not load. Check your connection and reload.");
      return;
    }
    client = lib.createClient(URL_BASE, ANON_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    });
    client.auth.onAuthStateChange((_event, next) => {
      session = next || null;
      loadProfile();
    });
    client.auth
      .getSession()
      .then(({ data }) => {
        session = data?.session || null;
        loadProfile();
      })
      .catch(() => emit("error", "Could not reach the cloud."));
  }

  async function loadProfile() {
    if (!client) return;
    if (!session?.user) {
      profile = null;
      emit("auth");
      return;
    }
    const { data, error } = await client.from("profiles").select("is_admin").eq("id", session.user.id).maybeSingle();
    if (error) {
      profile = { is_admin: false };
      emit("auth");
      emit("error", "Signed in, but your profile could not be read. Did you run schema.sql?");
      return;
    }
    profile = data || { is_admin: false };
    emit("auth");
  }

  /* ------------------------------------------------------------------- auth */
  async function signIn(email, password) {
    if (!client) throw fail("Cloud sync is not available right now.");
    const { error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw fail(friendly(error.message));
    return false;
  }

  async function signUp(email, password) {
    if (!client) throw fail("Cloud sync is not available right now.");
    const { data, error } = await client.auth.signUp({ email, password, options: { emailRedirectTo: redirectTo() } });
    if (error) throw fail(friendly(error.message));
    return !data?.session; // true = waiting for the confirmation email
  }

  async function sendMagicLink(email) {
    if (!client) throw fail("Cloud sync is not available right now.");
    const { error } = await client.auth.signInWithOtp({ email, options: { emailRedirectTo: redirectTo() } });
    if (error) throw fail(friendly(error.message));
  }

  async function sendPasswordReset(email) {
    if (!client) throw fail("Cloud sync is not available right now.");
    const { error } = await client.auth.resetPasswordForEmail(email, { redirectTo: redirectTo() });
    if (error) throw fail(friendly(error.message));
  }

  async function signOut() {
    if (!client) return;
    clearTimeout(settingsTimer);
    await client.auth.signOut().catch(() => {});
    session = null;
    profile = null;
    emit("auth");
  }

  /* ------------------------------------------------------------------- data */
  async function pull() {
    if (!client || !session?.user) return;
    const [threats, settings] = await Promise.all([
      client.from("threats").select("id,type,label,lat,lng,radius,created").order("created", { ascending: true }),
      client.from("user_settings").select("sound,vibrate,ahead_only,wake").eq("user_id", session.user.id).maybeSingle(),
    ]);
    if (threats.error) emit("error", "Could not load the shared map: " + threats.error.message);
    else emit("threats", (threats.data || []).map(rowToPoint));
    if (settings.error) emit("error", "Could not load your settings: " + settings.error.message);
    else emit("settings", settings.data || null);
  }

  async function upsertMany(points) {
    if (!client || !session?.user || !api.isAdmin) return;
    const rows = (points || []).filter((p) => p && p.id && p.type).map((p) => ({ ...pointToRow(p), created_by: session.user.id }));
    if (!rows.length) return;
    const { error } = await client.from("threats").upsert(rows, { onConflict: "id" });
    if (error) emit("error", "Could not sync threats: " + error.message);
  }

  async function remove(id) {
    if (!client || !api.isAdmin) return;
    const { error } = await client.from("threats").delete().eq("id", String(id));
    if (error) emit("error", "Could not delete on the shared map: " + error.message);
  }

  async function clearAll() {
    if (!client || !api.isAdmin) return;
    const { error } = await client.from("threats").delete().not("id", "is", null);
    if (error) emit("error", "Could not clear the shared map: " + error.message);
  }

  function saveSettings(settings) {
    if (!client || !session?.user || !settings) return;
    clearTimeout(settingsTimer);
    settingsTimer = setTimeout(async () => {
      const { error } = await client.from("user_settings").upsert(
        {
          user_id: session.user.id,
          sound: Boolean(settings.sound),
          vibrate: Boolean(settings.vibrate),
          ahead_only: Boolean(settings.aheadOnly),
          wake: Boolean(settings.wake),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id" }
      );
      if (error) emit("error", "Could not sync your settings: " + error.message);
    }, 500);
  }

  const api = {
    get configured() {
      return Boolean(URL_BASE && ANON_KEY);
    },
    get enabled() {
      return Boolean(client);
    },
    get signedIn() {
      return Boolean(session?.user);
    },
    get user() {
      return session?.user || null;
    },
    get email() {
      return session?.user?.email || "";
    },
    get isAdmin() {
      return Boolean(profile?.is_admin);
    },
    on,
    init,
    signIn,
    signUp,
    sendMagicLink,
    sendPasswordReset,
    signOut,
    pull,
    upsertMany,
    remove,
    clearAll,
    saveSettings,
  };

  window.RoadEyeCloud = api;
})();
