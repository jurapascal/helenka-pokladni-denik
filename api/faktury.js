// Přeposílá účtenku z Helenky do aplikace Faktury (jako e-mail do ucetni@).
//
// Prohlížeč po uložení transakce s fotkou zavolá POST /api/faktury {"id": <id transakce>}.
// Funkce si transakci načte ze Supabase (z požadavku bere jen id, nic jiného), stáhne fotku
// z veřejného bucketu `receipts` a pošle ji do Faktur (POST {FAKTURY_API_URL}/uctenky).
// Faktury fotku vytěží, zkontrolují a pustí do schvalování. Opakované volání je bezpečné:
// external_id `helenka-<id>` zajistí, že vznikne jen jeden doklad.
//
// Do Faktur jde výdaj až SCHVÁLENÝ v Helence: uložení neschváleného výdaje nic neposílá, doklad
// ve Fakturách vznikne po kliknutí na „Schválit“ (klient volá funkci s {"id", "update": true, "approve": true}).
// Úprava už schváleného výdaje ({"id", "update": true}) doklad jen obnoví, nový kvůli ní nevznikne:
// starší schválené účtenky z doby před napojením se tak do Faktur samy nedostanou.
// Do Faktur jde i to, co Helenka o výdaji ví: kategorie (→ kód nákladů podle názvu), způsob platby,
// částky, schválení a odkaz zpět do Helenky. Po úpravě nebo stornu klient zavolá funkci znovu
// s {"id", "update": true}: Faktury doklad jen obnoví (nový nevytvoří, dokud výdaj není schválený).
// Jde jen směr Helenka → Faktury.
//
// Nastavení ve Vercelu (Environment Variables), bez nich funkce nic neposílá:
//   FAKTURY_API_URL  např. https://alba-rosa.cz/faktury/api/v1
//   FAKTURY_TOKENS   JSON {"<firma_id v Helence>": "<token firmy z Faktur → Nastavení firmy → API>"}
//                    např. {"1":"fk_…"}. Firma bez tokenu se nepřeposílá.
//   HELENKA_URL      volitelné, adresa Helenky pro odkaz z Faktur (výchozí https://helenka.thegoodfood.cool)
// Token je tajný: patří jen do Vercelu, nikdy do repa (je veřejné).

const SB_URL = process.env.SB_URL || "https://ekfjznjzmlslrtatervl.supabase.co";
// anon klíč je veřejný (je i v src/App.jsx), funkce ho používá jen ke čtení transakce
const SB_KEY = process.env.SB_KEY || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVrZmp6bmp6bWxzbHJ0YXRlcnZsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzU4MzA0MzAsImV4cCI6MjA5MTQwNjQzMH0.nJij_8RjdTbZWho8Y_FOpzHSwe6OGjMG3K9A2MMPu4Y";
const PUBLIC_PREFIX = `${SB_URL}/storage/v1/object/public/receipts/`;
const MAX_BYTES = 20 * 1024 * 1024;
const HELENKA_URL = (process.env.HELENKA_URL || "https://helenka.thegoodfood.cool").replace(/\/+$/, "");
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

  let body0 = req.body;
  try { if (typeof body0 === "string") body0 = JSON.parse(body0 || "{}"); } catch { body0 = {}; }
  const id = Number(body0?.id);
  const update = !!body0?.update;
  const approve = !!body0?.approve; // klik na „Schválit“
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: "Chybí id transakce." });

  try {
    const [t] = await sbGet(`transakce?id=eq.${id}&select=id,firma_id,zamestnanec_id,typ,is_vklad,storno,approved,edited,dodavatel,popis,priloha_url,kategorie_id,cena_bez_dph,cena_s_dph,typ_platby,created_at`);
    if (!t) return res.status(404).json({ ok: false, error: "Transakce neexistuje." });
    // do Faktur patří jen doklady: výdaj s fotkou (ne vklad/výběr, ne storno) a firma s tokenem
    const token = all[String(t.firma_id)];
    if (!token) return res.status(200).json({ ok: true, skipped: "firma není napojená" });
    // storno se do Faktur jen doplní k dokladu, který tam už je (nový se kvůli němu nezakládá)
    if (t.typ !== "vydaj" || t.is_vklad) return res.status(200).json({ ok: true, skipped: "není výdaj s dokladem" });
    if (!t.priloha_url || !t.priloha_url.startsWith(PUBLIC_PREFIX)) return res.status(200).json({ ok: true, skipped: "bez přílohy" });
    // nový doklad ve Fakturách založí jen schválený výdaj; neschválený (nebo stornovaný) jen obnoví ten,
    // který už tam je (třeba poslaný dřív, než se posílalo až po schválení)
    const create = !!t.approved && !t.storno && (approve || !update);
    if (!create && !update && !t.storno) return res.status(200).json({ ok: true, skipped: "čeká na schválení v Helence" });

    const [z] = await sbGet(`zamestnanci?id=eq.${t.zamestnanec_id}&select=jmeno`);
    const [k] = t.kategorie_id ? await sbGet(`kategorie?id=eq.${t.kategorie_id}&select=nazev`) : [];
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
    if (k?.nazev) form.append("cost_name", k.nazev); // Faktury podle názvu najdou kód nákladů
    const kc = (n) => `${new Intl.NumberFormat("cs-CZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(n) || 0)} Kč`;
    const info = {
      "Kategorie": k?.nazev, "Dodavatel": t.dodavatel, "Popis": t.popis,
      "Částka s DPH": kc(t.cena_s_dph), "Částka bez DPH": kc(t.cena_bez_dph),
      "Platba": t.typ_platby === "hotovost" ? "hotovost z pokladny" : "karta",
      "Zaměstnanec": z?.jmeno, "Zadáno": t.created_at ? new Date(t.created_at).toLocaleString("cs-CZ", { timeZone: "Europe/Prague" }) : "",
      "Schváleno v Helence": t.approved ? "ano" : "ne", "Upraveno": t.edited ? "ano" : "", "Storno": t.storno ? "ano" : "",
      "url": `${HELENKA_URL}/?tx=${t.id}`,
    };
    for (const [key, val] of Object.entries(info)) if (val) form.append(`info[${key}]`, String(val).slice(0, 490));
    // výdaj z pokladny je už zaplacený (k proplacení zaměstnanci nic nezbývá)
    form.append("paid", "1");
    if (t.created_at) form.append("paid_date", t.created_at.slice(0, 10));
    if (t.storno) form.append("cancelled", "1");
    if (!create) form.append("update_only", "1");
    form.append("force", "1"); // doklad už je v Helence uložený, do Faktur má jít i špatně čitelný (označí se ke kontrole)

    const r = await fetch(`${base}/uctenky`, { method: "POST", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, body: form });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ ok: false, error: `Faktury ${r.status}`, detail: body.message || null });
    if (body.skipped) return res.status(200).json({ ok: true, skipped: body.skipped });
    return res.status(200).json({ ok: true, duplicate: !!body.duplicate, receipt: body.receipt?.id ?? null });
  } catch (e) {
    return res.status(502).json({ ok: false, error: e.message });
  }
}
