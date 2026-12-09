import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles/global.css';
import { HealthView } from './features/health/HealthView';
import { captureHealthInvite } from './features/health/entry';
import { TriadMark } from './components/TriadMark';

const setupInvite = captureHealthInvite();

// Deliberately separate from the Director shell: no shared store, telemetry,
// linked accounts, Ask/Memory bundles, or third-party assets are loaded.
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <main className="mx-auto min-h-screen max-w-6xl px-4 py-6 sm:px-7 sm:py-9">
      <div className="mb-6 flex items-center gap-2 text-sm font-semibold tracking-widest">
        <TriadMark size={22} /> HIVEMIND
      </div>
      <HealthView setupInvite={setupInvite} />
    </main>
  </React.StrictMode>,
);
