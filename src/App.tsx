import { useEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import {
  api, comprimir, dominio, enlacesTiendas, eur, guardaBusqueda, hace, historial, borraBusqueda, itemsGuardados,
  type Busqueda, type Item, type Resultado, type Tienda,
} from './api';
import { activarAvisos, desactivarAvisos, estadoAvisos, type EstadoAvisos } from './push';

type Tab = 'buscar' | 'avisos';
const standalone = () => matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone === true;
const esIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (/macintosh/i.test(navigator.userAgent) && 'ontouchend' in document);

export function App() {
  const [tab, setTab] = useState<Tab>(location.hash === '#avisos' ? 'avisos' : 'buscar');
  const [items, setItems] = useState<Item[]>(itemsGuardados());
  const [toast, setToast] = useState('');
  const [info, setInfo] = useState(false);

  useEffect(() => {
    const f = () => setTab(location.hash === '#avisos' ? 'avisos' : 'buscar');
    addEventListener('hashchange', f);
    api.lista().then((r) => setItems(r.items)).catch(() => {});
    return () => removeEventListener('hashchange', f);
  }, []);
  useEffect(() => { if (toast) { const t = setTimeout(() => setToast(''), 3200); return () => clearTimeout(t); } }, [toast]);

  const ir = (t: Tab) => { location.hash = t === 'avisos' ? '#avisos' : ''; setTab(t); scrollTo(0, 0); };
  const bajadas = items.filter((i) => i.precio != null && i.inicial != null && i.precio < i.inicial).length;

  return (
    <div class="app">
      <header class="top">
        <button class="brand" onClick={() => ir('buscar')} aria-label="Avísame, inicio">
          <img src="/icon.svg" alt="" width={34} height={34} />
          <span>Avísame<small>rebajas y dónde comprar</small></span>
        </button>
        <div class="top-r">
          <InstallButton />
          <button class="icon-btn" onClick={() => setInfo(true)} aria-label="Cómo funciona">?</button>
        </div>
      </header>

      <main>
        {tab === 'buscar'
          ? <Buscar items={items} setItems={setItems} toast={setToast} irAvisos={() => ir('avisos')} />
          : <Avisos items={items} setItems={setItems} toast={setToast} irBuscar={() => ir('buscar')} />}
      </main>

      <nav class="tabs">
        <button class={tab === 'buscar' ? 'on' : ''} onClick={() => ir('buscar')}><span>📷</span>Buscar</button>
        <button class={tab === 'avisos' ? 'on' : ''} onClick={() => ir('avisos')}>
          <span>🔔</span>Mis avisos{items.length > 0 && <b class={'badge' + (bajadas ? ' hot' : '')}>{bajadas ? `▼${bajadas}` : items.length}</b>}
        </button>
      </nav>

      {toast && <div class="toast" role="status">{toast}</div>}
      {info && <Info cerrar={() => setInfo(false)} />}
    </div>
  );
}

/* ───────────────────────── Buscar ───────────────────────── */
const PASOS = ['Mirando la foto…', 'Reconociendo marca y modelo…', 'Buscando tiendas…', 'Comparando precios…', 'Casi está…'];

function Buscar({ items, setItems, toast, irAvisos }: { items: Item[]; setItems: (i: Item[]) => void; toast: (s: string) => void; irAvisos: () => void }) {
  const [foto, setFoto] = useState<string | undefined>();
  const [texto, setTexto] = useState('');
  const [cargando, setCargando] = useState(false);
  const [paso, setPaso] = useState(0);
  const [error, setError] = useState('');
  const [actual, setActual] = useState<Busqueda | null>(null);
  const [hist, setHist] = useState<Busqueda[]>(historial());
  const cam = useRef<HTMLInputElement>(null), gal = useRef<HTMLInputElement>(null);

  // compartido desde otra app (Android): ?url=… o ?text=…
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const comp = q.get('url') || q.get('text') || q.get('title');
    if (comp) {
      history.replaceState(null, '', '/');
      const m = comp.match(/https?:\/\/\S+/);
      lanzar({ url: m ? m[0] : undefined, texto: m ? undefined : comp });
    }
  }, []);
  useEffect(() => {
    if (!cargando) return;
    setPaso(0);
    const t = setInterval(() => setPaso((p) => Math.min(p + 1, PASOS.length - 1)), 4500);
    return () => clearInterval(t);
  }, [cargando]);

  async function lanzar(e: { foto?: string; url?: string; texto?: string }) {
    setError(''); setCargando(true); setActual(null);
    try {
      const res = await api.buscar(e);
      const b: Busqueda = { id: Date.now().toString(36), fecha: Date.now(), ...e, res };
      setActual(b); guardaBusqueda(b); setHist(historial());
    } catch (x: any) { setError(x.message || 'Algo ha fallado'); }
    finally { setCargando(false); }
  }
  async function elegir(f?: File | null) {
    if (!f) return;
    try { const d = await comprimir(f); setFoto(d); lanzar({ foto: d, texto: texto.trim() || undefined }); }
    catch { setError('No he podido leer esa foto. Prueba con otra.'); }
  }
  function enviar(ev: Event) {
    ev.preventDefault();
    const t = texto.trim();
    if (!t && !foto) return;
    const m = t.match(/https?:\/\/\S+/);
    if (m) lanzar({ url: m[0] });
    else lanzar({ texto: t || undefined, foto });
  }
  function nueva() { setActual(null); setFoto(undefined); setTexto(''); setError(''); scrollTo(0, 0); }

  if (cargando) {
    return (
      <section class="buscando">
        {foto ? <img class="buscando-foto" src={foto} alt="Tu foto" /> : <div class="buscando-foto vacia">🔗</div>}
        <div class="scan" aria-hidden="true" />
        <p class="paso" aria-live="polite">{PASOS[paso]}</p>
        <p class="muted small">Tarda unos 15–30 segundos.</p>
        <div class="skel" /><div class="skel" /><div class="skel" />
      </section>
    );
  }

  if (actual) return <ResultadoView b={actual} items={items} setItems={setItems} toast={toast} nueva={nueva} irAvisos={irAvisos} />;

  return (
    <section class="buscar">
      <h1 class="hero">¿Te gusta algo?<br /><em>Hazle una foto.</em></h1>
      <p class="lead">Te digo qué es, dónde lo venden y a qué precio. Y si quieres, <b>te aviso al móvil cuando baje</b>.</p>

      <div class="big-btns">
        <button class="btn-foto" onClick={() => cam.current?.click()}>
          <span class="ico">📷</span><b>Hacer foto</b><small>al bolso, zapatos, ropa…</small>
        </button>
        <button class="btn-gal" onClick={() => gal.current?.click()}>
          <span class="ico">🖼️</span><b>Subir foto</b><small>o captura de Instagram</small>
        </button>
      </div>
      <input ref={cam} type="file" accept="image/*" capture="environment" hidden onChange={(e) => elegir((e.target as HTMLInputElement).files?.[0])} />
      <input ref={gal} type="file" accept="image/*" hidden onChange={(e) => elegir((e.target as HTMLInputElement).files?.[0])} />

      <div class="o"><span>o pega un enlace</span></div>
      <form class="link-form" onSubmit={enviar}>
        <input
          type="text" inputMode="url" value={texto} onInput={(e) => setTexto((e.target as HTMLInputElement).value)}
          placeholder="https://… o «bolso Coach Tabby negro»" aria-label="Enlace o descripción del producto"
        />
        {!texto && 'clipboard' in navigator && (
          <button type="button" class="pegar" onClick={async () => { try { const t = await navigator.clipboard.readText(); if (t) setTexto(t.trim()); } catch { toast('No he podido pegar. Mantén pulsado y pega.'); } }}>Pegar</button>
        )}
        <button class="btn" disabled={!texto.trim()}>Buscar</button>
      </form>
      {error && <p class="error">⚠️ {error}</p>}

      {hist.length > 0 && (
        <div class="recientes">
          <h2>Búsquedas recientes</h2>
          <div class="rec-list">
            {hist.map((h) => (
              <div class="rec" key={h.id}>
                <button class="rec-main" onClick={() => { setActual(h); setFoto(h.foto); }}>
                  {h.foto ? <img src={h.foto} alt="" /> : h.res.producto.imagen ? <img src={h.res.producto.imagen} alt="" referrerpolicy="no-referrer" /> : <span class="rec-ico">🔗</span>}
                  <span><b>{h.res.producto.nombre}</b><small>{h.res.tiendas.length} tiendas · {hace(h.fecha)}</small></span>
                </button>
                <button class="x" aria-label="Borrar" onClick={() => { borraBusqueda(h.id); setHist(historial()); }}>×</button>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function ResultadoView({ b, items, setItems, toast, nueva, irAvisos }: { b: Busqueda; items: Item[]; setItems: (i: Item[]) => void; toast: (s: string) => void; nueva: () => void; irAvisos: () => void }) {
  const r: Resultado = b.res;
  const p = r.producto;
  const [ocupado, setOcupado] = useState('');
  const precios = r.tiendas.map((t) => t.precio).filter((x): x is number => x != null);
  const min = precios.length ? Math.min(...precios) : null;

  async function seguir(t: Tienda) {
    const ya = items.find((i) => i.url === t.url);
    if (ya) { irAvisos(); return; }
    setOcupado(t.url);
    try {
      const nombre = t.gs ? t.titulo || p.nombre : (p.marca && !t.titulo.toLowerCase().includes(p.marca.toLowerCase()) ? p.marca + ' · ' : '') + (t.titulo || p.nombre);
      const res = await api.seguir({ url: t.url, nombre, tienda: t.tienda, precio: t.precio, moneda: t.moneda, imagen: t.imagen || p.imagen || undefined, gs: t.gs });
      setItems(res.items);
      const st = await estadoAvisos();
      toast(st === 'activos' ? '🔔 Te aviso cuando baje de precio' : '🔔 Guardado. Activa los avisos en «Mis avisos»');
    } catch (e: any) { toast('⚠️ ' + e.message); }
    finally { setOcupado(''); }
  }

  return (
    <section class="resultado">
      <button class="volver" onClick={nueva}>← Nueva búsqueda</button>
      <div class="prod">
        {b.foto ? <img src={b.foto} alt="Tu foto" /> : p.imagen ? <img src={p.imagen} alt="" referrerpolicy="no-referrer" /> : null}
        <div>
          {p.marca && <span class="marca">{p.marca}</span>}
          <h1>{p.nombre}</h1>
          {p.descripcion && <p>{p.descripcion}</p>}
          <div class="chips">
            {p.color && <span class="chip">🎨 {p.color}</span>}
            {!p.seguro && <span class="chip warn">🤔 Puede no ser exacto</span>}
            {min != null && <span class="chip good">Desde {eur(min)}</span>}
          </div>
        </div>
      </div>

      <h2 class="sec">Dónde lo venden <small>{r.tiendas.length ? `${r.tiendas.length} tiendas` : ''}</small></h2>
      {r.tiendas.length === 0 && <p class="muted">No he encontrado tiendas con enlace directo. Prueba con los buscadores de abajo o con otra foto más de cerca.</p>}
      <div class="tiendas">
        {r.tiendas.map((t) => {
          const sigo = items.some((i) => i.url === t.url);
          return (
            <article class={'tienda' + (t.precio != null && t.precio === min ? ' mejor' : '')} key={t.url}>
              <div class="t-top">
                <img class="fav" src={t.imagen || `https://www.google.com/s2/favicons?sz=64&domain=${dominio(t.url)}`} alt="" loading="lazy" referrerpolicy="no-referrer" />
                <div class="t-info">
                  <b>{t.tienda}</b>
                  <small>{t.titulo || dominio(t.url)}</small>
                </div>
                <div class="t-precio">
                  {eur(t.precio, t.moneda)}
                  {t.precio != null && t.precio === min && precios.length > 1 && <span class="mejor-tag">más barato</span>}
                </div>
              </div>
              {t.nota && <span class={'nota n-' + t.nota.replace(/\s+/g, '-')}>{t.nota}</span>}
              <div class="t-acc">
                <a class="btn ghost" href={t.url} target="_blank" rel="noopener">Ver en la tienda ↗</a>
                <button class={'btn ' + (sigo ? 'ok' : 'hot')} disabled={ocupado === t.url} onClick={() => seguir(t)}>
                  {ocupado === t.url ? 'Guardando…' : sigo ? '✓ Te aviso' : '🔔 Avísame si baja'}
                </button>
              </div>
            </article>
          );
        })}
      </div>

      <h2 class="sec">Buscar también en</h2>
      <div class="ext">
        {enlacesTiendas(r.busqueda || p.nombre).map((x) => <a key={x.n} href={x.u} target="_blank" rel="noopener">{x.n} ↗</a>)}
      </div>
      <p class="muted small">Los precios son los que aparecían al buscar; pueden cambiar. Comprueba siempre en la tienda antes de comprar.</p>
    </section>
  );
}

/* ───────────────────────── Mis avisos ───────────────────────── */
function Avisos({ items, setItems, toast, irBuscar }: { items: Item[]; setItems: (i: Item[]) => void; toast: (s: string) => void; irBuscar: () => void }) {
  const [estado, setEstado] = useState<EstadoAvisos>('cargando');
  const [ocupado, setOcupado] = useState('');
  const [manual, setManual] = useState('');
  const [editar, setEditar] = useState<string | null>(null);

  useEffect(() => {
    estadoAvisos().then(setEstado);
    // al abrir, mirar los precios que llevan casi un día sin revisar
    if (items.some((i) => Date.now() - i.ultima > 20 * 3600_000)) {
      setOcupado('todos');
      api.comprobar().then((r) => { setItems(r.items); if (r.bajadas.length) toast(`🔻 ¡${r.bajadas.length} ha${r.bajadas.length > 1 ? 'n' : ''} bajado!`); }).catch(() => {}).finally(() => setOcupado(''));
    }
  }, []);

  async function activar() {
    setEstado('cargando');
    const r = await activarAvisos();
    setEstado(await estadoAvisos());
    if (r) toast(r);
  }
  async function anadirEnlace(e: Event) {
    e.preventDefault();
    const m = manual.match(/https?:\/\/\S+/);
    if (!m) { toast('Pega un enlace a la ficha del producto'); return; }
    setOcupado('nuevo');
    try { const r = await api.seguir({ url: m[0] }); setItems(r.items); setManual(''); toast(r.item.precio != null ? `🔔 Guardado: ${eur(r.item.precio, r.item.moneda)}` : '🔔 Guardado (aún no he podido leer el precio)'); }
    catch (x: any) { toast('⚠️ ' + x.message); }
    finally { setOcupado(''); }
  }

  return (
    <section class="avisos">
      <h1 class="h1">Mis avisos</h1>
      <AvisoBanner estado={estado} activar={activar} toast={toast} desactivar={async () => { await desactivarAvisos(); setEstado(await estadoAvisos()); }} />

      <form class="link-form small-form" onSubmit={anadirEnlace}>
        <input type="text" inputMode="url" value={manual} onInput={(e) => setManual((e.target as HTMLInputElement).value)} placeholder="Pega el enlace de un producto para vigilarlo" aria-label="Enlace del producto" />
        <button class="btn" disabled={!manual.trim() || ocupado === 'nuevo'}>{ocupado === 'nuevo' ? '…' : '＋'}</button>
      </form>

      {items.length === 0 ? (
        <div class="vacio">
          <p class="big">🛍️</p>
          <p>Aún no vigilas nada.</p>
          <p class="muted">Busca un producto y pulsa <b>«🔔 Avísame si baja»</b> en la tienda que quieras.</p>
          <button class="btn hot" onClick={irBuscar}>📷 Buscar un producto</button>
        </div>
      ) : (
        <>
          <div class="av-head">
            <span class="muted small">{ocupado === 'todos' ? '⏳ Mirando precios…' : `Reviso los precios cada día por la mañana`}</span>
            <button class="link" disabled={!!ocupado} onClick={async () => { setOcupado('todos'); try { const r = await api.comprobar(); setItems(r.items); toast(r.bajadas.length ? `🔻 ¡${r.bajadas.length} con bajada!` : 'Sin cambios de precio'); } catch (e: any) { toast('⚠️ ' + e.message); } finally { setOcupado(''); } }}>↻ Mirar ahora</button>
          </div>
          <div class="items">
            {items.map((it) => (
              <ItemCard key={it.id} it={it} ocupado={ocupado === it.id || ocupado === 'todos'} editando={editar === it.id}
                onEditar={() => setEditar(editar === it.id ? null : it.id)}
                onObjetivo={async (v) => { try { setItems((await api.objetivo(it.id, v)).items); setEditar(null); toast(v ? `Te aviso solo si baja de ${eur(v, it.moneda)}` : 'Te aviso con cualquier bajada'); } catch (e: any) { toast('⚠️ ' + e.message); } }}
                onComprobar={async () => { setOcupado(it.id); try { const r = await api.comprobar(it.id); setItems(r.items); const n = r.items.find((x) => x.id === it.id); toast(r.bajadas.length ? '🔻 ¡Ha bajado!' : n?.error ? '⚠️ ' + n.error : `Precio: ${eur(n?.precio ?? null, it.moneda)}`); } catch (e: any) { toast('⚠️ ' + e.message); } finally { setOcupado(''); } }}
                onQuitar={async () => { if (!confirm(`¿Dejar de vigilar «${it.nombre}»?`)) return; try { setItems((await api.quitar(it.id)).items); } catch (e: any) { toast('⚠️ ' + e.message); } }}
              />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function AvisoBanner({ estado, activar, desactivar, toast }: { estado: EstadoAvisos; activar: () => void; desactivar: () => void; toast: (s: string) => void }) {
  if (estado === 'cargando') return <div class="banner">⏳ Comprobando avisos…</div>;
  if (estado === 'activos') {
    return (
      <div class="banner ok">
        <span>✅ <b>Avisos activados</b> en este móvil.</span>
        <span class="b-acc">
          <button class="link" onClick={async () => { try { const r = await api.probar(); toast(r.resultado === 'ok' ? 'Aviso de prueba enviado 📨' : 'No se pudo enviar. Vuelve a activar los avisos.'); } catch (e: any) { toast('⚠️ ' + e.message); } }}>Probar</button>
          <button class="link" onClick={desactivar}>Quitar</button>
        </span>
      </div>
    );
  }
  if (estado === 'instalar-ios') {
    return (
      <div class="banner warn">
        <p>📲 <b>En iPhone, los avisos solo llegan con la app instalada.</b></p>
        <p class="small">Safari → botón Compartir ⬆️ → «Añadir a pantalla de inicio». Después ábrela desde el icono y activa los avisos aquí.</p>
      </div>
    );
  }
  if (estado === 'bloqueados') return <div class="banner warn">🔕 Has bloqueado las notificaciones. Actívalas en los ajustes del navegador para esta web y vuelve aquí.</div>;
  if (estado === 'no-soportado') return <div class="banner warn">Este navegador no admite avisos. Prueba con Chrome (Android) o instalando la app en iPhone.</div>;
  return (
    <div class="banner hot">
      <p><b>🔔 Activa los avisos</b> para enterarte al momento cuando algo baje.</p>
      <button class="btn" onClick={activar}>Activar avisos</button>
    </div>
  );
}

function ItemCard({ it, ocupado, editando, onEditar, onObjetivo, onComprobar, onQuitar }: {
  it: Item; ocupado: boolean; editando: boolean; onEditar: () => void; onObjetivo: (v: number | null) => void; onComprobar: () => void; onQuitar: () => void;
}) {
  const [obj, setObj] = useState(it.objetivo != null ? String(it.objetivo) : '');
  const dif = it.precio != null && it.inicial != null ? it.precio - it.inicial : 0;
  const pct = it.inicial ? Math.round((dif / it.inicial) * 100) : 0;
  return (
    <article class={'item' + (dif < 0 ? ' bajo' : '')}>
      <div class="i-top">
        {it.imagen ? <img class="i-img" src={it.imagen} alt="" loading="lazy" referrerpolicy="no-referrer" onError={(e) => ((e.target as HTMLImageElement).style.visibility = 'hidden')} /> : <div class="i-img ph">🛍️</div>}
        <div class="i-info">
          <small class="i-tienda">{it.tienda}</small>
          <b class="i-nombre">{it.nombre}</b>
          <div class="i-precio">
            <span class="ahora">{eur(it.precio, it.moneda)}</span>
            {dif < 0 && <span class="baja">▼ {eur(-dif, it.moneda)} ({pct}%)</span>}
            {dif > 0 && <span class="sube">▲ {eur(dif, it.moneda)}</span>}
          </div>
          {dif !== 0 && <small class="muted">Cuando lo guardaste: {eur(it.inicial, it.moneda)}</small>}
        </div>
      </div>
      {it.historial.length > 1 && <Grafica h={it.historial} m={it.moneda} />}
      <div class="i-meta">
        <span>🕒 {ocupado ? 'mirando…' : hace(it.ultima)}</span>
        {it.minimo != null && it.historial.length > 1 && <span>Mínimo: {eur(it.minimo, it.moneda)}</span>}
        <button class="link" onClick={onEditar}>🎯 {it.objetivo != null ? `Avisar si < ${eur(it.objetivo, it.moneda)}` : 'Cualquier bajada'}</button>
      </div>
      {it.error && <p class="i-err">⚠️ {it.error}</p>}
      {editando && (
        <form class="objetivo" onSubmit={(e) => { e.preventDefault(); onObjetivo(obj.trim() ? parseFloat(obj.replace(',', '.')) || null : null); }}>
          <label>Avísame solo si baja de
            <input type="text" inputMode="decimal" value={obj} placeholder={it.precio ? String(Math.floor(it.precio * 0.8)) : '50'} onInput={(e) => setObj((e.target as HTMLInputElement).value)} /> €
          </label>
          <div class="o-acc">
            <button type="button" class="link" onClick={() => onObjetivo(null)}>Con cualquier bajada</button>
            <button class="btn">Guardar</button>
          </div>
        </form>
      )}
      <div class="i-acc">
        <a class="btn ghost" href={it.url} target="_blank" rel="noopener">Ver ↗</a>
        <button class="btn ghost" disabled={ocupado} onClick={onComprobar}>↻ Comprobar</button>
        <button class="btn ghost danger" onClick={onQuitar} aria-label="Dejar de vigilar">🗑️</button>
      </div>
    </article>
  );
}

function Grafica({ h, m }: { h: [number, number][]; m: string }) {
  const pts = [...h, [Date.now(), h[h.length - 1][1]] as [number, number]];
  const W = 300, H = 54, t0 = pts[0][0], t1 = pts[pts.length - 1][0] || t0 + 1;
  const ps = pts.map((p) => p[1]), lo = Math.min(...ps), hi = Math.max(...ps);
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * W;
  const y = (v: number) => hi === lo ? H / 2 : 6 + (1 - (v - lo) / (hi - lo)) * (H - 12);
  let d = `M${x(pts[0][0]).toFixed(1)},${y(pts[0][1]).toFixed(1)}`;
  for (let i = 1; i < pts.length; i++) d += ` H${x(pts[i][0]).toFixed(1)} V${y(pts[i][1]).toFixed(1)}`;
  return (
    <div class="graf" aria-label={`Precio entre ${eur(lo, m)} y ${eur(hi, m)}`}>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none"><path d={d} /></svg>
      <span>{eur(hi, m)}</span><span>{eur(lo, m)}</span>
    </div>
  );
}

/* ───────────────────────── Info e instalar ───────────────────────── */
function Info({ cerrar }: { cerrar: () => void }) {
  return createPortal(
    <div class="sheet-wrap" onClick={(e) => e.target === e.currentTarget && cerrar()}>
      <section class="sheet" role="dialog" aria-modal="true" aria-label="Cómo funciona">
        <div class="grab" aria-hidden="true" />
        <h2>Cómo funciona</h2>
        <ol class="steps">
          <li><b>Haz una foto</b> a un bolso, unos zapatos o una prenda (o pega el enlace de una tienda).</li>
          <li>La IA reconoce el producto y <b>busca dónde lo venden</b> y a qué precio.</li>
          <li>Pulsa <b>«🔔 Avísame si baja»</b> en la tienda que quieras.</li>
          <li>Cada mañana miro el precio. <b>Si baja, te llega un aviso al móvil.</b></li>
        </ol>
        <h3>Consejos</h3>
        <ul class="tips">
          <li>Foto de cerca, con buena luz y que se vea el logo o algún detalle.</li>
          <li>En Android puedes <b>compartir</b> un producto desde la app de la tienda a «Avísame».</li>
          <li>Pon un <b>precio objetivo</b> 🎯 si solo te interesa por debajo de cierta cifra.</li>
          <li>Algunas tiendas no dejan leer su precio; si pasa, te lo indico en la tarjeta.</li>
        </ul>
        <InstallButton big />
        <button class="btn ghost full" onClick={cerrar}>Cerrar</button>
      </section>
    </div>, document.body,
  );
}

function InstallButton({ big = false }: { big?: boolean }) {
  const [ev, setEv] = useState<any>((window as any).__installPrompt ?? null);
  const [help, setHelp] = useState(false);
  const [done, setDone] = useState(standalone());
  useEffect(() => { const f = () => setEv((window as any).__installPrompt ?? null); addEventListener('installprompt-ready', f); return () => removeEventListener('installprompt-ready', f); }, []);
  if (done) return big ? <p class="muted">✅ Ya la tienes instalada.</p> : null;
  const ios = esIOS();
  const click = async () => {
    if (ev) { ev.prompt(); const r = await ev.userChoice.catch(() => null); (window as any).__installPrompt = null; setEv(null); if (r?.outcome === 'accepted') setDone(true); return; }
    setHelp(true);
  };
  return (
    <>
      <button class={big ? 'btn hot full' : 'install-btn'} onClick={click}>📲 {big ? 'Instalar en el móvil' : 'Instalar'}</button>
      {help && createPortal(
        <div class="sheet-wrap" onClick={(e) => e.target === e.currentTarget && setHelp(false)}>
          <section class="sheet" role="dialog" aria-modal="true" aria-label="Instalar la app">
            <div class="grab" aria-hidden="true" />
            <h2>📲 Instalar Avísame</h2>
            {ios ? (
              <ol class="steps">
                <li>Abre esta página en <b>Safari</b>.</li>
                <li>Pulsa el botón <b>Compartir</b> <span class="kbd">⬆️</span> (abajo en el iPhone, arriba en el iPad).</li>
                <li>Baja y elige <b>«Añadir a pantalla de inicio»</b>.</li>
                <li>Pulsa <b>Añadir</b> y ábrela desde el icono. Así podrás <b>recibir los avisos</b>.</li>
              </ol>
            ) : (
              <ol class="steps">
                <li>Abre esta página en <b>Chrome</b>.</li>
                <li>Pulsa el menú <b>⋮</b> (arriba a la derecha).</li>
                <li>Elige <b>«Instalar aplicación»</b> o <b>«Añadir a pantalla de inicio»</b>.</li>
                <li>Confirma con <b>Instalar</b>. ¡Listo!</li>
              </ol>
            )}
            <button class="btn full" onClick={() => setHelp(false)}>Entendido</button>
          </section>
        </div>, document.body,
      )}
    </>
  );
}
