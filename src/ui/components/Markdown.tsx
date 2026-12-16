import React from 'react';
import Box from '@mui/material/Box';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * Renders model output (headings, lists, tables, code, links) with the app's theme.
 *
 * react-markdown builds React elements instead of injecting HTML, and does not render raw HTML or
 * `javascript:` links, so untrusted LLM text cannot script the page.
 */
export const Markdown: React.FC<{ children: string; color?: string }> = ({ children, color = 'text.primary' }) => (
  <Box
    sx={{
      typography: 'body2',
      color,
      wordBreak: 'break-word',
      '& > :first-of-type': { mt: 0 },
      '& > :last-of-type': { mb: 0 },
      '& p': { my: 1 },
      '& h1, & h2, & h3, & h4, & h5, & h6': { fontWeight: 700, lineHeight: 1.3, mt: 2, mb: 0.75 },
      '& h1': { fontSize: '1.15rem' },
      '& h2': { fontSize: '1.05rem' },
      '& h3': { fontSize: '1rem' },
      '& h4, & h5, & h6': { fontSize: '0.9rem' },
      '& ul, & ol': { pl: 3, my: 1 },
      '& li': { my: 0.25 },
      '& li > p': { my: 0.25 },
      '& a': { color: 'primary.main' },
      '& code': { fontFamily: 'monospace', fontSize: '0.85em', px: 0.5, py: 0.1, borderRadius: 0.5, backgroundColor: 'action.hover' },
      '& pre': { overflowX: 'auto', p: 1.5, my: 1, borderRadius: 1, backgroundColor: 'action.hover' },
      '& pre code': { p: 0, backgroundColor: 'transparent' },
      '& blockquote': { m: 0, my: 1, pl: 1.5, borderLeft: '3px solid', borderColor: 'divider', color: 'text.secondary' },
      '& hr': { border: 0, borderTop: '1px solid', borderColor: 'divider', my: 1.5 },
      '& table': { borderCollapse: 'collapse', width: '100%' },
      '& th, & td': { border: '1px solid', borderColor: 'divider', px: 1, py: 0.5, textAlign: 'left', verticalAlign: 'top' },
      '& th': { fontWeight: 700, backgroundColor: 'action.hover' },
    }}
  >
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        a: ({ href, children: label }) => (
          <a href={href} target='_blank' rel='noopener noreferrer'>
            {label}
          </a>
        ),
        // Wide tables scroll instead of stretching the drawer
        table: ({ children: rows }) => (
          <Box sx={{ overflowX: 'auto', my: 1 }}>
            <table>{rows}</table>
          </Box>
        ),
      }}
    >
      {children}
    </ReactMarkdown>
  </Box>
);
