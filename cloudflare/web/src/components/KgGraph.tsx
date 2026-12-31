import { Link } from 'react-router';
import { useAppRouter } from '../navigation';
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  Position,
  ReactFlow,
  type Edge,
  type Node as FlowNode,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from 'd3-force';
import { useMemo, useState } from 'react';

import { isEdgeFlowing } from '../cinema/edge-flow';
import {
  buildKgGraph,
  type KgEdgeKind,
  type KgGraphData,
  type KgNode,
} from '@/lib/graph/builder';
import {
  filterKgGraph,
  kgNeighbors,
  MEMORIES_ONLY_FILTERS,
  type KgFilters,
} from '@/lib/graph/kg-view';
import type { MemoryType } from '@/lib/memory/types';

interface KgGraphProps {
  data: KgGraphData;
  projectId: string;
}

interface SimulationNode extends SimulationNodeDatum {
  id: string;
  w: number;
  h: number;
  x: number;
  y: number;
}

interface SimulationLink extends SimulationLinkDatum<SimulationNode> {
  kind: KgEdgeKind;
}

const MEM_W = 220;
const MEM_H = 84;
const ENT_W = 132;
const ENT_H = 44;

const TYPE_ACCENT: Record<MemoryType, { accent: string; tint: string; ring: string; label: string }> = {
  user: { accent: '#60a5fa', tint: 'rgba(37, 99, 235, .14)', ring: 'rgba(96, 165, 250, .28)', label: 'USER' },
  feedback: { accent: '#fbbf24', tint: 'rgba(217, 119, 6, .14)', ring: 'rgba(251, 191, 36, .28)', label: 'FEEDBACK' },
  project: { accent: '#34d399', tint: 'rgba(5, 150, 105, .14)', ring: 'rgba(52, 211, 153, .28)', label: 'PROJECT' },
  reference: { accent: '#a78bfa', tint: 'rgba(124, 58, 237, .16)', ring: 'rgba(167, 139, 250, .3)', label: 'REFERENCE' },
  session: { accent: '#94a3b8', tint: 'rgba(75, 85, 99, .2)', ring: 'rgba(148, 163, 184, .25)', label: 'SESSION' },
};

const EDGE_STYLE: Record<KgEdgeKind, { stroke: string; width: number; opacity: number }> = {
  membership: { stroke: '#475569', width: 1.25, opacity: 0.55 },
  triple: { stroke: '#818cf8', width: 1.75, opacity: 0.8 },
  link: { stroke: '#fb923c', width: 2.5, opacity: 0.9 },
};

const EDGE_LABEL: Record<KgEdgeKind, string> = {
  membership: '所属',
  triple: 'トリプル',
  link: 'リンク',
};

interface GraphNodeData extends Record<string, unknown> {
  label: string;
  memoryType?: MemoryType;
  description?: string;
  tags?: string[];
  href?: string;
}

function asGraphData(data: Record<string, unknown>): GraphNodeData {
  return data as GraphNodeData;
}

function MemoryFlowNode({ data }: NodeProps<FlowNode>) {
  const node = asGraphData(data);
  const type = node.memoryType ?? 'reference';
  const accent = TYPE_ACCENT[type];
  return (
    <div style={{ color: '#e2e8f0', fontSize: 12 }}>
      <Handle type="target" position={Position.Left} style={{ opacity: 0 }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <i className="kg-crystal" style={{ color: accent.accent }} aria-hidden="true" />
        <strong style={{ color: accent.accent, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{node.label}</strong>
        {node.href ? <Link to={node.href} onClick={(event) => event.stopPropagation()} aria-label={'Open ' + node.label}>↗</Link> : null}
      </div>
      <small style={{ color: '#94a3b8', letterSpacing: '.06em' }}>{accent.label}</small>
      {node.description ? <div style={{ marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{node.description}</div> : null}
      <Handle type="source" position={Position.Right} style={{ opacity: 0 }} />
    </div>
  );
}

function EntityFlowNode({ data }: NodeProps<FlowNode>) {
  const node = asGraphData(data);
  return (
    <div style={{ color: '#cbd5e1', fontSize: 12, textAlign: 'center' }}>
      <Handle type="target" position={Position.Left} style={{ opacity: 0 }} />
      <strong>{node.label}</strong>
      <Handle type="source" position={Position.Right} style={{ opacity: 0 }} />
    </div>
  );
}

const nodeTypes = { memory: MemoryFlowNode, entity: EntityFlowNode };

function computePositions(graph: ReturnType<typeof buildKgGraph>): Map<string, { x: number; y: number }> {
  const simNodes: SimulationNode[] = graph.nodes.map((node, index) => ({
    id: node.id,
    w: node.kind === 'memory' ? MEM_W : ENT_W,
    h: node.kind === 'memory' ? MEM_H : ENT_H,
    x: (index % 5) * 260 - 520,
    y: Math.floor(index / 5) * 130 - 260,
  }));
  const simLinks: SimulationLink[] = graph.edges.map((edge) => ({
    source: edge.source,
    target: edge.target,
    kind: edge.kind,
  }));
  const simulation = forceSimulation(simNodes)
    .force('charge', forceManyBody<SimulationNode>().strength(-520))
    .force(
      'link',
      forceLink<SimulationNode, SimulationLink>(simLinks)
        .id((node) => node.id)
        .distance((link) => link.kind === 'membership' ? 70 : link.kind === 'triple' ? 120 : 165)
        .strength(0.75),
    )
    .force('collide', forceCollide<SimulationNode>().radius((node) => Math.hypot(node.w, node.h) / 2 + 10).iterations(2))
    .force('x', forceX<SimulationNode>(0).strength(0.045))
    .force('y', forceY<SimulationNode>(0).strength(0.07))
    .stop();
  for (let index = 0; index < 340; index += 1) simulation.tick();
  return new Map(simNodes.map((node) => [node.id, { x: node.x, y: node.y }]));
}

function withoutOrphans(graph: ReturnType<typeof buildKgGraph>) {
  const connected = new Set<string>();
  for (const edge of graph.edges) {
    connected.add(edge.source);
    connected.add(edge.target);
  }
  return {
    nodes: graph.nodes.filter((node) => node.kind === 'memory' || connected.has(node.id)),
    edges: graph.edges,
  };
}

function allTags(graph: ReturnType<typeof buildKgGraph>): string[] {
  return [...new Set(graph.nodes.flatMap((node) => (
    node.kind === 'memory' ? (node.data as { tags: string[] }).tags : []
  )))].sort();
}

function nodeStyle(node: KgNode, neighbors: Set<string> | null) {
  const focused = !neighbors || neighbors.has(node.id);
  if (node.kind === 'entity') {
    return {
      width: ENT_W,
      minHeight: ENT_H,
      borderRadius: 2,
      border: '1px solid rgba(148, 163, 184, .45)',
      background: 'rgba(15, 23, 42, .85)',
      opacity: focused ? 1 : 0.28,
    };
  }
  const type = (node.data as { memoryType?: MemoryType }).memoryType ?? 'reference';
  const accent = TYPE_ACCENT[type];
  return {
    width: MEM_W,
    minHeight: MEM_H,
    borderRadius: 2,
    border: '1px solid ' + accent.accent,
    borderLeftWidth: 4,
    boxShadow: '0 0 0 3px ' + accent.ring + ', 0 0 22px ' + accent.ring,
    background: accent.tint,
    opacity: focused ? 1 : 0.28,
  };
}

function nodeData(node: KgNode, projectId: string): GraphNodeData {
  return node.kind === 'memory'
    ? {
      ...(node.data as GraphNodeData),
      href: '/p/' + encodeURIComponent(projectId) + '/memories/' + encodeURIComponent(node.data.label),
    }
    : { ...node.data };
}

export function KgGraph({ data, projectId }: KgGraphProps) {
  const router = useAppRouter();
  const [mode, setMode] = useState<'kg' | 'memories'>('kg');
  const [tags, setTags] = useState<string[]>([]);
  const [focused, setFocused] = useState<string | null>(null);
  const [showMembership, setShowMembership] = useState(false);
  const graph = useMemo(() => buildKgGraph(data), [data]);
  const availableTags = useMemo(() => allTags(graph), [graph]);
  const filters = useMemo<KgFilters>(() => mode === 'memories'
    ? { ...MEMORIES_ONLY_FILTERS, tags }
    : { showMemory: true, showEntity: true, showMembership, showTriple: true, showLink: true, tags },
  [mode, showMembership, tags]);
  const displayed = useMemo(() => withoutOrphans(filterKgGraph(graph, filters)), [graph, filters]);
  const neighbors = useMemo(
    () => focused ? kgNeighbors(displayed, focused) : null,
    [displayed, focused],
  );
  const positions = useMemo(() => computePositions(displayed), [displayed]);
  const flowNodes: FlowNode[] = displayed.nodes.map((node) => ({
    id: node.id,
    position: positions.get(node.id) ?? { x: 0, y: 0 },
    data: nodeData(node, projectId),
    type: node.kind,
    style: nodeStyle(node, neighbors),
  }));
  const flowEdges: Edge[] = displayed.edges.map((edge) => {
    const style = EDGE_STYLE[edge.kind];
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      className: isEdgeFlowing(edge, displayed.edges.length, focused) ? 'kg-edge-flow' : undefined,
      label: edge.kind === 'triple' ? edge.label : EDGE_LABEL[edge.kind],
      style: { stroke: style.stroke, strokeWidth: style.width, opacity: style.opacity },
      labelStyle: { fontSize: 11, fill: '#94a3b8' },
    };
  });

  function toggleTag(tag: string) {
    setTags((current) => current.includes(tag)
      ? current.filter((item) => item !== tag)
      : [...current, tag]);
  }

  function handleNodeClick(nodeId: string) {
    setFocused((current) => current === nodeId ? null : nodeId);
  }

  function handleDoubleClick(nodeId: string) {
    const node = displayed.nodes.find((item) => item.id === nodeId);
    if (node?.kind === 'memory') {
      router.push('/p/' + encodeURIComponent(projectId) + '/memories/' + encodeURIComponent(node.data.label));
    }
  }

  return (
    <section>
      <div className="graph-toolbar">
        <div className="actions">
          <button type="button" onClick={() => setMode('kg')} aria-pressed={mode === 'kg'}>Knowledge graph</button>
          <button type="button" onClick={() => setMode('memories')} aria-pressed={mode === 'memories'}>Memories only</button>
          {mode === 'kg' ? <button type="button" onClick={() => setShowMembership((current) => !current)} aria-pressed={showMembership}>Memberships</button> : null}
        </div>
        {availableTags.length > 0 ? (
          <div className="tag-filters">
            <span>Tags:</span>
            {availableTags.map((tag) => (
              <button
                type="button"
                className={tags.includes(tag) ? 'tag selected' : 'tag'}
                aria-pressed={tags.includes(tag)}
                key={tag}
                onClick={() => toggleTag(tag)}
              >
                {tag}
              </button>
            ))}
            {tags.length > 0 ? <button type="button" onClick={() => setTags([])}>Clear tags</button> : null}
          </div>
        ) : null}
        {/* focusしたときに現れるとtoolbarが折り返してgraphが動き、ダブルクリックの2回目がnodeを外れるので、常に置く。 */}
        <button type="button" onClick={() => setFocused(null)} disabled={!focused}>Clear focus</button>
      </div>
      {displayed.nodes.some((node) => node.kind === 'memory') ? (
        <div className="kg-graph">
          <ReactFlow
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={nodeTypes}
            fitView
            fitViewOptions={{ padding: 0.22 }}
            minZoom={0.12}
            maxZoom={2.2}
            nodesDraggable={false}
            // dragできないnodeでは、ダブルクリックのzoomがeventを止め、onNodeDoubleClickが呼ばれない。
            zoomOnDoubleClick={false}
            proOptions={{ hideAttribution: true }}
            onNodeClick={(_event, node) => handleNodeClick(node.id)}
            onNodeDoubleClick={(_event, node) => handleDoubleClick(node.id)}
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#1e2638" />
            <Controls showInteractive={false} />
          </ReactFlow>
          <div className="graph-legend">
            <span><i className="legend-memory" />Memory</span>
            <span><i className="legend-entity" />Entity</span>
            <span><i className="legend-link" />Link</span>
          </div>
        </div>
      ) : <p>No memories yet. Save some via the MCP tools, then they will appear here.</p>}
    </section>
  );
}
