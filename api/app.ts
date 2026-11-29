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
import { generateText } from 'ai';
import { get, put, list } from '@vercel/blob';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import * as webpush from 'web-push';

const MODEL = process.env.MODELO || 'google/gemini-3.5-flash';
const MODEL_LITE = process.env.MODELO_LITE || 'google/gemini-3.5-flash-lite';
// IA: Gemini con la clave gratis de Google AI Studio (GEMINI_API_KEY); si no hay, Vercel AI Gateway.
// Búsqueda en internet: DuckDuckGo / Bing (gratis), y luego se lee el precio en cada tienda.
const GKEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY;
const google = GKEY ? createGoogleGenerativeAI({ apiKey: GKEY }) : null;
const ia = (lite = false): any => google ? google(lite ? (process.env.GEMINI_LITE || 'gemini-flash-lite-latest') : (process.env.GEMINI || 'gemini-3.5-flash')) : (lite ? MODEL_LITE : MODEL);
const SITE = 'https://avisame-rebajas.vercel.app';
const MAX_ITEMS = 40;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

// ───────── tipos ─────────
type Punto = [number, number]; // [fecha ms, precio]
type Item = {
  id: string; url: string; nombre: string; tienda: string; imagen?: string; moneda: string;
  precio: number | null; inicial: number | null; minimo: number | null; objetivo: number | null;
  avisado: number | null; historial: Punto[]; creado: number; ultima: number; error?: string; fuente?: string; gs?: GS;
};
type Usuario = { sub?: any; items: Item[]; creado: number };
type GS = { q: string; source: string; title: string; id?: string }; // producto de Google Shopping: se sigue por tienda + título
type Tienda = { tienda: string; titulo: string; url: string; precio: number | null; moneda: string; nota?: string; imagen?: string; gs?: GS };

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
  // la tienda no deja leer la página: buscar ese producto en Google Shopping y quedarse con la misma tienda
  if (SERPER && pista) {
    const h = host(url).replace(/^(es|shop|m)\./, '');
    const res = (await compras(pista)).filter((r) => host(r.url).includes(h.split('.')[0]));
    const mismo = res.find((r) => r.url.replace(/[?#].*$/, '') === url.replace(/[?#].*$/, '')) || res.find((r) => parecido(r.title, pista) >= 0.6);
    if (mismo?.precio) return { nombre: pista, precio: mismo.precio, moneda: 'EUR', imagen: mismo.imagen, fuente: 'google-shopping', final: url };
  }
  // y si no, en los resultados del buscador
  try {
    const q = pista ? `${pista} ${host(url)}` : url;
    const res = (await buscaWeb(q)).filter((r) => host(r.url) === host(url)).slice(0, 5);
    const exacto = res.find((r) => r.url.replace(/[?#].*$/, '') === url.replace(/[?#].*$/, '') && r.precio);
    if (exacto) return { nombre: pista || exacto.title, precio: exacto.precio!, moneda: exacto.moneda || 'EUR', imagen: exacto.imagen, fuente: 'busqueda', final: url };
    if (res.length) {
      const { text } = await generateText({
        model: ia(true),
        prompt: `Producto: ${pista || '?'}\nEnlace: ${url}\nResultados del buscador de esa tienda:\n${res.map((r, i) => `${i + 1}. ${r.title} — ${r.snippet} (${r.url})`).join('\n')}
¿Qué precio actual tiene ESE producto? Responde solo JSON: {"precio": número o null, "moneda": "EUR"}. Si no está claro, null.`,
      });
      const j = sacaJSON(text);
      const pr = num(j?.precio);
      if (pr) return { nombre: pista, precio: pr, moneda: j?.moneda || 'EUR', fuente: 'busqueda', final: url };
    }
  } catch { /* nada */ }
  return { precio: null, fuente: 'ninguna', final: url, error: p.status ? `La tienda respondió ${p.status}` : 'No se pudo abrir la página' };
}

// ───────── buscador web gratis (DuckDuckGo, y Bing si falla) ─────────
type Web = { title: string; url: string; snippet: string; precio?: number | null; moneda?: string; imagen?: string };
const jsStr = (x: string) => { try { return JSON.parse('"' + x + '"'); } catch { return x; } };
/** Brave Search (HTML): trae título, enlace, extracto y, si la tienda lo publica, precio e imagen. */
async function brave(q: string): Promise<Web[]> {
  const p = await bajar(`https://search.brave.com/search?q=${encodeURIComponent(q)}&source=web`, 9000);
  const h = p.html;
  if (!h) return [];
  const ms = [...h.matchAll(/[{,]title:"((?:[^"\\]|\\.)*)",url:"(https?:\/\/[^"]+)"/g)];
  const out: Web[] = []; const vistos = new Set<string>();
  ms.forEach((m, i) => {
    const url = jsStr(m[2]);
    if (vistos.has(url)) return; vistos.add(url);
    const chunk = h.slice(m.index!, Math.min(ms[i + 1]?.index ?? h.length, m.index! + 8000));
    const desc = chunk.match(/description:"((?:[^"\\]|\\.)*)"/);
    const prod = chunk.indexOf('product:{');
    const pz = prod >= 0 ? chunk.slice(prod) : '';
    const pr = pz.match(/price:"([\d.,]+)"/);
    const cur = pz.match(/priceCurrency:"([A-Z]{3})"/);
    const img = chunk.match(/original:"(https?:\/\/[^"]+)"/);
    out.push({ title: strip(jsStr(m[1])), url, snippet: strip(jsStr(desc?.[1] || '')).slice(0, 300), precio: pr ? num(pr[1]) : null, moneda: cur?.[1], imagen: img ? jsStr(img[1]) : undefined });
  });
  return out;
}
const strip = (h: string) => decodeEnt(h.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
async function ddg(q: string): Promise<Web[]> {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 9000);
  try {
    const r = await fetch('https://html.duckduckgo.com/html/', {
      method: 'POST', signal: ctl.signal,
      headers: { 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded', 'accept-language': 'es-ES,es;q=0.9' },
      body: new URLSearchParams({ q, kl: 'es-es' }).toString(),
    });
    const h = await r.text();
    const out: Web[] = [];
    for (const m of h.matchAll(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:class="result__snippet"[^>]*>([\s\S]*?)<\/a>)?/g)) {
      let u = decodeEnt(m[1]);
      const ud = u.match(/[?&]uddg=([^&]+)/); if (ud) u = decodeURIComponent(ud[1]);
      if (u.startsWith('//')) u = 'https:' + u;
      if (/duckduckgo\.com\/y\.js|bing\.com\/aclick/.test(u)) continue; // anuncios
      out.push({ title: strip(m[2]), url: u, snippet: strip(m[3] || '') });
    }
    return out;
  } catch { return []; } finally { clearTimeout(t); }
}
async function bing(q: string): Promise<Web[]> {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 9000);
  try {
    const r = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=es&cc=ES&mkt=es-ES`, { signal: ctl.signal, headers: { 'user-agent': UA, 'accept-language': 'es-ES,es;q=0.9' } });
    const h = await r.text();
    const out: Web[] = [];
    for (const m of h.matchAll(/<li class="b_algo"[\s\S]*?<h2[^>]*><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>([\s\S]*?)<\/li>/g)) {
      let u = decodeEnt(m[1]);
      const bu = u.match(/[?&]u=a1([^&]+)/);
      if (/bing\.com\/ck\//.test(u) && bu) { try { u = atob(bu[1].replace(/-/g, '+').replace(/_/g, '/')); } catch { continue; } }
      const sn = m[3].match(/<p[^>]*>([\s\S]*?)<\/p>/);
      out.push({ title: strip(m[2]), url: u, snippet: strip(sn?.[1] || '') });
    }
    return out;
  } catch { return []; } finally { clearTimeout(t); }
}
// Serper.dev (resultados de Google y Google Shopping). Clave gratis: SERPER_API_KEY.
const SERPER = process.env.SERPER_API_KEY;
async function serper(tipo: 'search' | 'shopping', q: string): Promise<any> {
  if (!SERPER) return null;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(`https://google.serper.dev/${tipo}`, { method: 'POST', signal: ctl.signal, headers: { 'X-API-KEY': SERPER, 'content-type': 'application/json' }, body: JSON.stringify({ q, gl: 'es', hl: 'es', num: 20 }) });
    if (!r.ok) { console.error('serper', r.status, (await r.text()).slice(0, 200)); return null; }
    return await r.json();
  } catch (e: any) { console.error('serper', e?.message); return null; } finally { clearTimeout(t); }
}
const limpiaFuente = (s: any) => limpia(String(s || '').split(' - ')[0].replace(/\.(com|es|net)$/i, ''), 40);
async function compras(q: string): Promise<Web[]> {
  const j = await serper('shopping', q);
  return (j?.shopping || []).map((x: any): Web => ({ title: limpia(x.title, 160), url: String(x.link || ''), snippet: [x.source, x.delivery, x.rating ? `${x.rating}★` : ''].filter(Boolean).join(' · '), precio: num(x.price), moneda: 'EUR', imagen: x.imageUrl, tienda: limpiaFuente(x.source), gs: { q, source: limpia(x.source, 80), title: limpia(x.title, 160), id: x.productId ? limpia(x.productId, 40) : undefined } } as any)).filter((w: Web) => urlSegura(w.url));
}
async function buscaWeb(q: string): Promise<Web[]> {
  if (SERPER) {
    const j = await serper('search', q);
    const r: Web[] = (j?.organic || []).map((x: any) => ({ title: limpia(x.title, 160), url: String(x.link || ''), snippet: limpia(x.snippet, 300), precio: num(x.price ?? x.attributes?.Precio ?? x.attributes?.Price) }));
    if (r.length) return r.filter((x) => urlSegura(x.url));
  }
  let r = await brave(q);
  if (r.length < 3) r = r.concat(await ddg(q));
  return r.filter((x) => urlSegura(x.url));
}
/** Parecido entre dos títulos (0–1): qué parte de las palabras de b están en a. */
function parecido(a: string, b: string) {
  const w = (x: string) => new Set(x.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter((t) => t.length > 2));
  const A = w(a), B = w(b);
  if (!B.size) return 0;
  let n = 0; for (const t of B) if (A.has(t)) n++;
  return n / B.size;
}
// Segunda mano: fuera (el usuario solo quiere tiendas de producto nuevo)
const SEGUNDA_MANO = /(vinted|wallapop|vestiaire|ebay|jolicloset|milanuncios|rebelle|realreal|depop|micolet|percentil|chicfy|lampoo|labellov|reluxe|cocoon|collector square|hardly ever worn|hewi|luxclusif|designer exchange|wordans|segunda ?mano|pre-?owned|preloved|reacondicionad|vintage)/i;
const NO_TIENDA = /(pinterest|instagram|facebook|tiktok|youtube|twitter|x\.com|reddit|wikipedia|quora|forocoches|blogspot|wordpress\.com|medium\.com|duckduckgo|bing\.com|google\.)/i;

// ───────── buscar dónde lo venden ─────────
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
    type: 'text', text: `Eres un experto en moda. Identifica el producto (ropa, bolso, zapatos, accesorio…): marca y modelo si se reconocen (logos, forma, herrajes, suela, estampado), tipo, color y material.
Luego escribe 3 búsquedas en español para encontrarlo a la venta online en España (la primera la más exacta: marca + modelo + color; otra más genérica por si no se sabe la marca).
Responde SOLO JSON: {"producto":{"nombre":"…","marca":"… o null","tipo":"bolso|zapatos|zapatillas|ropa|accesorio|otro","color":"…","descripcion":"una frase","seguro":true/false},"consultas":["…","…","…"]}`,
  });
  const r1 = await generateText({ model: ia(), messages: [{ role: 'user', content: partes }] });
  const j1 = sacaJSON(r1.text) || {};
  const prod = j1.producto || {};
  const consultas: string[] = (Array.isArray(j1.consultas) ? j1.consultas : []).map((x: any) => limpia(x, 120)).filter(Boolean).slice(0, 3);
  if (!consultas.length) consultas.push(limpia(prod.nombre || base.nombre || entrada.texto, 120));

  // buscar en internet y quedarse con páginas de tiendas
  const listas = SERPER
    ? await Promise.all([compras(consultas[0]), consultas[1] ? compras(consultas[1]) : Promise.resolve([]), buscaWeb(`${consultas[0]} comprar`)])
    : await Promise.all(consultas.map((q, i) => buscaWeb(i === 0 ? `${q} comprar precio` : q)));
  const vistas = new Set<string>(), cand: (Web & Datos)[] = [];
  for (let i = 0; i < 12; i++) for (const l of listas) {
    const w = l[i]; if (!w) continue;
    const u = urlSegura(w.url)!; const gs = (w as any).gs as GS | undefined;
    const k = gs ? `${gs.source}|${gs.title}|${w.precio}` : u.replace(/[?#].*$/, '');
    if (SEGUNDA_MANO.test(`${gs?.source || ''} ${host(u)} ${w.title}`)) continue;
    if (vistas.has(k) || (!gs && NO_TIENDA.test(host(u))) || (base.url && k === base.url.replace(/[?#].*$/, ''))) continue;
    vistas.add(k); cand.push({ ...w, url: u, precio: w.precio ?? null });
  }
  const top = cand.slice(0, 14);
  // leer el precio real de cada página (las que dejen)
  await Promise.all(top.map(async (c) => {
    if ((c as any).gs) return; // ya trae precio de Google Shopping
    const p = await bajar(c.url, 7000);
    if (p.html) { const d = extraer(p.html); if (d.precio != null) { c.precio = d.precio; c.moneda = d.moneda; } c.imagen = d.imagen || c.imagen; if (d.nombre && p.ok) c.nombre = d.nombre; c.agotado = d.agotado; }
  }));

  let tiendas: Tienda[] = [];
  if (top.length) {
    const lista = top.map((c, i) => `${i}. [${(c as any).tienda || host(c.url)}] ${c.nombre || c.title} — ${c.snippet.slice(0, 160)}${c.precio != null ? ` — PRECIO LEÍDO: ${c.precio} ${c.moneda || 'EUR'}` : ''}${c.agotado ? ' (agotado)' : ''}`).join('\n');
    const r2 = await generateText({
      model: ia(true),
      prompt: `Producto buscado: ${JSON.stringify(prod)}
Resultados de internet (índice. [tienda] título — extracto — precio si se leyó):
${lista}
Elige SOLO los resultados que sean fichas de producto NUEVO a la venta en tiendas (nada de segunda mano, usado, vintage ni anuncios de particulares; no artículos, blogs ni listados genéricos si hay fichas) del producto exacto o muy parecido. Para cada uno da tienda (nombre comercial), precio (usa el PRECIO LEÍDO si existe; si no, el del extracto; si no hay, null) y nota: "exacto", "parecido" o "rebajado".
Responde SOLO JSON: {"tiendas":[{"i":índice,"tienda":"…","titulo":"título corto","precio":número o null,"nota":"…"}]} — máximo 10, de más barato a más caro.`,
    });
    const j2 = sacaJSON(r2.text) || {};
    const usados = new Set<number>();
    for (const t of (Array.isArray(j2.tiendas) ? j2.tiendas : [])) {
      const i = Number(t?.i); const c = top[i];
      if (!c || usados.has(i) || SEGUNDA_MANO.test(String(t?.nota || '') + ' ' + String(t?.tienda || ''))) continue; usados.add(i);
      tiendas.push({ tienda: (c as any).tienda || limpia(t.tienda, 40) || host(c.url), titulo: limpia(t.titulo || c.nombre || c.title, 140), url: c.url, precio: c.precio ?? num(t.precio), moneda: c.moneda || 'EUR', nota: limpia(t.nota, 30) || undefined, imagen: urlSegura(c.imagen) || undefined, gs: (c as any).gs });
    }
  }
  // quitar repetidas: misma tienda y mismo precio (se prefiere el enlace directo a la tienda)
  const marca = (t: Tienda) => (t.gs ? t.tienda : host(t.url).replace(/^(es|www|shop|m)\./, '').split('.')[0]).toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');
  tiendas.sort((a, b) => Number(!!a.gs) - Number(!!b.gs));
  const ya = new Set<string>();
  tiendas = tiendas.filter((t) => { const k = marca(t) + '|' + (t.precio ?? '?'); if (ya.has(k)) return false; ya.add(k); return true; });
  for (const t of tiendas) if (!t.gs && /^[a-z0-9-]+\.[a-z.]+$/i.test(t.tienda)) { const n = host(t.url).replace(/^(es|www|shop|m)\./, '').split('.')[0]; t.tienda = n.charAt(0).toUpperCase() + n.slice(1); }
  if (base.url) tiendas.unshift({ tienda: base.tienda || host(base.url), titulo: base.nombre || '', url: base.url, precio: base.precio ?? null, moneda: base.moneda || 'EUR', nota: 'tu enlace', imagen: base.imagen });
  tiendas.sort((a, b) => (a.nota === 'tu enlace' ? -1 : b.nota === 'tu enlace' ? 1 : (a.precio ?? 1e9) - (b.precio ?? 1e9)));
  return {
    producto: {
      nombre: limpia(prod.nombre, 140) || base.nombre || entrada.texto || 'Producto',
      marca: limpia(prod.marca, 60) || base.marca || null,
      tipo: limpia(prod.tipo, 20) || 'otro', color: limpia(prod.color, 40) || null,
      descripcion: limpia(prod.descripcion, 240) || null, seguro: !!prod.seguro, imagen: base.imagen || tiendas.find((t) => t.imagen)?.imagen || null,
    },
    busqueda: consultas[0] || '',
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
async function precioGS(gs: GS, ultimo: number | null = null): Promise<(Datos & { fuente: string; final: string; error?: string }) | null> {
  let vista = false;
  for (const q of [gs.q, gs.title].filter((x, i, arr) => x && arr.indexOf(x) === i)) {
    const res = await compras(q);
    const misma = res.filter((r) => ((r as any).gs as GS).source.toLowerCase() === gs.source.toLowerCase());
    if (misma.length) vista = true;
    const igual = (r: Web) => { const g = (r as any).gs as GS; return (gs.id && g.id === gs.id) || g.title.toLowerCase() === gs.title.toLowerCase(); };
    // si hay varias ofertas iguales (p. ej. varios anuncios de segunda mano), la de precio más cercano al último conocido
    const iguales = misma.filter(igual).filter((r) => r.precio);
    if (ultimo != null) iguales.sort((a, b) => Math.abs(a.precio! - ultimo) - Math.abs(b.precio! - ultimo));
    let mejor: Web | null = iguales[0] || null;
    if (!mejor && !gs.id) { let nota = 0; for (const r of misma) { const n = (parecido(r.title, gs.title) + parecido(gs.title, r.title)) / 2; if (n > nota) { nota = n; mejor = r; } } if (nota < 0.85) mejor = null; }
    if (mejor?.precio) return { precio: mejor.precio, moneda: 'EUR', imagen: mejor.imagen, fuente: 'google-shopping', final: mejor.url };
  }
  return { precio: null, fuente: 'ninguna', final: '', error: vista ? 'Hoy no encuentro ese producto en esa tienda' : 'Esa tienda no lo muestra ahora (¿agotado?)' };
}

async function revisa(it: Item): Promise<string | null> {
  const p = (it.gs && SERPER ? await precioGS(it.gs, it.precio) : null) || await precioDe(it.url, it.nombre);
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
  const objetivo = u.items.filter((it) => id ? it.id === id : (!soloAntiguos || ahora - it.ultima > 20 * 3600_000));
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
    const gs: GS | undefined = i.gs && typeof i.gs.title === 'string' && typeof i.gs.source === 'string' ? { q: limpia(i.gs.q, 160), source: limpia(i.gs.source, 80), title: limpia(i.gs.title, 160), id: i.gs.id ? limpia(i.gs.id, 40) : undefined } : undefined;
    const it: Item = {
      gs,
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
