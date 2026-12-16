import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App.js';

// Browser-safe polyfills for Node APIs
if (typeof window !== 'undefined') {
  (window as any).global = window;
  if (!(window as any).Buffer) {
    (window as any).Buffer = {
      byteLength: (str: string) => new TextEncoder().encode(str).length,
    };
  }
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root element #root not found in document');
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>
);
