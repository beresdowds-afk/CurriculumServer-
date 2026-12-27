import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { lockProductionApplicationIdentity } from '../../../src/services/domainRouter';
import CurriculumServerApp from './App';
import { FirebaseProvider } from '../../../src/components/FirebaseProvider';
import '../../../src/index.css';

// Standalone Curriculum Server production bootstrap.
// Never mounts or falls back to Curriculum Flow.
lockProductionApplicationIdentity('curriculum_server');

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <FirebaseProvider>
        <CurriculumServerApp />
      </FirebaseProvider>
    </StrictMode>
  );
}
