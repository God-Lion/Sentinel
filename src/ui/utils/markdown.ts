/**
 * Flattens markdown to a single line of plain text, for previews that are clipped to a couple of
 * lines (board cards, agent rows) where rendered headings, lists and tables would not fit.
 */
export function stripMarkdown(text: string): string {
  return (
    text
      .replace(/```[^\n]*\n?/g, '') // code fence lines (the code itself stays)
      .replace(/^\s{0,3}(?:[-*_][ \t]*){3,}$/gm, '') // horizontal rules
      .replace(/^\s*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*(?::?-{2,}:?)?[ \t]*$/gm, '') // table separator rows
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '') // list markers
      .replace(/^\s{0,3}#{1,6}\s+/gm, '') // headings (after list markers, so a heading's own "1." numbering survives)
      .replace(/^\s{0,3}>[ \t]?/gm, '') // quotes
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1') // images
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links
      .replace(/(?<![\w*])(\*\*|__)(?=\S)(.+?)(?<=\S)\1(?![\w*])/g, '$2') // bold
      // Emphasis only at word edges, so snake_case identifiers such as call_filesystem_mcp survive
      .replace(/(?<![\w*])\*(?=\S)(.+?)(?<=\S)\*(?![\w*])/g, '$1')
      .replace(/(?<!\w)_(?=\S)(.+?)(?<=\S)_(?!\w)/g, '$1')
      .replace(/`([^`]*)`/g, '$1') // inline code
      .replace(/\|/g, ' ') // table cell separators
      .replace(/\s+/g, ' ')
      .trim()
  );
}
