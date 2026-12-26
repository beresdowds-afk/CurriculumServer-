import React, { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { TeachersSuiteWorkspace } from '../../../src/components/TeachersSuiteWorkspace';
import '../../../src/index.css';

// Register Vite PWA service worker in browser contexts (static shell caching ONLY; private APIs excluded)
if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  void import('virtual:pwa-register')
    .then(({ registerSW }) => {
      registerSW({ immediate: true });
    })
    .catch(() => {
      // Safe fallback when running outside Vite PWA plugin context
    });
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <TeachersSuiteWorkspace />
    </StrictMode>
  );
}
