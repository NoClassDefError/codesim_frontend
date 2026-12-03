import { useCallback } from 'react';
import {
  Background,
  Controls,
  MiniMap,
  Panel,
  ReactFlow,
  type OnEdgesChange,
  type OnNodeDrag,
  type OnNodesChange,
  type OnSelectionChangeParams,
} from '@xyflow/react';
import { elementKey } from '../model/signalModel';
import type { CurveElement, Selection } from '../model/types';
import type { SystemFlowEdge, SystemFlowNode } from '../model/flowModel';
import { RoutedEdge } from './RoutedEdge';
import { SystemNode } from './SystemNode';

const nodeTypes = { systemNode: SystemNode };
const edgeTypes = { routed: RoutedEdge };

interface Props {
  nodes: SystemFlowNode[];
  edges: SystemFlowEdge[];
  onNodesChange: OnNodesChange<SystemFlowNode>;
  onEdgesChange: OnEdgesChange<SystemFlowEdge>;
  /** Everything selected on the canvas, the element to inspect first. */
  onSelectionChange: (elements: CurveElement[]) => void;
  onPaneClick: () => void;
  /** Elements the curve buttons apply to. */
  selected: CurveElement[];
  onShowCurves: (elements: CurveElement[], mode: 'replace' | 'add') => void;
  onNodeDragStart?: OnNodeDrag<SystemFlowNode>;
  onNodeDragStop?: OnNodeDrag<SystemFlowNode>;
}

export function TopologyView({
  nodes,
  edges,
  onNodesChange,
  onEdgesChange,
  onSelectionChange,
  onPaneClick,
  selected,
  onShowCurves,
  onNodeDragStart,
  onNodeDragStop,
}: Props) {
  // Stable on purpose: React Flow calls a changed handler again with the old selection.
  const handleSelection = useCallback((
    { nodes: selectedNodes, edges: selectedEdges }: OnSelectionChangeParams<SystemFlowNode, SystemFlowEdge>,
  ) => {
    // Drawn elements may stand for something else (a load branch, the ground
    // node). Box selections sweep up ground symbols; those only count alone.
    const drawn = selectedNodes.filter((node) => node.data.role !== 'ground');
    const picked: Selection[] = [
      ...(drawn.length + selectedEdges.length > 0 ? drawn : selectedNodes)
        .map((node) => node.data.selectAs),
      ...selectedEdges.map((edge): Selection => ({ kind: 'connection', id: edge.id })),
    ];
    const elements = picked.filter((item): item is CurveElement => item !== null);
    onSelectionChange([...new Map(elements.map((item) => [elementKey(item), item])).values()]);
  }, [onSelectionChange]);

  return (
    <ReactFlow<SystemFlowNode, SystemFlowEdge>
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      onNodeDragStart={onNodeDragStart}
      onNodeDragStop={onNodeDragStop}
      onSelectionChange={handleSelection}
      onPaneClick={onPaneClick}
      onNodeDoubleClick={(_event, node) => {
        if (node.data.selectAs) {
          onShowCurves([node.data.selectAs], 'replace');
        }
      }}
      onEdgeDoubleClick={(_event, edge) => {
        if (edge.selectable !== false) {
          onShowCurves([{ kind: 'connection', id: edge.id }], 'replace');
        }
      }}
      zoomOnDoubleClick={false}
      nodesDraggable
      nodesConnectable={false}
      edgesReconnectable={false}
      deleteKeyCode={null}
      fitView
      minZoom={0.25}
      maxZoom={2}
    >
      <Background gap={24} size={1} />
      <Controls showInteractive={false} />
      <MiniMap pannable zoomable />
      {selected.length > 0 && (
        <Panel position="top-left" className="curve-actions">
          <span title="Ctrl+click selects several elements, Shift+drag selects an area">
            {selected.length} selected
          </span>
          <button
            type="button"
            onClick={() => onShowCurves(selected, 'replace')}
            title="Show the curves of the selected elements (or double-click one element)"
          >
            Show curves
          </button>
          <button
            type="button"
            onClick={() => onShowCurves(selected, 'add')}
            title="Add the curves of the selected elements to the ones shown"
          >
            Add curves
          </button>
        </Panel>
      )}
    </ReactFlow>
  );
}
