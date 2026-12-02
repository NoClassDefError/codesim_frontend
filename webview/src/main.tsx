import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import '@xyflow/react/dist/style.css';
import './styles.css';

// Each panel only downloads its own code.
const ViewerRoot = lazy(() => import('./ViewerRoot').then((module) => ({ default: module.ViewerRoot })));
const SignalsApp = lazy(() => import('./SignalsApp').then((module) => ({ default: module.SignalsApp })));

const isSignalsView =
  document.body.dataset.view === 'signals' ||
  new URLSearchParams(window.location.search).get('view') === 'signals';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Suspense fallback={null}>
      {isSignalsView ? <SignalsApp /> : <ViewerRoot />}
    </Suspense>
  </StrictMode>,
);
