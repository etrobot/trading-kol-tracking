import { mkdir, readFile, rm, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { PipelineTemplateError } from '../../lib/errors.js';
import { writeFileAtomic } from '../../lib/fs/atomic.js';
import { validateImageBytes, type ImageInfo } from '../../lib/image/validate.js';
import type { JsonlLogger } from '../../lib/log/jsonl-logger.js';
import { execProcess } from '../../lib/process/exec.js';

export const FLOWCHART_NODE_CATEGORIES = [
  'ingest',
  'intel',
  'hypothesis',
  'backtest',
  'redteam',
  'human',
  'review',
] as const;

export type FlowchartNodeCategory = (typeof FLOWCHART_NODE_CATEGORIES)[number];

export const flowchartTelemetrySchema = z
  .object({
    label: z.string().trim().min(1).max(32),
    value: z.string().trim().min(1).max(40),
    tone: z.enum(['cyan', 'emerald', 'rose', 'amber']),
  })
  .strict();

export const flowchartNodeSchema = z
  .object({
    id: z
      .string()
      .trim()
      .regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/, 'node id must be alphanumeric/underscore/dash starting with a letter'),
    title: z.string().trim().min(2).max(48),
    subtitle: z.string().trim().min(2).max(80),
    module: z.string().trim().min(2).max(24),
    category: z.enum(FLOWCHART_NODE_CATEGORIES),
    metric: z.string().trim().min(1).max(32).optional(),
  })
  .strict();

export const flowchartEdgeSchema = z
  .object({
    from: z.string().trim().min(1),
    to: z.string().trim().min(1),
    label: z.string().trim().min(1).max(36).optional(),
    style: z.enum(['normal', 'reject', 'gate']),
  })
  .strict();

export const flowchartSpecSchema = z
  .object({
    title: z.string().trim().min(4).max(72),
    subtitle: z.string().trim().min(4).max(110),
    badge: z.string().trim().min(2).max(36),
    telemetry: z.array(flowchartTelemetrySchema).min(2).max(4),
    nodes: z.array(flowchartNodeSchema).min(5).max(9),
    edges: z.array(flowchartEdgeSchema).min(4).max(18),
    complianceFooter: z.string().trim().min(6).max(120),
  })
  .strict();

export type FlowchartTelemetry = z.infer<typeof flowchartTelemetrySchema>;
export type FlowchartNode = z.infer<typeof flowchartNodeSchema>;
export type FlowchartEdge = z.infer<typeof flowchartEdgeSchema>;
export type FlowchartSpec = z.infer<typeof flowchartSpecSchema>;

export interface RenderedFlowchart {
  mermaid: string;
  svg: string;
  mermaidPath: string;
  svgPath: string;
  png?: ImageInfo & { path: string };
}

export interface RenderFlowchartOptions {
  spec: FlowchartSpec;
  mermaidOutPath: string;
  svgOutPath: string;
  pngOutPath?: string;
  renderPng: boolean;
  sipsBinary?: string;
  timeoutMs?: number;
  stage: string;
  logger: JsonlLogger;
  signal?: AbortSignal;
  exec?: typeof execProcess;
}

interface PaletteStyle {
  accent: string;
  softFill: string;
  badgeFill: string;
  badgeText: string;
  mermaidFill: string;
  mermaidStroke: string;
}

const CATEGORY_PALETTE: Record<FlowchartNodeCategory, PaletteStyle> = {
  ingest: {
    accent: '#38BDF8',
    softFill: '#0C2438',
    badgeFill: '#0EA5E9',
    badgeText: '#E0F2FE',
    mermaidFill: '#0c2438',
    mermaidStroke: '#38bdf8',
  },
  intel: {
    accent: '#818CF8',
    softFill: '#1B1E42',
    badgeFill: '#6366F1',
    badgeText: '#E0E7FF',
    mermaidFill: '#1b1e42',
    mermaidStroke: '#818cf8',
  },
  hypothesis: {
    accent: '#C084FC',
    softFill: '#291744',
    badgeFill: '#9333EA',
    badgeText: '#F3E8FF',
    mermaidFill: '#291744',
    mermaidStroke: '#c084fc',
  },
  backtest: {
    accent: '#60A5FA',
    softFill: '#122546',
    badgeFill: '#2563EB',
    badgeText: '#DBEAFE',
    mermaidFill: '#122546',
    mermaidStroke: '#60a5fa',
  },
  redteam: {
    accent: '#FB7185',
    softFill: '#3B1221',
    badgeFill: '#E11D48',
    badgeText: '#FFE4E6',
    mermaidFill: '#3b1221',
    mermaidStroke: '#fb7185',
  },
  human: {
    accent: '#34D399',
    softFill: '#0B3127',
    badgeFill: '#059669',
    badgeText: '#D1FAE5',
    mermaidFill: '#0b3127',
    mermaidStroke: '#34d399',
  },
  review: {
    accent: '#2DD4BF',
    softFill: '#0D2F33',
    badgeFill: '#0D9488',
    badgeText: '#CCFBF1',
    mermaidFill: '#0d2f33',
    mermaidStroke: '#2dd4bf',
  },
};

const TONE_COLORS: Record<FlowchartTelemetry['tone'], { border: string; value: string; dot: string }> = {
  cyan: { border: '#38BDF8', value: '#7DD3FC', dot: '#38BDF8' },
  emerald: { border: '#34D399', value: '#6EE7B7', dot: '#10B981' },
  rose: { border: '#FB7185', value: '#FDA4AF', dot: '#F43F5E' },
  amber: { border: '#FBBF24', value: '#FDE68A', dot: '#F59E0B' },
};

/** Validates graph integrity and ensures red-team and human-sovereignty gates exist. */
export function validateFlowchartSpec(spec: FlowchartSpec, context: Record<string, unknown> = {}): FlowchartSpec {
  const nodeIds = new Set<string>();
  const duplicateIds: string[] = [];
  for (const node of spec.nodes) {
    if (nodeIds.has(node.id)) duplicateIds.push(node.id);
    nodeIds.add(node.id);
  }
  if (duplicateIds.length > 0) {
    throw new PipelineTemplateError(
      'XTRADER_FLOWCHART_INVALID',
      `Flowchart contains duplicate node IDs: ${duplicateIds.join(', ')}.`,
      { ...context, duplicateIds },
    );
  }

  const missingEndpoints: string[] = [];
  for (const edge of spec.edges) {
    if (!nodeIds.has(edge.from)) missingEndpoints.push(edge.from);
    if (!nodeIds.has(edge.to)) missingEndpoints.push(edge.to);
  }
  if (missingEndpoints.length > 0) {
    throw new PipelineTemplateError(
      'XTRADER_FLOWCHART_INVALID',
      `Flowchart edges reference unknown node ID(s): ${[...new Set(missingEndpoints)].join(', ')}.`,
      { ...context, missingEndpoints: [...new Set(missingEndpoints)] },
    );
  }

  const hasRedTeam = spec.nodes.some((node) => node.category === 'redteam');
  const hasHumanGate = spec.nodes.some((node) => node.category === 'human');
  if (!hasRedTeam || !hasHumanGate) {
    throw new PipelineTemplateError(
      'XTRADER_FLOWCHART_INVALID',
      'Flowchart must include both a redteam verification node and a human CIO decision gate.',
      { ...context, hasRedTeam, hasHumanGate },
    );
  }

  return spec;
}

function escapeMermaidText(value: string): string {
  return value.replaceAll('"', "'").replace(/[\r\n]+/g, ' ').trim();
}

/** Builds a dark-styled Mermaid flowchart matching the structured DAG specification. */
export function buildMermaidFlowchart(spec: FlowchartSpec): string {
  validateFlowchartSpec(spec);

  const lines: string[] = [
    'flowchart TD',
    `  %% ${escapeMermaidText(spec.title)}`,
  ];

  for (const node of spec.nodes) {
    const metricPart = node.metric ? ` | ${escapeMermaidText(node.metric)}` : '';
    const label = `[${escapeMermaidText(node.module)}] ${escapeMermaidText(node.title)} — ${escapeMermaidText(node.subtitle)}${metricPart}`;
    if (node.category === 'human') {
      lines.push(`  ${node.id}(["${label}"]):::${node.category}`);
    } else if (node.category === 'redteam') {
      lines.push(`  ${node.id}{{"${label}"}}:::${node.category}`);
    } else {
      lines.push(`  ${node.id}["${label}"]:::${node.category}`);
    }
  }

  lines.push('');

  for (const edge of spec.edges) {
    const cleanLabel = edge.label ? escapeMermaidText(edge.label) : '';
    if (edge.style === 'reject') {
      lines.push(cleanLabel ? `  ${edge.from} -. "${cleanLabel}" .-> ${edge.to}` : `  ${edge.from} -.-> ${edge.to}`);
    } else if (edge.style === 'gate') {
      lines.push(cleanLabel ? `  ${edge.from} == "${cleanLabel}" ==> ${edge.to}` : `  ${edge.from} ==> ${edge.to}`);
    } else {
      lines.push(cleanLabel ? `  ${edge.from} -- "${cleanLabel}" --> ${edge.to}` : `  ${edge.from} --> ${edge.to}`);
    }
  }

  lines.push('');
  for (const category of FLOWCHART_NODE_CATEGORIES) {
    const palette = CATEGORY_PALETTE[category];
    lines.push(
      `  classDef ${category} fill:${palette.mermaidFill},stroke:${palette.mermaidStroke},stroke-width:2px,color:#f8fafc;`,
    );
  }

  return `${lines.join('\n')}\n`;
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function visualUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 2 : 1;
  }
  return units;
}

function wrapText(rawText: string, maxUnits: number, maxLines: number): string[] {
  const clean = rawText.trim().replace(/\s+/g, ' ');
  if (visualUnits(clean) <= maxUnits) return [clean];

  const hasSpaces = clean.includes(' ');
  const tokens = hasSpaces ? clean.split(' ') : Array.from(clean);
  const sep = hasSpaces ? ' ' : '';

  const lines: string[] = [];
  let current = '';
  for (const token of tokens) {
    const candidate = current === '' ? token : `${current}${sep}${token}`;
    if (visualUnits(candidate) <= maxUnits || current === '') {
      current = candidate;
    } else {
      lines.push(current);
      current = token;
      if (lines.length === maxLines - 1) break;
    }
  }
  if (current !== '') lines.push(current);

  if (lines.length > maxLines) {
    return lines.slice(0, maxLines);
  }
  const lastIdx = lines.length - 1;
  if (lastIdx >= 0 && visualUnits(lines[lastIdx]!) > maxUnits + 2) {
    let clipped = '';
    for (const ch of lines[lastIdx]!) {
      if (visualUnits(clipped + ch) > maxUnits - 1) break;
      clipped += ch;
    }
    lines[lastIdx] = `${clipped}…`;
  }
  return lines;
}

interface NodeLayout {
  node: FlowchartNode;
  index: number;
  row: number;
  col: number;
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
}

function renderArrowhead(tipX: number, tipY: number, fromX: number, fromY: number, color: string, size = 11): string {
  const angle = Math.atan2(tipY - fromY, tipX - fromX);
  const leftX = tipX - size * Math.cos(angle - Math.PI / 6);
  const leftY = tipY - size * Math.sin(angle - Math.PI / 6);
  const rightX = tipX - size * Math.cos(angle + Math.PI / 6);
  const rightY = tipY - size * Math.sin(angle + Math.PI / 6);
  return `<polygon points="${tipX.toFixed(1)},${tipY.toFixed(1)} ${leftX.toFixed(1)},${leftY.toFixed(1)} ${rightX.toFixed(1)},${rightY.toFixed(1)}" fill="${color}"/>`;
}

function renderLabelPill(cx: number, cy: number, label: string, stroke: string, textColor: string): string {
  const clean = label.trim();
  if (!clean) return '';
  const width = Math.min(240, Math.max(72, Math.round(visualUnits(clean) * 6.8 + 22)));
  const height = 26;
  const x = cx - width / 2;
  const y = cy - height / 2;
  return (
    `<g>` +
    `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${width}" height="${height}" rx="13" fill="#071022" fill-opacity="0.96" stroke="${stroke}" stroke-width="1.3"/>` +
    `<text x="${cx.toFixed(1)}" y="${(cy + 4.2).toFixed(1)}" text-anchor="middle" font-family="PingFang SC, Lantinghei SC, Avenir Next, sans-serif" font-size="12" font-weight="700" fill="${textColor}">${escapeXml(clean)}</text>` +
    `</g>`
  );
}

/**
 * Renders a dark Bloomberg Terminal + Space Mission Control style vector SVG
 * flowchart using serpentine row layout and dedicated red-team feedback routing.
 */
export function buildMissionControlFlowchartSvg(spec: FlowchartSpec): string {
  validateFlowchartSpec(spec);

  const width = 1600;
  const cols = 3;
  const marginX = 78;
  const cardW = 404;
  const cardH = 156;
  const gapX = 116;
  const gapY = 104;
  const headerHeight = 196;
  const topStartY = headerHeight + 34;

  const rowCount = Math.ceil(spec.nodes.length / cols);
  const nodesBottomY = topStartY + rowCount * cardH + Math.max(0, rowCount - 1) * gapY;
  const rejectEdges = spec.edges.filter((edge) => edge.style === 'reject');
  const feedbackBusHeight = rejectEdges.length > 0 ? 78 + (rejectEdges.length - 1) * 34 : 24;
  const footerHeight = 84;
  const height = nodesBottomY + feedbackBusHeight + footerHeight + 26;

  // Serpentine layout: even rows left-to-right, odd rows right-to-left for clean sequential flow.
  const layouts: NodeLayout[] = spec.nodes.map((node, index) => {
    const row = Math.floor(index / cols);
    const posInRow = index % cols;
    const col = row % 2 === 0 ? posInRow : cols - 1 - posInRow;
    const x = marginX + col * (cardW + gapX);
    const y = topStartY + row * (cardH + gapY);
    return {
      node,
      index,
      row,
      col,
      x,
      y,
      w: cardW,
      h: cardH,
      cx: x + cardW / 2,
      cy: y + cardH / 2,
    };
  });
  const byId = new Map(layouts.map((layout) => [layout.node.id, layout]));

  // Subtle background mission-control grid lines.
  const gridLines: string[] = [];
  for (let gx = 40; gx < width; gx += 40) {
    gridLines.push(`<line x1="${gx}" y1="0" x2="${gx}" y2="${height}" stroke="#38BDF8" stroke-opacity="0.045" stroke-width="1"/>`);
  }
  for (let gy = 40; gy < height; gy += 40) {
    gridLines.push(`<line x1="0" y1="${gy}" x2="${width}" y2="${gy}" stroke="#38BDF8" stroke-opacity="0.045" stroke-width="1"/>`);
  }

  // Telemetry KPI pills in header right.
  const kpiGap = 14;
  const kpiW = spec.telemetry.length >= 4 ? 172 : 204;
  const totalKpiW = spec.telemetry.length * kpiW + (spec.telemetry.length - 1) * kpiGap;
  const kpiStartX = width - marginX - totalKpiW;
  const telemetrySvg = spec.telemetry
    .map((item, idx) => {
      const tone = TONE_COLORS[item.tone];
      const kx = kpiStartX + idx * (kpiW + kpiGap);
      const ky = 52;
      return (
        `<g>` +
        `<rect x="${kx}" y="${ky}" width="${kpiW}" height="82" rx="14" fill="#0B152B" fill-opacity="0.92" stroke="${tone.border}" stroke-opacity="0.48" stroke-width="1.4"/>` +
        `<circle cx="${kx + 18}" cy="${ky + 24}" r="4.5" fill="${tone.dot}"/>` +
        `<text x="${kx + 30}" y="${ky + 29}" font-family="PingFang SC, Lantinghei SC, Avenir Next, sans-serif" font-size="13" font-weight="600" fill="#94A3B8">${escapeXml(item.label)}</text>` +
        `<text x="${kx + 16}" y="${ky + 63}" font-family="PingFang SC, Lantinghei SC, Avenir Next, sans-serif" font-size="21" font-weight="800" fill="${tone.value}">${escapeXml(item.value)}</text>` +
        `</g>`
      );
    })
    .join('\n');

  // Edges (rendered before cards or with clean anchors).
  let rejectLane = 0;
  const edgesSvg: string[] = [];
  const edgeLabelsSvg: string[] = [];

  for (const edge of spec.edges) {
    const src = byId.get(edge.from);
    const dst = byId.get(edge.to);
    if (!src || !dst) continue;

    const stroke = edge.style === 'reject' ? '#FB7185' : edge.style === 'gate' ? '#34D399' : '#38BDF8';
    const labelColor = edge.style === 'reject' ? '#FECDD3' : edge.style === 'gate' ? '#A7F3D0' : '#BAE6FD';
    const strokeWidth = edge.style === 'gate' ? 3.4 : 2.6;
    const dashAttr = edge.style === 'reject' ? ' stroke-dasharray="10 7"' : '';

    if (edge.style === 'reject') {
      // Dedicated crimson feedback bus routed along bottom + outer margin so it never crosses cards.
      const busY = nodesBottomY + 42 + rejectLane * 34;
      const laneOffset = rejectLane * 14;
      rejectLane += 1;
      const sx = src.cx;
      const sy = src.y + src.h;

      if (dst.row === src.row) {
        const dx = dst.cx;
        const dy = dst.y + dst.h;
        const pathD = `M ${sx} ${sy + 2} L ${sx} ${busY} L ${dx} ${busY} L ${dx} ${dy + 8}`;
        edgesSvg.push(
          `<path d="${pathD}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}"${dashAttr} stroke-linejoin="round"/>`,
        );
        edgesSvg.push(renderArrowhead(dx, dy + 2, dx, busY, stroke, 12));
        if (edge.label) {
          edgeLabelsSvg.push(renderLabelPill((sx + dx) / 2, busY, edge.label, stroke, labelColor));
        }
      } else if (dst.col === cols - 1) {
        const gutterX = width - 34 - laneOffset;
        const targetX = dst.x + dst.w;
        const targetY = dst.cy;
        const pathD = `M ${sx} ${sy + 2} L ${sx} ${busY} L ${gutterX} ${busY} L ${gutterX} ${targetY} L ${targetX + 10} ${targetY}`;
        edgesSvg.push(
          `<path d="${pathD}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}"${dashAttr} stroke-linejoin="round"/>`,
        );
        edgesSvg.push(renderArrowhead(targetX + 2, targetY, gutterX, targetY, stroke, 12));
        if (edge.label) {
          edgeLabelsSvg.push(renderLabelPill((sx + gutterX) / 2, busY, edge.label, stroke, labelColor));
        }
      } else if (dst.col === 0) {
        const gutterX = 34 + laneOffset;
        const targetX = dst.x;
        const targetY = dst.cy;
        const pathD = `M ${sx} ${sy + 2} L ${sx} ${busY} L ${gutterX} ${busY} L ${gutterX} ${targetY} L ${targetX - 10} ${targetY}`;
        edgesSvg.push(
          `<path d="${pathD}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}"${dashAttr} stroke-linejoin="round"/>`,
        );
        edgesSvg.push(renderArrowhead(targetX - 2, targetY, gutterX, targetY, stroke, 12));
        if (edge.label) {
          edgeLabelsSvg.push(renderLabelPill((sx + gutterX) / 2, busY, edge.label, stroke, labelColor));
        }
      } else {
        const gutterX = width - 34 - laneOffset;
        const topBusY = topStartY - 18;
        const pathD = `M ${sx} ${sy + 2} L ${sx} ${busY} L ${gutterX} ${busY} L ${gutterX} ${topBusY} L ${dst.cx} ${topBusY} L ${dst.cx} ${dst.y - 10}`;
        edgesSvg.push(
          `<path d="${pathD}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}"${dashAttr} stroke-linejoin="round"/>`,
        );
        edgesSvg.push(renderArrowhead(dst.cx, dst.y - 2, dst.cx, topBusY, stroke, 12));
        if (edge.label) {
          edgeLabelsSvg.push(renderLabelPill((sx + gutterX) / 2, busY, edge.label, stroke, labelColor));
        }
      }
      continue;
    }

    // Same row adjacent horizontally.
    if (src.row === dst.row && Math.abs(src.col - dst.col) === 1) {
      const goingRight = dst.col > src.col;
      const sx = goingRight ? src.x + src.w : src.x;
      const dx = goingRight ? dst.x : dst.x + dst.w;
      const y = src.cy;
      const tipX = goingRight ? dx - 2 : dx + 2;
      const lineEndX = goingRight ? dx - 10 : dx + 10;
      edgesSvg.push(
        `<line x1="${sx}" y1="${y}" x2="${lineEndX}" y2="${y}" stroke="${stroke}" stroke-width="${strokeWidth}"/>`,
      );
      edgesSvg.push(renderArrowhead(tipX, y, sx, y, stroke, 12));
      if (edge.label) {
        edgeLabelsSvg.push(renderLabelPill((sx + dx) / 2, y - 28, edge.label, stroke, labelColor));
      }
      continue;
    }

    // Same column adjacent vertically.
    if (src.col === dst.col && dst.row === src.row + 1) {
      const x = src.cx;
      const sy = src.y + src.h;
      const dy = dst.y;
      edgesSvg.push(
        `<line x1="${x}" y1="${sy}" x2="${x}" y2="${dy - 10}" stroke="${stroke}" stroke-width="${strokeWidth}"/>`,
      );
      edgesSvg.push(renderArrowhead(x, dy - 2, x, sy, stroke, 12));
      if (edge.label) {
        edgeLabelsSvg.push(renderLabelPill(x, (sy + dy) / 2, edge.label, stroke, labelColor));
      }
      continue;
    }

    // General smooth Bezier curve between non-adjacent nodes.
    const goingDown = dst.cy >= src.cy;
    const sx = src.cx;
    const sy = goingDown ? src.y + src.h : src.y;
    const dx = dst.cx;
    const dy = goingDown ? dst.y : dst.y + dst.h;
    const midY = (sy + dy) / 2;
    const pathD = `M ${sx} ${sy} C ${sx} ${midY}, ${dx} ${midY}, ${dx} ${goingDown ? dy - 6 : dy + 6}`;
    edgesSvg.push(`<path d="${pathD}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-opacity="0.88"/>`);
    edgesSvg.push(renderArrowhead(dx, goingDown ? dy - 2 : dy + 2, dx, midY, stroke, 11));
    if (edge.label) {
      edgeLabelsSvg.push(renderLabelPill((sx + dx) / 2, midY, edge.label, stroke, labelColor));
    }
  }

  // Node cards.
  const cardsSvg = layouts
    .map((layout) => {
      const palette = CATEGORY_PALETTE[layout.node.category];
      const stepNo = String(layout.index + 1).padStart(2, '0');
      const titleLines = wrapText(layout.node.title, 22, 2);
      const subtitleLines = wrapText(layout.node.subtitle, 36, 2);

      const moduleBadgeW = Math.min(132, Math.max(76, Math.round(visualUnits(layout.node.module) * 7.2 + 22)));
      const metricSvg = layout.node.metric
        ? (() => {
            const mw = Math.min(180, Math.max(72, Math.round(visualUnits(layout.node.metric) * 6.8 + 20)));
            const mx = layout.x + layout.w - 18 - mw;
            return (
              `<rect x="${mx}" y="${layout.y + 16}" width="${mw}" height="26" rx="13" fill="${palette.softFill}" stroke="${palette.accent}" stroke-opacity="0.6" stroke-width="1"/>` +
              `<text x="${mx + mw / 2}" y="${layout.y + 33}" text-anchor="middle" font-family="PingFang SC, Lantinghei SC, Avenir Next, sans-serif" font-size="12" font-weight="700" fill="${palette.badgeText}">${escapeXml(layout.node.metric)}</text>`
            );
          })()
        : '';

      const titleStartY = titleLines.length === 1 ? layout.y + 82 : layout.y + 74;
      const titleSvg = titleLines
        .map(
          (line, idx) =>
            `<text x="${layout.x + 24}" y="${titleStartY + idx * 27}" font-family="PingFang SC, Lantinghei SC, Avenir Next, sans-serif" font-size="22" font-weight="800" fill="#F8FAFC">${escapeXml(line)}</text>`,
        )
        .join('\n');

      const subtitleStartY = titleLines.length === 1 ? layout.y + 114 : layout.y + 122;
      const subtitleSvg = subtitleLines
        .map(
          (line, idx) =>
            `<text x="${layout.x + 24}" y="${subtitleStartY + idx * 20}" font-family="PingFang SC, Lantinghei SC, Avenir Next, sans-serif" font-size="14" font-weight="500" fill="#94A3B8">${escapeXml(line)}</text>`,
        )
        .join('\n');

      return (
        `<g>` +
        `<rect x="${layout.x + 4}" y="${layout.y + 8}" width="${layout.w}" height="${layout.h}" rx="18" fill="#020617" fill-opacity="0.72"/>` +
        `<rect x="${layout.x}" y="${layout.y}" width="${layout.w}" height="${layout.h}" rx="18" fill="#0B1325" stroke="${palette.accent}" stroke-opacity="0.65" stroke-width="1.8"/>` +
        `<rect x="${layout.x}" y="${layout.y}" width="8" height="${layout.h}" rx="4" fill="${palette.accent}"/>` +
        `<circle cx="${layout.x + 36}" cy="${layout.y + 29}" r="14" fill="${palette.badgeFill}" fill-opacity="0.25" stroke="${palette.accent}" stroke-width="1.3"/>` +
        `<text x="${layout.x + 36}" y="${layout.y + 34}" text-anchor="middle" font-family="Avenir Next, Helvetica, sans-serif" font-size="12" font-weight="800" fill="${palette.accent}">${stepNo}</text>` +
        `<rect x="${layout.x + 58}" y="${layout.y + 16}" width="${moduleBadgeW}" height="26" rx="13" fill="${palette.badgeFill}" fill-opacity="0.24" stroke="${palette.accent}" stroke-opacity="0.55" stroke-width="1"/>` +
        `<text x="${layout.x + 58 + moduleBadgeW / 2}" y="${layout.y + 33}" text-anchor="middle" font-family="Avenir Next, PingFang SC, sans-serif" font-size="12" font-weight="700" fill="${palette.badgeText}">${escapeXml(layout.node.module)}</text>` +
        `${metricSvg}` +
        `${titleSvg}` +
        `${subtitleSvg}` +
        `</g>`
      );
    })
    .join('\n');

  const footerY = height - footerHeight - 16;
  const topBadgeW = Math.min(380, Math.max(196, Math.round(visualUnits(spec.badge) * 10.6 + 52)));
  const sovereigntyPillW = 192;

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n` +
    `<defs>\n` +
    `  <linearGradient id="bg-grad" x1="0%" y1="0%" x2="100%" y2="100%">\n` +
    `    <stop offset="0%" stop-color="#040814"/>\n` +
    `    <stop offset="50%" stop-color="#071126"/>\n` +
    `    <stop offset="100%" stop-color="#050B18"/>\n` +
    `  </linearGradient>\n` +
    `  <radialGradient id="glow-cyan" cx="18%" cy="14%" r="48%">\n` +
    `    <stop offset="0%" stop-color="#0EA5E9" stop-opacity="0.22"/>\n` +
    `    <stop offset="100%" stop-color="#0EA5E9" stop-opacity="0"/>\n` +
    `  </radialGradient>\n` +
    `  <radialGradient id="glow-emerald" cx="85%" cy="84%" r="45%">\n` +
    `    <stop offset="0%" stop-color="#10B981" stop-opacity="0.18"/>\n` +
    `    <stop offset="100%" stop-color="#10B981" stop-opacity="0"/>\n` +
    `  </radialGradient>\n` +
    `  <linearGradient id="accent-bar" x1="0%" y1="0%" x2="100%" y2="0%">\n` +
    `    <stop offset="0%" stop-color="#38BDF8"/>\n` +
    `    <stop offset="50%" stop-color="#818CF8"/>\n` +
    `    <stop offset="100%" stop-color="#34D399"/>\n` +
    `  </linearGradient>\n` +
    `</defs>\n` +
    `<rect width="${width}" height="${height}" fill="url(#bg-grad)"/>\n` +
    `<rect width="${width}" height="${height}" fill="url(#glow-cyan)"/>\n` +
    `<rect width="${width}" height="${height}" fill="url(#glow-emerald)"/>\n` +
    `${gridLines.join('\n')}\n` +
    `<rect x="0" y="0" width="${width}" height="5" fill="url(#accent-bar)"/>\n` +
    `<rect x="${marginX}" y="38" width="${topBadgeW}" height="30" rx="15" fill="#0C2438" stroke="#38BDF8" stroke-opacity="0.65" stroke-width="1.2"/>\n` +
    `<circle cx="${marginX + 18}" cy="53" r="4.5" fill="#34D399"/>\n` +
    `<text x="${marginX + 32}" y="58" font-family="Avenir Next, PingFang SC, sans-serif" font-size="13" font-weight="800" letter-spacing="0.8" fill="#7DD3FC">${escapeXml(spec.badge)}</text>\n` +
    `<text x="${marginX}" y="114" font-family="PingFang SC, Lantinghei SC, Avenir Next, sans-serif" font-size="34" font-weight="900" fill="#F8FAFC">${escapeXml(spec.title)}</text>\n` +
    `<text x="${marginX}" y="148" font-family="PingFang SC, Lantinghei SC, Avenir Next, sans-serif" font-size="16" font-weight="500" fill="#94A3B8">${escapeXml(spec.subtitle)}</text>\n` +
    `${telemetrySvg}\n` +
    `<line x1="${marginX}" y1="${headerHeight - 8}" x2="${width - marginX}" y2="${headerHeight - 8}" stroke="#38BDF8" stroke-opacity="0.22" stroke-width="1.2"/>\n` +
    `${edgesSvg.join('\n')}\n` +
    `${cardsSvg}\n` +
    `${edgeLabelsSvg.join('\n')}\n` +
    `<rect x="${marginX}" y="${footerY}" width="${width - marginX * 2}" height="64" rx="14" fill="#081629" stroke="#34D399" stroke-opacity="0.55" stroke-width="1.4"/>\n` +
    `<rect x="${marginX + 16}" y="${footerY + 17}" width="${sovereigntyPillW}" height="30" rx="15" fill="#059669" fill-opacity="0.26" stroke="#34D399" stroke-width="1.1"/>\n` +
    `<text x="${marginX + 16 + sovereigntyPillW / 2}" y="${footerY + 37}" text-anchor="middle" font-family="Avenir Next, PingFang SC, sans-serif" font-size="13" font-weight="800" fill="#6EE7B7">HUMAN SOVEREIGNTY</text>\n` +
    `<text x="${marginX + 34 + sovereigntyPillW}" y="${footerY + 38}" font-family="PingFang SC, Lantinghei SC, Avenir Next, sans-serif" font-size="16" font-weight="700" fill="#E2E8F0">${escapeXml(spec.complianceFooter)}</text>\n` +
    `</svg>\n`
  );
}

/**
 * Generates Mermaid, Mission-Control vector SVG, and optionally a PNG via `sips`
 * for the rival article's flowchart.
 */
export async function renderFlowchartArtifacts(opts: RenderFlowchartOptions): Promise<RenderedFlowchart> {
  validateFlowchartSpec(opts.spec, { stage: opts.stage });
  const mermaid = buildMermaidFlowchart(opts.spec);
  const svg = buildMissionControlFlowchartSvg(opts.spec);

  await mkdir(dirname(opts.mermaidOutPath), { recursive: true });
  await mkdir(dirname(opts.svgOutPath), { recursive: true });
  await writeFileAtomic(opts.mermaidOutPath, mermaid);
  await writeFileAtomic(opts.svgOutPath, svg);

  let png: (ImageInfo & { path: string }) | undefined;
  if (opts.renderPng && opts.pngOutPath) {
    const runner = opts.exec ?? execProcess;
    const workDir = await mkdtemp(join(tmpdir(), 'xtrader-flowchart-'));
    try {
      const tmpSvg = join(workDir, 'flowchart.svg');
      const tmpPng = join(workDir, 'flowchart.png');
      await writeFile(tmpSvg, svg, 'utf8');
      await runner({
        binary: opts.sipsBinary ?? 'sips',
        args: ['-s', 'format', 'png', tmpSvg, '--out', tmpPng],
        timeoutMs: opts.timeoutMs ?? 30_000,
        label: 'sips-flowchart',
        stage: opts.stage,
        logger: opts.logger,
        signal: opts.signal,
      });
      const bytes = await readFile(tmpPng);
      const info = validateImageBytes(bytes);
      await mkdir(dirname(opts.pngOutPath), { recursive: true });
      await writeFileAtomic(opts.pngOutPath, bytes);
      png = { path: opts.pngOutPath, ...info };
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }

  opts.logger.info('xtrader:flowchart-rendered', {
    stage: opts.stage,
    data: {
      nodes: opts.spec.nodes.length,
      edges: opts.spec.edges.length,
      mermaidPath: opts.mermaidOutPath,
      svgPath: opts.svgOutPath,
      pngPath: png?.path ?? null,
    },
  });

  return {
    mermaid,
    svg,
    mermaidPath: opts.mermaidOutPath,
    svgPath: opts.svgOutPath,
    ...(png ? { png } : {}),
  };
}
