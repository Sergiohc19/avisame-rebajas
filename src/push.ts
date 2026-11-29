// Avisos al móvil (Web Push)
import { api } from './api';

export type EstadoAvisos = 'cargando' | 'activos' | 'apagados' | 'bloqueados' | 'instalar-ios' | 'no-soportado';

const ios = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (/macintosh/i.test(navigator.userAgent) && 'ontouchend' in document);
const standalone = () => matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone === true;

async function registro() {
  if (!('serviceWorker' in navigator)) return null;
  return (await navigator.serviceWorker.getRegistration()) || navigator.serviceWorker.register('/sw.js');
}

export async function estadoAvisos(): Promise<EstadoAvisos> {
  if (ios() && !standalone()) return 'instalar-ios';
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'no-soportado';
  if (Notification.permission === 'denied') return 'bloqueados';
  try {
    const reg = await registro();
    const sub = await reg?.pushManager.getSubscription();
    return sub && Notification.permission === 'granted' ? 'activos' : 'apagados';
  } catch { return 'apagados'; }
}

function claveBytes(b64: string) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** Pide permiso y suscribe el móvil. Devuelve un mensaje para mostrar (o '' si todo bien). */
export async function activarAvisos(): Promise<string> {
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return 'Sin permiso no puedo avisarte 😕';
    const reg = await registro();
    if (!reg) return 'Este navegador no admite avisos';
    await navigator.serviceWorker.ready;
    const { key } = await api.vapid();
    if (!key) return 'Los avisos aún no están listos en el servidor';
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: claveBytes(key) });
    await api.push(sub.toJSON());
    return '🔔 ¡Avisos activados!';
  } catch (e: any) {
    return '⚠️ No he podido activar los avisos: ' + (e?.message || e);
  }
}

export async function desactivarAvisos() {
  try {
    const reg = await registro();
    const sub = await reg?.pushManager.getSubscription();
    await sub?.unsubscribe();
    await api.push(null);
  } catch { /* */ }
}
