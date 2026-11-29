// Comunicación con el servidor y datos guardados en el móvil
export type Punto = [number, number];
export type Item = {
  id: string; url: string; nombre: string; tienda: string; imagen?: string; moneda: string;
  precio: number | null; inicial: number | null; minimo: number | null; objetivo: number | null;
  avisado: number | null; historial: Punto[]; creado: number; ultima: number; error?: string; fuente?: string; gs?: GS;
};
export type GS = { q: string; source: string; title: string; id?: string };
export type Tienda = { tienda: string; titulo: string; url: string; precio: number | null; moneda: string; nota?: string; imagen?: string; gs?: GS };
export type Resultado = {
  producto: { nombre: string; marca: string | null; tipo: string; color: string | null; descripcion: string | null; seguro: boolean; imagen: string | null };
  busqueda: string; tiendas: Tienda[];
};
export type Busqueda = { id: string; fecha: number; foto?: string; url?: string; texto?: string; res: Resultado };

const LS_ID = 'avisame-id', LS_ITEMS = 'avisame-items', LS_HIST = 'avisame-busquedas';

export function miId(): string {
  let id = '';
  try { id = localStorage.getItem(LS_ID) || ''; } catch { /* */ }
  if (!/^[a-z0-9]{16,40}$/.test(id)) {
    const a = new Uint8Array(12); crypto.getRandomValues(a);
    id = Array.from(a, (x) => x.toString(36).padStart(2, '0')).join('').slice(0, 24);
    try { localStorage.setItem(LS_ID, id); } catch { /* */ }
  }
  return id;
}
export function setMiId(id: string) { try { localStorage.setItem(LS_ID, id); } catch { /* */ } }

async function llama<T>(a: string, body?: any, method = body ? 'POST' : 'GET'): Promise<T> {
  const qs = method === 'GET' && body === undefined ? '' : '';
  const r = await fetch(`/api/app?a=${a}${qs}`, {
    method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
  });
  let j: any = null;
  try { j = await r.json(); } catch { /* */ }
  if (!r.ok) throw new Error(j?.error || `Error ${r.status}`);
  return j as T;
}

export const api = {
  buscar: (e: { foto?: string; url?: string; texto?: string }) => llama<Resultado>('buscar', e),
  lista: async () => {
    const r = await fetch(`/api/app?a=lista&d=${miId()}`);
    const j = await r.json();
    if (!r.ok) throw new Error(j?.error || 'Error');
    guardaItems(j.items);
    return j as { items: Item[]; push: boolean };
  },
  seguir: (item: Partial<Item>) => llama<{ item: Item; items: Item[] }>('seguir', { d: miId(), item }).then((r) => (guardaItems(r.items), r)),
  quitar: (id: string) => llama<{ items: Item[] }>('quitar', { d: miId(), id }).then((r) => (guardaItems(r.items), r)),
  objetivo: (id: string, objetivo: number | null) => llama<{ items: Item[] }>('objetivo', { d: miId(), id, objetivo }).then((r) => (guardaItems(r.items), r)),
  comprobar: (id?: string) => llama<{ items: Item[]; bajadas: string[]; revisados: number }>('comprobar', { d: miId(), id }).then((r) => (guardaItems(r.items), r)),
  vapid: () => llama<{ key: string | null }>('vapid'),
  push: (sub: any) => llama<{ push: boolean }>('push', { d: miId(), sub }),
  probar: () => llama<{ resultado: string }>('probar', { d: miId() }),
};

export function itemsGuardados(): Item[] {
  try { return JSON.parse(localStorage.getItem(LS_ITEMS) || '[]'); } catch { return []; }
}
function guardaItems(items: Item[]) { try { localStorage.setItem(LS_ITEMS, JSON.stringify(items)); } catch { /* */ } }

export function historial(): Busqueda[] {
  try { return JSON.parse(localStorage.getItem(LS_HIST) || '[]'); } catch { return []; }
}
export function guardaBusqueda(b: Busqueda) {
  const h = [b, ...historial().filter((x) => x.id !== b.id)].slice(0, 12);
  for (let n = h.length; n > 0; n--) {
    try { localStorage.setItem(LS_HIST, JSON.stringify(h.slice(0, n))); return; }
    catch { h.forEach((x, i) => { if (i >= 3) delete x.foto; }); } // sin espacio: quitar fotos antiguas
  }
}
export function borraBusqueda(id: string) {
  try { localStorage.setItem(LS_HIST, JSON.stringify(historial().filter((x) => x.id !== id))); } catch { /* */ }
}

export const eur = (n: number | null | undefined, m = 'EUR') =>
  n == null ? '—' : n.toLocaleString('es-ES', { style: 'currency', currency: /^[A-Z]{3}$/.test(m) ? m : 'EUR', maximumFractionDigits: n % 1 ? 2 : 0 });
export const dominio = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };
export function hace(ms: number) {
  if (!ms) return 'aún no';
  const s = (Date.now() - ms) / 1000;
  if (s < 90) return 'hace un momento';
  if (s < 3600) return `hace ${Math.round(s / 60)} min`;
  if (s < 86400) return `hace ${Math.round(s / 3600)} h`;
  const d = Math.round(s / 86400);
  return d === 1 ? 'ayer' : `hace ${d} días`;
}

/** Reduce la foto a ~1280 px en JPEG para que suba rápido. */
export async function comprimir(file: File, max = 1280, q = 0.82): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ko; i.src = url; });
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', q);
  } finally { URL.revokeObjectURL(url); }
}

/** Enlaces directos para buscar en tiendas conocidas. */
export function enlacesTiendas(q: string) {
  const e = encodeURIComponent(q);
  return [
    { n: 'Google Shopping', u: `https://www.google.com/search?tbm=shop&hl=es&gl=es&q=${e}` },
    { n: 'Zalando', u: `https://www.zalando.es/catalogo/?q=${e}` },
    { n: 'El Corte Inglés', u: `https://www.elcorteingles.es/search-nwx/1/?s=${e}` },
    { n: 'Amazon', u: `https://www.amazon.es/s?k=${e}` },
    { n: 'Vinted', u: `https://www.vinted.es/catalog?search_text=${e}` },
    { n: 'Wallapop', u: `https://es.wallapop.com/app/search?keywords=${e}` },
  ];
}
