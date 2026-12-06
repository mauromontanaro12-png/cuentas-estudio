// Avisos de pagos programados por notificación al celular.
// - Lo llama todos los días un "reloj" de la base (pg_cron) con el header x-cron-secret.
// - Desde la app, un usuario logueado puede pedir {test:true} para recibir un aviso de prueba.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const D = 864e5;

type Pago = {
  id: string; user_id: string; ambito: string; nombre: string; modo: string; debita_en: string;
  dia_desde: number | null; dia_hasta: number | null; proximo: string;
  avisado_para: string | null; avisado_fin_para: string | null;
};

async function config() {
  const { data } = await sb.from("config_privada").select("clave,valor");
  const c: Record<string, string> = {};
  (data ?? []).forEach((r: { clave: string; valor: string }) => (c[r.clave] = r.valor));
  return c;
}

// Fecha de hoy en Argentina (UTC-3), como medianoche UTC para comparar días.
function hoyAR() {
  const d = new Date(Date.now() - 3 * 3600e3);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function ventana(p: Pago) {
  if (!p.dia_desde && !p.dia_hasta) return null;
  const [y, m] = p.proximo.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const d1 = Math.min(p.dia_desde ?? p.dia_hasta!, last), d2 = Math.min(p.dia_hasta ?? p.dia_desde!, last);
  return { ini: Date.UTC(y, m - 1, d1), fin: Date.UTC(y, m - 1, d2), d1, d2 };
}

async function enviar(user_id: string, title: string, body: string) {
  const { data: subs } = await sb.from("push_subs").select("*").eq("user_id", user_id);
  let ok = 0;
  for (const s of subs ?? []) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ title, body, url: "./" }),
      );
      ok++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await sb.from("push_subs").delete().eq("id", s.id); // celular dado de baja
      else console.error("push error", code, String(e));
    }
  }
  return ok;
}

const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({});
  const cfg = await config();
  webpush.setVapidDetails("mailto:mauro_montanaro@hotmail.com", cfg.vapid_public, cfg.vapid_private);
  const body = await req.json().catch(() => ({}));

  // Aviso de prueba pedido desde la app por el propio usuario.
  if (body?.test) {
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data } = await sb.auth.getUser(token);
    if (!data?.user) return json({ error: "no autorizado" }, 401);
    const n = await enviar(data.user.id, "Avisos activados ✓", "Así te van a llegar los avisos de pagos, el día anterior.");
    return json({ enviados: n });
  }

  // Revisión diaria: solo el reloj de la base conoce este secreto.
  if (req.headers.get("x-cron-secret") !== cfg.cron_secret) return json({ error: "no autorizado" }, 401);

  const hoy = hoyAR();
  const { data: pagos } = await sb.from("pagos_programados").select("*");
  const { data: socios } = await sb.from("socios").select("user_id");
  const todos = (socios ?? []).map((s: { user_id: string }) => s.user_id);
  const porUser: Record<string, { manana: string[]; hoy: string[] }> = {};
  const updates: { users: string[]; id: string; campo: string; valor: string }[] = [];

  for (const p of (pagos ?? []) as Pago[]) {
    const v = ventana(p);
    if (!v) continue;
    const deb = p.modo === "debito";
    const est = p.ambito === "estudio";
    const users = est ? todos : [p.user_id]; // los pagos del estudio les llegan a los dos socios
    const nombre = p.nombre + (est ? " (estudio)" : "") + (deb ? " (débito automático)" : "") + (v.d1 !== v.d2 ? ` — hasta el ${v.d2}` : "");
    const add = (k: "manana" | "hoy", txt: string) => users.forEach((id) => (porUser[id] ??= { manana: [], hoy: [] })[k].push(txt));
    if (hoy >= v.ini - D && hoy <= v.fin && p.avisado_para !== p.proximo) {
      add(hoy < v.ini ? "manana" : "hoy", nombre);
      updates.push({ users, id: p.id, campo: "avisado_para", valor: p.proximo });
    } else if (!deb && hoy === v.fin && v.fin > v.ini && p.avisado_fin_para !== p.proximo) {
      add("hoy", p.nombre + (est ? " (estudio)" : "") + " — vence hoy");
      updates.push({ users, id: p.id, campo: "avisado_fin_para", valor: p.proximo });
    }
  }

  let enviados = 0;
  const llegaron = new Set<string>();
  for (const [user_id, u] of Object.entries(porUser)) {
    if (!u.manana.length && !u.hoy.length) continue;
    const partes = [];
    if (u.manana.length) partes.push("Mañana: " + u.manana.join(", "));
    if (u.hoy.length) partes.push("Ahora: " + u.hoy.join(", "));
    const n = u.manana.length + u.hoy.length;
    const k = await enviar(user_id, n === 1 ? "Tenés un pago para hacer" : `Tenés ${n} pagos para hacer`, partes.join(" · "));
    enviados += k;
    if (k > 0) llegaron.add(user_id); // si no llegó a ningún celular, se vuelve a intentar mañana
  }
  for (const x of updates) if (x.users.some((u) => llegaron.has(u))) await sb.from("pagos_programados").update({ [x.campo]: x.valor }).eq("id", x.id);

  return json({ ok: true, enviados, marcados: updates.filter((x) => x.users.some((u) => llegaron.has(u))).length });
});
