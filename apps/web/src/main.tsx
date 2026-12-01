import { createRoot } from 'react-dom/client';
import { App } from './app';
import './styles.css';
import { registerSW } from 'virtual:pwa-register';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing the React root element');
}

createRoot(container).render(<App />);
if (import.meta.env.PROD) registerSW({ immediate: true });
