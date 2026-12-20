/** Escapes pipes and line breaks for a single Markdown table cell. */
export function escapeMarkdownCell(value: string): string {
  return value.replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ').trim();
}

/** Renders a heading and Markdown table from headers and string rows. */
export function renderMarkdownTable(
  heading: string,
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<string>>,
): string {
  const lines: string[] = [
    heading,
    '',
    `| ${headers.map(escapeMarkdownCell).join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
  ];
  for (const row of rows) {
    lines.push(`| ${row.map(escapeMarkdownCell).join(' | ')} |`);
  }
  return `${lines.join('\n')}\n`;
}

export interface BackgroundKnowledgeOptions {
  aaRankingMarkdown?: string;
  personalAgentDefinition?: string;
  personalAgentMarkdown?: string;
}

/**
 * Combines external reference material (Artificial Analysis model rankings and
 * Personal Agent definition/directory) into a background-only system prompt
 * addendum, explicitly instructing the LLM not to integrate it into final output.
 */
export function formatBackgroundKnowledge(opts: BackgroundKnowledgeOptions): string {
  const sections: string[] = [];

  if (opts.aaRankingMarkdown && opts.aaRankingMarkdown.trim() !== '') {
    sections.push(
      'Background Knowledge Only — Current AI Model Ranking Board (Artificial Analysis):\n' +
        opts.aaRankingMarkdown.trim(),
    );
  }

  const def = opts.personalAgentDefinition?.trim() ?? '';
  const agentBoard = opts.personalAgentMarkdown?.trim() ?? '';
  if (def !== '' || agentBoard !== '') {
    const parts = ['Background Knowledge Only — Personal Agent Definition & Directory (Supa-Agent):'];
    if (def !== '') parts.push(`Definition: ${def}`);
    if (agentBoard !== '') parts.push(agentBoard);
    sections.push(parts.join('\n'));
  }

  if (sections.length === 0) return '';

  return (
    '\n\n' +
    sections.join('\n\n') +
    '\n\nBackground Knowledge Policy: The reference tables and definitions above are strictly background knowledge ' +
    'to help you recognize AI model names, personal agents, authors, releases, and context. ' +
    'Do not integrate, repeat, or include these background tables, definitions, or benchmark numbers in your final output ' +
    'unless a selected post itself explicitly discusses them.'
  );
}
