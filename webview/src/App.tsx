import { useCallback, useEffect, useRef, useState } from 'react';
import { useEdgesState, useNodesState, type OnNodeDrag } from '@xyflow/react';
import { isInsideVsCode, onSystemSnapshot, requestSystemSnapshot, saveLayout, showCurves } from './bridge/vscode';
import { Inspector } from './components/Inspector';
import { PowerFlowContext } from './components/PowerFlowContext';
import { SystemTree } from './components/SystemTree';
import { Toolbar } from './components/Toolbar';
import { TopologyView } from './components/TopologyView';
import { mockSystem } from './model/mockSystem';
import {
  detachRoutes,
  layoutFlow,
  orientFlowEdges,
  relayoutFlow,
  topologySignature,
  type SystemFlowEdge,
  type SystemFlowNode,
} from './model/flowModel';
import { elementKey } from './model/signalModel';
import type { CurveElement, PortSide, Selection, SnapshotLayout, SystemSnapshot } from './model/types';

// In VS Code the canvas starts blank until the host sends a system; the mock
// system only fills the canvas when the webview runs standalone (dev server).
const emptySystem: SystemSnapshot = {
  schemaVersion: 1,
  system: { id: 'empty', name: 'No system loaded', className: '' },
  components: [],
  connections: [],
  signals: [],
};
const initialSystem = isInsideVsCode() ? emptySystem : mockSystem;

export function App() {
  const [snapshot, setSnapshot] = useState<SystemSnapshot>(initialSystem);
  // The snapshot the canvas was laid out from. Analysis results arrive as new
  // snapshots of the same topology; re-running the layout for them would
  // rebuild every node and edge and drop unsaved drags and the selection.
  const [layoutSnapshot, setLayoutSnapshot] = useState<SystemSnapshot>(initialSystem);
  const [nodes, setNodes, onNodesChange] = useNodesState<SystemFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<SystemFlowEdge>([]);
  // Selected elements; the inspector shows the first one.
  const [selected, setSelected] = useState<CurveElement[]>([]);
  const selection: Selection = selected[0] ?? null;
  const [showPowerFlow, setShowPowerFlow] = useState(true);
  // Side panels: visibility and width (px), remembered per webview in localStorage.
  const [panels, setPanels] = useState<{
    treeOpen: boolean; treeWidth: number; inspectorOpen: boolean; inspectorWidth: number;
  }>(() => {
    const defaults = { treeOpen: true, treeWidth: 280, inspectorOpen: true, inspectorWidth: 300 };
    try {
      return { ...defaults, ...JSON.parse(window.localStorage.getItem('codesim.panels') ?? '{}') };
    } catch {
      return defaults;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem('codesim.panels', JSON.stringify(panels));
    } catch {
      // storage unavailable: the layout is just not remembered
    }
  }, [panels]);
  // Latest canvas state, read by the asynchronous layout callbacks.
  const nodesRef = useRef(nodes);
  const edgesRef = useRef(edges);
  useEffect(() => {
    nodesRef.current = nodes;
    edgesRef.current = edges;
  }, [nodes, edges]);

  // Layouts finish asynchronously; only the most recently requested one is applied.
  const layoutRequest = useRef(0);
  const applyLayout = useCallback((
    pending: Promise<{ nodes: SystemFlowNode[]; edges: SystemFlowEdge[] }>,
  ) => {
    const request = ++layoutRequest.current;
    pending
      .then((flow) => {
        if (request === layoutRequest.current) {
          setNodes(flow.nodes);
          setEdges(flow.edges);
        }
      })
      .catch((error: unknown) => {
        console.warn('CodeSim: topology re-layout failed.', error);
      });
  }, [setEdges, setNodes]);

  useEffect(() => {
    const unsubscribe = onSystemSnapshot((next, reason) => {
      setSnapshot(next);
      setLayoutSnapshot((current) => (
        reason !== 'load' && topologySignature(current) === topologySignature(next)
          ? current
          : next
      ));
    });
    requestSystemSnapshot();
    return unsubscribe;
  }, []);

  useEffect(() => {
    setSelected([]);
    applyLayout(layoutFlow(layoutSnapshot));
  }, [applyLayout, layoutSnapshot]);

  useEffect(() => {
    setEdges((currentEdges) => orientFlowEdges(nodes, currentEdges));
  }, [nodes, setEdges]);

  // Elements without a drawn symbol (the ground node) can only be selected in
  // the tree, so clearing the canvas selection leaves them alone.
  const selectOnCanvas = useCallback((elements: CurveElement[]) => {
    setSelected((current) => {
      if (elements.length > 0) {
        return elements;
      }
      const drawn = new Set([
        ...nodesRef.current.flatMap((node) => (
          node.data.selectAs && node.data.role !== 'ground' ? [elementKey(node.data.selectAs)] : [])),
        ...edgesRef.current.map((edge) => `connection:${edge.id}`),
      ]);
      return current.filter((element) => !drawn.has(elementKey(element)));
    });
  }, []);

  const selectInTree = (element: Selection, toggle = false) => {
    let next = element ? [element] : [];
    if (element && toggle) {
      const others = selected.filter((item) => elementKey(item) !== elementKey(element));
      next = others.length === selected.length ? [...selected, element] : others;
    }
    setSelected(next);
    // Mark the same elements on the canvas.
    const keys = new Set(next.map(elementKey));
    setNodes((current) => current.map((node) => {
      const marked = Boolean(node.data.selectAs && node.data.role !== 'ground'
        && keys.has(elementKey(node.data.selectAs)));
      return Boolean(node.selected) === marked ? node : { ...node, selected: marked };
    }));
    setEdges((current) => current.map((edge) => {
      const marked = edge.selectable !== false && keys.has(`connection:${edge.id}`);
      return Boolean(edge.selected) === marked ? edge : { ...edge, selected: marked };
    }));
  };

  const resetLayout = () => {
    applyLayout(layoutFlow(snapshot, { useSavedLayout: false }));
  };

  // While nodes move, their wires use the simple automatic route; on drop ELK
  // re-lays out the diagram, keeping the order the user chose.
  const onNodeDragStart: OnNodeDrag<SystemFlowNode> = (_event, _node, dragged) => {
    layoutRequest.current += 1;
    setEdges((current) => detachRoutes(current, new Set(dragged.map((item) => item.id))));
  };

  const onNodeDragStop: OnNodeDrag<SystemFlowNode> = (_event, node, dragged) => {
    const moved = new Map(dragged.map((item) => [item.id, item.position]));
    const current = nodesRef.current.map((item) => {
      const position = moved.get(item.id);
      return position ? { ...item, position } : item;
    });
    applyLayout(relayoutFlow(current, edgesRef.current, node.id));
  };

  const saveCurrentLayout = () => {
    const layout: SnapshotLayout = {
      version: 1,
      nodes: Object.fromEntries(
        nodes.map((node) => [node.id, {
          x: node.position.x,
          y: node.position.y,
          terminalSide: node.data.terminalSide,
        }]),
      ),
      edges: Object.fromEntries(
        edges.map((edge) => [edge.id, {
          waypoint: edge.data?.waypoint,
          points: edge.data?.points,
          // Only user-fixed sides; automatic ones follow from the route.
          sourceSide: edge.data?.sourceSideLocked ? edge.data.sourceSide : undefined,
          targetSide: edge.data?.targetSideLocked ? edge.data.targetSide : undefined,
        }]),
      ),
    };
    saveLayout(layout);
  };

  const changeConnectionPort = (
    connectionId: string,
    endpoint: 'source' | 'target',
    side?: PortSide,
  ) => {
    const connection = edges.find((edge) => edge.id === connectionId);
    const endpointId = endpoint === 'source' ? connection?.source : connection?.target;
    const updatedEdges = orientFlowEdges(nodes, edges.map((edge) => {
      if (edge.id !== connectionId) {
        return edge;
      }
      return {
        ...edge,
        data: {
          label: edge.data?.label ?? '',
          ...edge.data,
          [`${endpoint}Side`]: side,
          [`${endpoint}SideLocked`]: Boolean(side),
          // Redraw at once with the new side; the re-layout below routes it properly.
          points: undefined,
        },
      };
    }));
    setEdges(updatedEdges);
    applyLayout(relayoutFlow(nodes, updatedEdges, endpointId));

    const resolvedEdge = updatedEdges.find((edge) => edge.id === connectionId);
    const resolvedSide = endpoint === 'source'
      ? resolvedEdge?.data?.sourceSide
      : resolvedEdge?.data?.targetSide;
    if (resolvedSide && endpointId) {
      setNodes((currentNodes) => currentNodes.map((node) =>
        node.id === endpointId && node.data.component.kind !== 'bus'
          ? { ...node, data: { ...node.data, terminalSide: resolvedSide } }
          : node,
      ));
    }
  };

  const selectedEdge = selection?.kind === 'connection'
    ? edges.find((edge) => edge.id === selection.id)
    : undefined;

  return (
    <main className="app-shell">
      <Toolbar
        systemName={snapshot.system.name}
        onResetLayout={resetLayout}
        onSaveLayout={saveCurrentLayout}
        showSignalsButton
        view="topology"
        powerFlow={snapshot.powerFlow}
        showPowerFlow={showPowerFlow}
        onTogglePowerFlow={() => setShowPowerFlow((shown) => !shown)}
        treeOpen={panels.treeOpen}
        onToggleTree={() => setPanels((current) => ({ ...current, treeOpen: !current.treeOpen }))}
        inspectorOpen={panels.inspectorOpen}
        onToggleInspector={() => setPanels((current) => ({ ...current, inspectorOpen: !current.inspectorOpen }))}
      />

      <section
        className="workspace viewer-workspace"
        style={{ gridTemplateColumns: panels.treeOpen ? `${panels.treeWidth}px 4px minmax(0, 1fr)` : 'minmax(0, 1fr)' }}
      >
        {panels.treeOpen && (
          <>
            <SystemTree snapshot={snapshot} selected={selected} onSelect={selectInTree} />
            <div
              className="panel-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize the system panel"
              title="Drag to resize · double-click to reset"
              onDoubleClick={() => setPanels((current) => ({ ...current, treeWidth: 280 }))}
              onPointerDown={(event) => {
                event.preventDefault();
                const startX = event.clientX;
                const startWidth = panels.treeWidth;
                const move = (moveEvent: PointerEvent) => setPanels((current) => ({
                  ...current,
                  treeWidth: Math.round(Math.min(700, Math.max(160, startWidth + moveEvent.clientX - startX))),
                }));
                const stop = () => {
                  window.removeEventListener('pointermove', move);
                  window.removeEventListener('pointerup', stop);
                  document.body.classList.remove('panel-resizing');
                };
                window.addEventListener('pointermove', move);
                window.addEventListener('pointerup', stop);
                document.body.classList.add('panel-resizing');
              }}
            />
          </>
        )}
        <div className="topology-stage">
          <div className="topology-panel">
            <PowerFlowContext.Provider value={{ powerFlow: snapshot.powerFlow, visible: showPowerFlow }}>
              <TopologyView
                nodes={nodes}
                edges={edges}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onNodeDragStart={onNodeDragStart}
                onNodeDragStop={onNodeDragStop}
                onSelectionChange={selectOnCanvas}
                onPaneClick={() => setSelected([])}
                selected={selected}
                onShowCurves={(elements, mode) => showCurves({ elements, mode })}
              />
            </PowerFlowContext.Provider>
          </div>
          {panels.inspectorOpen && (
            <div className="inspector-dock" style={{ width: panels.inspectorWidth }}>
              <div
                className="inspector-resizer"
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize the inspector"
                title="Drag to resize · double-click to reset"
                onDoubleClick={() => setPanels((current) => ({ ...current, inspectorWidth: 300 }))}
                onPointerDown={(event) => {
                  event.preventDefault();
                  const startX = event.clientX;
                  const startWidth = panels.inspectorWidth;
                  const move = (moveEvent: PointerEvent) => setPanels((current) => ({
                    ...current,
                    inspectorWidth: Math.round(Math.min(800, Math.max(220, startWidth - (moveEvent.clientX - startX)))),
                  }));
                  const stop = () => {
                    window.removeEventListener('pointermove', move);
                    window.removeEventListener('pointerup', stop);
                    document.body.classList.remove('panel-resizing');
                  };
                  window.addEventListener('pointermove', move);
                  window.addEventListener('pointerup', stop);
                  document.body.classList.add('panel-resizing');
                }}
              />
              <Inspector
                snapshot={snapshot}
                selection={selection}
                connectionPorts={selectedEdge ? {
                  sourceSide: selectedEdge.data?.sourceSide,
                  targetSide: selectedEdge.data?.targetSide,
                  sourceAutomatic: !selectedEdge.data?.sourceSideLocked,
                  targetAutomatic: !selectedEdge.data?.targetSideLocked,
                } : undefined}
                onConnectionPortChange={changeConnectionPort}
              />
            </div>
          )}
        </div>
      </section>
    </main>
  );
}
