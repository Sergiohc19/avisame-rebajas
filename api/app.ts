/* Avísame · backend en un solo archivo (Vercel Functions).
   ?a=buscar      POST {foto?: dataURL, url?: string, texto?: string}  → producto + tiendas
   ?a=lista       GET  ?d=<id>                                         → avisos del móvil
   ?a=seguir      POST {d, item}                                       → añade aviso
   ?a=quitar      POST {d, id}
   ?a=objetivo    POST {d, id, objetivo: number|null}
   ?a=comprobar   POST {d, id?}                                        → mira el precio ahora (uno o los antiguos)
   ?a=vapid       GET                                                  → clave pública de avisos
   ?a=push        POST {d, sub|null}                                   → guarda / borra la suscripción
   ?a=probar      POST {d}                                             → manda un aviso de prueba
   ?a=cron        GET  (Authorization: Bearer CRON_SECRET)             → revisa todos los precios (1 vez al día)
   Los datos de cada móvil se guardan en Vercel Blob (privado) en u/<id>.json. */
import { generateText, gateway, isStepCount } from 'ai';
import { get, put, list } from '@vercel/blob';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import * as webpush from 'web-push';

const MODEL = process.env.MODELO || 'google/gemini-3.5-flash';
const MODEL_LITE = process.env.MODELO_LITE || 'google/gemini-3.5-flash-lite';
// Con una clave gratis de Google AI Studio (GEMINI_API_KEY) se usa Gemini + Búsqueda de Google;
// si no, Vercel AI Gateway.
const GKEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY;
const google = GKEY ? createGoogleGenerativeAI({ apiKey: GKEY }) : null;
const ia = (lite = false): any => google ? google(lite ? (process.env.GEMINI_LITE || 'gemini-flash-lite-latest') : (process.env.GEMINI || 'gemini-flash-latest')) : (lite ? MODEL_LITE : MODEL);
const buscador = (max = 10): any => google
  ? { google_search: google.tools.googleSearch({}) }
  : { buscar: gateway.tools.parallelSearch({ mode: 'fast', maxResults: max, location: 'es' }) };
const SITE = 'https://avisame-rebajas.vercel.app';
const MAX_ITEMS = 40;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

// ───────── tipos ─────────
type Punto = [number, number]; // [fecha ms, precio]
type Item = {
  id: string; url: string; nombre: string; tienda: string; imagen?: string; moneda: string;
  precio: number | null; inicial: number | null; minimo: number | null; objetivo: number | null;
  avisado: number | null; historial: Punto[]; creado: number; ultima: number; error?: string; fuente?: string;
};
type Usuario = { sub?: any; items: Item[]; creado: number };
type Tienda = { tienda: string; titulo: string; url: string; precio: number | null; moneda: string; nota?: string; imagen?: string };

// ───────── utilidades ─────────
const json = (data: any, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
const err = (msg: string, status = 400) => json({ error: msg }, status);
const okId = (d: any) => typeof d === 'string' && /^[a-z0-9]{16,40}$/.test(d);
const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const host = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const limpia = (s: any, n = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

function num(v: any): number | null {
  if (v == null) return null;
  if (typeof v === 'number') return isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null;
  let s = String(v).replace(/[^\d.,]/g, '');
  if (!s) return null;
  // 1.299,95 → 1299.95 · 1,299.95 → 1299.95 · 29,95 → 29.95
  const lc = s.lastIndexOf(','), ld = s.lastIndexOf('.');
  if (lc > ld) s = s.replace(/\./g, '').replace(',', '.');
  else if (ld > lc && lc >= 0) s = s.replace(/,/g, '');
  else if (lc === -1 && (s.match(/\./g) || []).length > 1) s = s.replace(/\./g, '');
  const n = parseFloat(s);
  return isFinite(n) && n > 0 && n < 1e6 ? Math.round(n * 100) / 100 : null;
}

function urlSegura(u: any): string | null {
  try {
    const x = new URL(String(u).trim());
    if (!/^https?:$/.test(x.protocol)) return null;
    const h = x.hostname.toLowerCase();
    if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || /^(\d+\.){3}\d+$/.test(h) || h.includes(':')) return null;
    x.hash = '';
    return x.toString();
  } catch { return null; }
}

const golpes = new Map<string, number[]>();
function frena(req: Request, clave: string, max: number, ventanaMs: number) {
  const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'x';
  const k = clave + ip, now = Date.now();
  const arr = (golpes.get(k) || []).filter((t) => now - t < ventanaMs);
  if (arr.length >= max) return true;
  arr.push(now); golpes.set(k, arr);
  return false;
}

// ───────── almacenamiento ─────────
async function leer(d: string): Promise<Usuario> {
  try {
    const r = await get(`u/${d}.json`, { access: 'private', useCache: false } as any);
    if (r && (r as any).stream) {
      const txt = await new Response((r as any).stream).text();
      const u = JSON.parse(txt);
      if (u && Array.isArray(u.items)) return u;
    }
  } catch { /* nuevo */ }
  return { items: [], creado: Date.now() };
}
async function guardar(d: string, u: Usuario) {
  await put(`u/${d}.json`, JSON.stringify(u), { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json' } as any);
}

// ───────── leer una página de producto ─────────
type Pagina = { ok: boolean; status: number; html: string; final: string };
async function bajar(url: string, ms = 12000): Promise<Pagina> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, {
      redirect: 'follow', signal: ctl.signal,
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'accept-language': 'es-ES,es;q=0.9,en;q=0.6' },
    });
    const ct = r.headers.get('content-type') || '';
    let html = '';
    if (ct.includes('html') || ct.includes('xml') || !ct) {
      const buf = await r.arrayBuffer();
      html = new TextDecoder('utf-8').decode(buf.slice(0, 2_500_000));
    }
    return { ok: r.ok, status: r.status, html, final: r.url || url };
  } catch { return { ok: false, status: 0, html: '', final: url }; }
  finally { clearTimeout(t); }
}

type Datos = { nombre?: string; precio?: number | null; moneda?: string; imagen?: string; marca?: string; agotado?: boolean };
function meta(html: string, prop: string) {
  const re = new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${prop.replace(/[:.]/g, '\\$&')}["'][^>]*>`, 'i');
  const m = html.match(re);
  if (!m) return undefined;
  const c = m[0].match(/content=["']([^"']*)["']/i);
  return c ? decodeEnt(c[1]) : undefined;
}
function decodeEnt(s: string) {
  return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
}
function extraer(html: string): Datos {
  const d: Datos = {};
  // 1) JSON-LD de producto
  const bloques = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  const productos: any[] = [];
  const recorre = (o: any, depth = 0) => {
    if (!o || typeof o !== 'object' || depth > 6) return;
    if (Array.isArray(o)) { o.forEach((x) => recorre(x, depth + 1)); return; }
    const t = ([] as any[]).concat(o['@type'] || []).map(String);
    if (t.some((x) => /^(Product|ProductGroup|IndividualProduct)$/i.test(x))) productos.push(o);
    if (o['@graph']) recorre(o['@graph'], depth + 1);
    if (o.mainEntity) recorre(o.mainEntity, depth + 1);
  };
  for (const b of bloques) { try { recorre(JSON.parse(b.trim().replace(/^<!--|-->$/g, ''))); } catch { /* json roto */ } }
  for (const p of productos) {
    d.nombre ||= limpia(p.name, 160) || undefined;
    const img = Array.isArray(p.image) ? p.image[0] : p.image;
    d.imagen ||= typeof img === 'string' ? img : img?.url;
    d.marca ||= typeof p.brand === 'string' ? p.brand : p.brand?.name;
    let offers = ([] as any[]).concat(p.offers || []);
    if (!offers.length && Array.isArray(p.hasVariant)) offers = p.hasVariant.flatMap((v: any) => ([] as any[]).concat(v.offers || []));
    const precios: number[] = [];
    for (const o of offers) {
      const sub = ([] as any[]).concat(o.offers || []);
      for (const x of [o, ...sub]) {
        const pr = num(x.price ?? x.lowPrice ?? x.priceSpecification?.price ?? (Array.isArray(x.priceSpecification) ? x.priceSpecification[0]?.price : undefined));
        if (pr) { precios.push(pr); d.moneda ||= x.priceCurrency || x.priceSpecification?.priceCurrency; }
        if (/OutOfStock|SoldOut/i.test(String(x.availability || ''))) d.agotado = true;
      }
    }
    if (precios.length && d.precio == null) d.precio = Math.min(...precios);
  }
  // 2) etiquetas meta
  d.nombre ||= meta(html, 'og:title') || limpia(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1], 160) || undefined;
  d.imagen ||= meta(html, 'og:image');
  if (d.precio == null) d.precio = num(meta(html, 'product:price:amount') || meta(html, 'og:price:amount') || meta(html, 'price') || meta(html, 'twitter:data1'));
  d.moneda ||= meta(html, 'product:price:currency') || meta(html, 'og:price:currency') || meta(html, 'priceCurrency');
  if (d.precio == null) {
    const m = html.match(/itemprop=["']price["'][^>]*content=["']([^"']+)["']/i) || html.match(/content=["']([\d.,]+)["'][^>]*itemprop=["']price["']/i);
    if (m) d.precio = num(m[1]);
  }
  if (d.nombre) d.nombre = decodeEnt(d.nombre);
  return d;
}
function textoVisible(html: string, n = 14000) {
  return html
    .replace(/<script(?![^>]*ld\+json)[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, n);
}

function sacaJSON(t: string): any {
  const s = t.replace(/```json|```/g, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

/** Precio actual de un enlace: primero leyendo la página; si no se puede, con IA sobre el texto; y si la tienda bloquea, buscando en internet. */
async function precioDe(url: string, pista?: string): Promise<Datos & { fuente: string; final: string; error?: string }> {
  const p = await bajar(url);
  if (p.html) {
    const d = extraer(p.html);
    if (d.precio != null) return { ...d, moneda: d.moneda || 'EUR', fuente: 'pagina', final: p.final };
    const bloqueada = !p.ok || /captcha|access denied|are you a robot|cf-chl|px-captcha|datadome/i.test(p.html.slice(0, 20000));
    if (!bloqueada) {
      try {
        const { text } = await generateText({
          model: ia(true),
          prompt: `Texto de una página de tienda online (${host(p.final)}). Di el precio ACTUAL de venta del producto principal (si está rebajado, el precio rebajado, no el tachado).
Responde solo JSON: {"precio": número o null, "moneda": "EUR", "nombre": "nombre corto del producto", "agotado": true/false}
---
${textoVisible(p.html)}`,
        });
        const j = sacaJSON(text);
        const pr = num(j?.precio);
        if (pr) return { nombre: d.nombre || limpia(j?.nombre, 160), precio: pr, moneda: j?.moneda || 'EUR', imagen: d.imagen, agotado: !!j?.agotado, fuente: 'ia', final: p.final };
      } catch { /* sigue */ }
    }
  }
  // la tienda no deja leer la página: buscar el precio en internet
  try {
    const { text } = await generateText({
      model: ia(),
      tools: buscador(6),
      stopWhen: isStepCount(3),
      prompt: `¿Cuál es el precio actual de este producto en esta tienda? Enlace: ${url}${pista ? `\nProducto: ${pista}` : ''}
Busca en internet y responde solo JSON: {"precio": número o null, "moneda": "EUR", "nombre": "nombre del producto"}. Si no lo encuentras con seguridad, "precio": null.`,
    });
    const j = sacaJSON(text);
    const pr = num(j?.precio);
    if (pr) return { nombre: limpia(j?.nombre, 160) || pista, precio: pr, moneda: j?.moneda || 'EUR', fuente: 'busqueda', final: url };
  } catch { /* nada */ }
  return { precio: null, fuente: 'ninguna', final: url, error: p.status ? `La tienda respondió ${p.status}` : 'No se pudo abrir la página' };
}

// ───────── buscar dónde lo venden ─────────
function urlsDe(steps: any[]): Set<string> {
  const s = new Set<string>();
  const txt = JSON.stringify(steps.flatMap((st: any) => [st.toolResults, st.content, st.sources]).filter(Boolean));
  for (const m of txt.matchAll(/https?:\/\/[^"\\\s)]+/g)) s.add(m[0].replace(/[.,]+$/, ''));
  return s;
}
/** Los enlaces de la Búsqueda de Google llegan como redirecciones: se resuelven a la página real. */
async function resuelve(u: string): Promise<string> {
  if (!/grounding-api-redirect|vertexaisearch\.cloud\.google\.com/.test(u)) return u;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 5000);
  try { const r = await fetch(u, { redirect: 'manual', signal: ctl.signal }); return r.headers.get('location') || u; }
  catch { return u; } finally { clearTimeout(t); }
}
async function fuentesDe(r: any): Promise<Set<string>> {
  const s = urlsDe(r.steps as any[]);
  for (const src of (r.sources || [])) if (src?.url) s.add(src.url);
  const res = await Promise.all([...s].slice(0, 40).map(resuelve));
  return new Set(res.filter((u) => !/grounding-api-redirect|vertexaisearch/.test(u)));
}
/** Devuelve el enlace válido: el mismo si salió en la búsqueda, o la página de esa tienda que salió en la búsqueda. */
function enlaceFuente(u: string, fuentes: Set<string>, usadas: Set<string>): string | null {
  const norm = (x: string) => x.replace(/[?#].*$/, '').replace(/\/$/, '');
  for (const f of fuentes) if (f === u || norm(f) === norm(u)) return f;
  const h = host(u);
  for (const f of fuentes) if (host(f) === h && !usadas.has(f) && new URL(f).pathname.length > 1) return f;
  return null;
}

async function buscar(entrada: { foto?: string; url?: string; texto?: string }) {
  let base: Datos & { url?: string; tienda?: string } = {};
  const partes: any[] = [];
  if (entrada.url) {
    const p = await precioDe(entrada.url);
    base = { ...p, url: p.final, tienda: host(p.final) };
    partes.push({ type: 'text', text: `El usuario ha pegado este enlace: ${p.final}\nDatos leídos de la página: ${JSON.stringify({ nombre: p.nombre, marca: p.marca, precio: p.precio, moneda: p.moneda })}` });
  }
  if (entrada.foto) {
    const m = entrada.foto.match(/^data:(image\/[a-z+]+);base64,(.+)$/);
    if (!m) throw new Error('Foto no válida');
    partes.push({ type: 'image', image: m[2], mediaType: m[1] });
  }
  if (entrada.texto) partes.push({ type: 'text', text: `El usuario busca: ${entrada.texto}` });

  partes.push({
    type: 'text', text: `Eres un experto en moda y compras online en España.
1) Identifica el producto (ropa, bolso, zapatos, accesorio…): marca y modelo si se reconocen (logos, forma, herrajes, suela, estampado), tipo, color y material.
2) Usa la herramienta de búsqueda (varias búsquedas si hace falta, en español) para encontrar DÓNDE COMPRARLO ONLINE AHORA en tiendas que envían a España, con su precio. Prioriza el producto exacto; si no se puede, los más parecidos. Incluye la web oficial de la marca, grandes tiendas (Zalando, El Corte Inglés, Amazon, Farfetch, Asos, etc.) y, si aparece, segunda mano (Vinted, Wallapop).
3) Usa SOLO enlaces que hayan salido en los resultados de búsqueda (nunca inventes enlaces). Enlaces a la ficha del producto, no a portadas.
Responde SOLO con este JSON:
{"producto":{"nombre":"…","marca":"… o null","tipo":"bolso|zapatos|zapatillas|ropa|accesorio|otro","color":"…","descripcion":"una frase","seguro":true/false},
 "busqueda":"texto corto para buscarlo en tiendas",
 "tiendas":[{"tienda":"Nombre tienda","titulo":"título del producto en esa tienda","url":"https://…","precio":número o null,"moneda":"EUR","nota":"exacto|parecido|segunda mano|rebajado"}]}
Máximo 10 tiendas, ordenadas de más barata a más cara.`,
  });

  const r = await generateText({
    model: ia(),
    tools: buscador(10),
    stopWhen: isStepCount(6),
    messages: [{ role: 'user', content: partes }],
  });
  const j = sacaJSON(r.text) || {};
  const fuentes = await fuentesDe(r);
  const vistas = new Set<string>();
  let tiendas: Tienda[] = (Array.isArray(j.tiendas) ? j.tiendas : [])
    .map((t: any): Tienda | null => {
      let u = urlSegura(t?.url);
      if (u && fuentes.size) u = enlaceFuente(u, fuentes, vistas);
      if (!u || vistas.has(u)) return null;
      vistas.add(u);
      return { tienda: limpia(t.tienda, 40) || host(u), titulo: limpia(t.titulo, 140), url: u, precio: num(t.precio), moneda: limpia(t.moneda, 4) || 'EUR', nota: limpia(t.nota, 30) || undefined };
    })
    .filter(Boolean) as Tienda[];
  if (base.url && !tiendas.some((t) => t.url === base.url)) {
    tiendas.unshift({ tienda: base.tienda || host(base.url), titulo: base.nombre || '', url: base.url, precio: base.precio ?? null, moneda: base.moneda || 'EUR', nota: 'tu enlace', imagen: base.imagen });
  }
  tiendas.sort((a, b) => (a.nota === 'tu enlace' ? -1 : b.nota === 'tu enlace' ? 1 : (a.precio ?? 1e9) - (b.precio ?? 1e9)));
  const prod = j.producto || {};
  return {
    producto: {
      nombre: limpia(prod.nombre, 140) || base.nombre || entrada.texto || 'Producto',
      marca: limpia(prod.marca, 60) || base.marca || null,
      tipo: limpia(prod.tipo, 20) || 'otro', color: limpia(prod.color, 40) || null,
      descripcion: limpia(prod.descripcion, 240) || null, seguro: !!prod.seguro, imagen: base.imagen || null,
    },
    busqueda: limpia(j.busqueda, 120) || limpia(prod.nombre, 120) || entrada.texto || '',
    tiendas: tiendas.slice(0, 12),
  };
}

// ───────── avisos al móvil ─────────
let vapidListo = false;
function vapid() {
  if (vapidListo) return true;
  const pub = process.env.VAPID_PUBLIC, priv = process.env.VAPID_PRIVATE;
  if (!pub || !priv) return false;
  webpush.setVapidDetails(SITE, pub, priv);
  vapidListo = true;
  return true;
}
async function avisar(u: Usuario, payload: any): Promise<'ok' | 'sin' | 'caducada' | 'error'> {
  if (!u.sub || !vapid()) return 'sin';
  try { await webpush.sendNotification(u.sub, JSON.stringify(payload), { TTL: 60 * 60 * 24, urgency: 'high' }); return 'ok'; }
  catch (e: any) { if (e?.statusCode === 404 || e?.statusCode === 410) { u.sub = undefined; return 'caducada'; } return 'error'; }
}
const eur = (n: number | null, m = 'EUR') => n == null ? '¿?' : n.toLocaleString('es-ES', { style: 'currency', currency: /^[A-Z]{3}$/.test(m) ? m : 'EUR', maximumFractionDigits: n % 1 ? 2 : 0 });

/** Revisa un aviso. Devuelve el texto del aviso si hay que avisar. */
async function revisa(it: Item): Promise<string | null> {
  const p = await precioDe(it.url, it.nombre);
  it.ultima = Date.now();
  if (p.precio == null) { it.error = p.error || 'No se pudo leer el precio'; return null; }
  it.error = p.agotado ? 'Agotado ahora mismo' : undefined;
  it.fuente = p.fuente;
  const antes = it.precio;
  it.precio = p.precio;
  if (p.moneda) it.moneda = p.moneda;
  if (it.inicial == null) it.inicial = p.precio;
  it.minimo = it.minimo == null ? p.precio : Math.min(it.minimo, p.precio);
  const last = it.historial[it.historial.length - 1];
  if (!last || last[1] !== p.precio) it.historial.push([Date.now(), p.precio]);
  else last[0] = Date.now();
  if (it.historial.length > 120) it.historial = it.historial.slice(-120);
  if (!it.imagen && p.imagen) it.imagen = p.imagen;

  const ref = it.avisado ?? it.inicial ?? antes;
  const baja = ref != null && p.precio <= ref - Math.max(0.5, ref * 0.01);
  const llega = it.objetivo == null || p.precio <= it.objetivo;
  if (it.avisado != null && p.precio > it.avisado) it.avisado = null; // volvió a subir: avisar en la próxima bajada
  if (baja && llega && !p.agotado) {
    it.avisado = p.precio;
    const desde = it.inicial != null && it.inicial > p.precio ? ` (antes ${eur(it.inicial, it.moneda)}, −${Math.round((1 - p.precio / it.inicial) * 100)}%)` : '';
    return `${it.nombre.slice(0, 60)} en ${it.tienda}: ${eur(p.precio, it.moneda)}${desde}`;
  }
  return null;
}

async function enLotes<T>(arr: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, arr.length) }, async () => { while (i < arr.length) await fn(arr[i++]); }));
}

async function revisaUsuario(d: string, u: Usuario, soloAntiguos = true, id?: string) {
  const ahora = Date.now();
  const objetivo = u.items.filter((it) => id ? it.id === id : (!soloAntiguos || ahora - it.ultima > 6 * 3600_000));
  const bajadas: { it: Item; txt: string }[] = [];
  await enLotes(objetivo, 4, async (it) => { const t = await revisa(it); if (t) bajadas.push({ it, txt: t }); });
  let push: string = 'sin';
  if (bajadas.length === 1) push = await avisar(u, { title: '¡Ha bajado de precio! 🔻', body: bajadas[0].txt, url: '/#avisos', tag: bajadas[0].it.id, image: bajadas[0].it.imagen });
  else if (bajadas.length > 1) push = await avisar(u, { title: `¡${bajadas.length} productos han bajado! 🔻`, body: bajadas.map((b) => b.txt).join('\n').slice(0, 400), url: '/#avisos', tag: 'varios' });
  if (objetivo.length || push === 'caducada') await guardar(d, u);
  return { revisados: objetivo.length, bajadas: bajadas.map((b) => b.it.id), push };
}

// ───────── rutas ─────────
async function cuerpo(req: Request) { try { return await req.json(); } catch { return {}; } }

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const a = q.get('a');
  if (a === 'vapid') return json({ key: process.env.VAPID_PUBLIC || null });
  if (a === 'lista') {
    const d = q.get('d');
    if (!okId(d)) return err('id no válido');
    const u = await leer(d!);
    return json({ items: u.items, push: !!u.sub });
  }
  if (a === 'cron') {
    const auth = req.headers.get('authorization');
    if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) return err('no', 401);
    const t0 = Date.now();
    const res: any[] = [];
    let cursor: string | undefined;
    const ids: string[] = [];
    do {
      const l: any = await list({ prefix: 'u/', cursor, limit: 1000 } as any);
      for (const b of l.blobs) { const m = b.pathname.match(/^u\/([a-z0-9]+)\.json$/); if (m) ids.push(m[1]); }
      cursor = l.hasMore ? l.cursor : undefined;
    } while (cursor);
    for (const d of ids) {
      if (Date.now() - t0 > 250_000) break;
      const u = await leer(d);
      if (!u.items.length) continue;
      res.push({ d: d.slice(0, 4), ...(await revisaUsuario(d, u, false)) });
    }
    return json({ usuarios: ids.length, res, ms: Date.now() - t0 });
  }
  return err('acción desconocida', 404);
}

export async function POST(req: Request) {
  const a = new URL(req.url).searchParams.get('a');
  const b: any = await cuerpo(req);

  if (a === 'buscar') {
    if (frena(req, 'b', 25, 3600_000)) return err('Has hecho muchas búsquedas seguidas. Espera un rato 🙏', 429);
    const foto = typeof b.foto === 'string' && b.foto.length < 6_000_000 ? b.foto : undefined;
    const url = b.url ? urlSegura(b.url) : undefined;
    if (b.url && !url) return err('Ese enlace no parece válido');
    const texto = b.texto ? limpia(b.texto, 200) : undefined;
    if (!foto && !url && !texto) return err('Haz una foto, pega un enlace o escribe qué buscas');
    try { return json(await buscar({ foto, url: url || undefined, texto })); }
    catch (e: any) { console.error('buscar', e?.message || e); return err('No he podido buscarlo ahora mismo. Prueba otra vez en un momento.', 502); }
  }

  if (a === 'precio') {
    if (frena(req, 'pr', 20, 600_000)) return err('Demasiadas peticiones', 429);
    const url = urlSegura(b.url);
    if (!url) return err('Enlace no válido');
    return json(await precioDe(url));
  }

  const d = b.d;
  if (!okId(d)) return err('id no válido');

  if (a === 'seguir') {
    if (frena(req, 's', 60, 600_000)) return err('Demasiadas peticiones', 429);
    const i = b.item || {};
    const url = urlSegura(i.url);
    if (!url) return err('Enlace no válido');
    const u = await leer(d);
    const ya = u.items.find((x) => x.url === url);
    if (ya) return json({ item: ya, items: u.items });
    if (u.items.length >= MAX_ITEMS) return err(`Como mucho ${MAX_ITEMS} avisos. Quita alguno.`);
    const precio = num(i.precio);
    const it: Item = {
      id: rid(), url, nombre: limpia(i.nombre, 140) || host(url), tienda: limpia(i.tienda, 40) || host(url),
      imagen: urlSegura(i.imagen) || undefined, moneda: limpia(i.moneda, 4) || 'EUR',
      precio, inicial: precio, minimo: precio, objetivo: num(i.objetivo), avisado: null,
      historial: precio ? [[Date.now(), precio]] : [], creado: Date.now(), ultima: 0,
    };
    await revisa(it).catch(() => {});
    if (it.inicial == null && it.precio != null) it.inicial = it.precio;
    u.items.unshift(it);
    await guardar(d, u);
    return json({ item: it, items: u.items });
  }
  if (a === 'quitar' || a === 'objetivo') {
    const u = await leer(d);
    if (a === 'quitar') u.items = u.items.filter((x) => x.id !== b.id);
    else { const it = u.items.find((x) => x.id === b.id); if (!it) return err('No existe', 404); it.objetivo = num(b.objetivo); it.avisado = null; }
    await guardar(d, u);
    return json({ items: u.items });
  }
  if (a === 'comprobar') {
    if (frena(req, 'c', 30, 600_000)) return err('Espera un poco antes de volver a comprobar', 429);
    const u = await leer(d);
    const r = await revisaUsuario(d, u, !b.id, b.id || undefined);
    return json({ ...r, items: u.items });
  }
  if (a === 'push') {
    const u = await leer(d);
    if (b.sub && typeof b.sub === 'object' && typeof b.sub.endpoint === 'string' && /^https:\/\//.test(b.sub.endpoint)) u.sub = { endpoint: b.sub.endpoint, keys: b.sub.keys };
    else u.sub = undefined;
    await guardar(d, u);
    return json({ ok: true, push: !!u.sub });
  }
  if (a === 'probar') {
    if (frena(req, 'p', 6, 600_000)) return err('Espera un poco', 429);
    const u = await leer(d);
    const r = await avisar(u, { title: 'Avísame funciona ✅', body: 'Así te llegará el aviso cuando algo baje de precio.', url: '/#avisos', tag: 'prueba' });
    if (r === 'caducada') await guardar(d, u);
    return json({ resultado: r });
  }
  return err('acción desconocida', 404);
}
