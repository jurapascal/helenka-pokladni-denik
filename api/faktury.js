// Přeposílá účtenku z Helenky do aplikace Faktury (jako e-mail do ucetni@).
//
// Prohlížeč po uložení transakce s fotkou zavolá POST /api/faktury {"id": <id transakce>}.
// Funkce si transakci načte ze Supabase (z požadavku bere jen id, nic jiného), stáhne fotku
// z veřejného bucketu `receipts` a pošle ji do Faktur (POST {FAKTURY_API_URL}/uctenky).
// Faktury fotku vytěží, zkontrolují a pustí do schvalování. Opakované volání je bezpečné:
// external_id `helenka-<id>` zajistí, že vznikne jen jeden doklad.
//
// Nastavení ve Vercelu (Environment Variables), bez nich funkce nic neposílá:
//   FAKTURY_API_URL  např. https://alba-rosa.cz/faktury/api/v1
//   FAKTURY_TOKENS   JSON {"<firma_id v Helence>": "<token firmy z Faktur → Nastavení firmy → API>"}
//                    např. {"1":"fk_…"}. Firma bez tokenu se nepřeposílá.
// Token je tajný: patří jen do Vercelu, nikdy do repa (je veřejné).

const SB_URL = process.env.SB_URL || "https://ekfjznjzmlslrtatervl.supabase.co";
// anon klíč je veřejný (je i v src/App.jsx), funkce ho používá jen ke čtení transakce
const SB_KEY = process.env.SB_KEY || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVrZmp6bmp6bWxzbHJ0YXRlcnZsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzU4MzA0MzAsImV4cCI6MjA5MTQwNjQzMH0.nJij_8RjdTbZWho8Y_FOpzHSwe6OGjMG3K9A2MMPu4Y";
const PUBLIC_PREFIX = `${SB_URL}/storage/v1/object/public/receipts/`;
const MAX_BYTES = 20 * 1024 * 1024;
const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", pdf: "application/pdf" };

async function sbGet(path) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` } });
  if (!r.ok) throw new Error(`Supabase ${r.status}`);
  return r.json();
}

function tokens() {
  try {
    return JSON.parse(process.env.FAKTURY_TOKENS || "{}");
  } catch {
    return {};
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "POST" });
  const base = (process.env.FAKTURY_API_URL || "").replace(/\/+$/, "");
  const all = tokens();
  if (!base || !Object.keys(all).length) return res.status(200).json({ ok: true, skipped: "napojení není nastavené" });

  const id = Number(typeof req.body === "string" ? JSON.parse(req.body || "{}").id : req.body?.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: "Chybí id transakce." });

  try {
    const [t] = await sbGet(`transakce?id=eq.${id}&select=id,firma_id,zamestnanec_id,typ,is_vklad,storno,dodavatel,popis,priloha_url`);
    if (!t) return res.status(404).json({ ok: false, error: "Transakce neexistuje." });
    // do Faktur patří jen doklady: výdaj s fotkou (ne vklad/výběr, ne storno) a firma s tokenem
    const token = all[String(t.firma_id)];
    if (!token) return res.status(200).json({ ok: true, skipped: "firma není napojená" });
    if (t.typ !== "vydaj" || t.is_vklad || t.storno) return res.status(200).json({ ok: true, skipped: "není výdaj s dokladem" });
    if (!t.priloha_url || !t.priloha_url.startsWith(PUBLIC_PREFIX)) return res.status(200).json({ ok: true, skipped: "bez přílohy" });

    const [z] = await sbGet(`zamestnanci?id=eq.${t.zamestnanec_id}&select=jmeno`);
    const file = await fetch(t.priloha_url);
    if (!file.ok) throw new Error(`Příloha: ${file.status}`);
    const bytes = Buffer.from(await file.arrayBuffer());
    if (bytes.length > MAX_BYTES) return res.status(200).json({ ok: true, skipped: "příloha je větší než 20 MB" });
    const ext = (t.priloha_url.split("?")[0].split(".").pop() || "jpg").toLowerCase();
    if (!MIME[ext]) return res.status(200).json({ ok: true, skipped: `nepodporovaný soubor .${ext}` });

    const form = new FormData();
    form.append("file", new Blob([bytes], { type: MIME[ext] }), `helenka-${t.id}.${ext}`);
    if (z?.jmeno) form.append("employee_name", z.jmeno);
    const note = [t.dodavatel, t.popis].filter(Boolean).join(" – ");
    if (note) form.append("note", note.slice(0, 1900));
    form.append("external_id", `helenka-${t.id}`);
    form.append("force", "1"); // doklad už je v Helence uložený, do Faktur má jít i špatně čitelný (označí se ke kontrole)

    const r = await fetch(`${base}/uctenky`, { method: "POST", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, body: form });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ ok: false, error: `Faktury ${r.status}`, detail: body.message || null });
    return res.status(200).json({ ok: true, duplicate: !!body.duplicate, receipt: body.receipt?.id ?? null });
  } catch (e) {
    return res.status(502).json({ ok: false, error: e.message });
  }
}
