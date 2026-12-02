import { ReactFlowProvider } from '@xyflow/react';
import { App } from './App';

export function ViewerRoot() {
  return (
    <ReactFlowProvider>
      <App />
    </ReactFlowProvider>
  );
}
