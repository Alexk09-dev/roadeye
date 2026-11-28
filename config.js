/* RoadEye cloud settings.
 *
 * Fill these two values in to turn on accounts + the shared threat map.
 * Both are PUBLIC (they ship to the browser) — never put the service_role key here.
 *
 *   supabaseUrl     → Supabase → Project Settings → API → Project URL
 *   supabaseAnonKey → Supabase → Project Settings → API → anon / public key
 *
 * Leave them empty and the app keeps working exactly as before: everything
 * stays in localStorage on this device.
 */
window.ROADEYE_CONFIG = {
  supabaseUrl: "https://fpckkngxdbqdcgrdhdql.supabase.co",
  supabaseAnonKey: "sb_publishable_FH10BY8kYuP_k-m8L2oLow_f-ubh2pD",
};
