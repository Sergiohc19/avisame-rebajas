import { render } from 'preact';
import '@fontsource-variable/outfit';
import '@fontsource-variable/bricolage-grotesque';
import './styles.css';
import { App } from './App';

// Botón de instalar (Android / Chrome): se guarda el aviso para usarlo cuando se pulse el botón
addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  (window as any).__installPrompt = e;
  dispatchEvent(new Event('installprompt-ready'));
});
addEventListener('appinstalled', () => { (window as any).__installPrompt = null; dispatchEvent(new Event('installprompt-ready')); });

if ('serviceWorker' in navigator && location.hostname !== '127.0.0.1' && location.hostname !== 'localhost') {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
render(<App />, document.getElementById('app')!);
