/**
 * Level 4 (Server Routes): validation, paths, and patch builder for pluggable HTTP server route proposals.
 */
import { diffText } from '../runtime/diff.js';
import { checkProposalSafety } from './static_checks.js';

export const ROUTE_NAME = /^[a-z][a-z0-9_]{2,39}$/;
export const MAX_ROUTE_FILE_CHARS = 25_000;

export const serverRoutePaths = (name: string) => ({
  source: `src/core/server/routes/${name}.ts`,
  test: `test/server_route_${name}.test.ts`,
  registry: 'src/core/server/routes/index.ts',
});

const VALID_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL']);

export interface RouteProposalValidationInput {
  name: string;
  source: string;
  test: string;
  existingRoutes?: string[];
}

export interface RouteProposalValidationOutput {
  errors: string[];
  warnings: string[];
}

/** Validates a proposed server route and its test file. */
export function validateRouteProposal(input: RouteProposalValidationInput): RouteProposalValidationOutput {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!ROUTE_NAME.test(input.name)) {
    errors.push(`"${input.name}" is not a valid route file name (lowercase snake_case, 3-40 chars, starting with a letter)`);
  }

  if (input.existingRoutes?.includes(input.name)) {
    errors.push(`a route named "${input.name}" already exists`);
  }

  if (input.source.length > MAX_ROUTE_FILE_CHARS) {
    errors.push(`source file exceeds ${MAX_ROUTE_FILE_CHARS} characters (${input.source.length})`);
  }
  if (input.test.length > MAX_ROUTE_FILE_CHARS) {
    errors.push(`test file exceeds ${MAX_ROUTE_FILE_CHARS} characters (${input.test.length})`);
  }

  // Verify export
  if (!/export\s+const\s+(route|routes)\b/.test(input.source)) {
    errors.push('source file must export `const route` or `const routes` matching ServerRoute');
  }

  // Verify test imports and mentions
  if (!input.test.includes(input.name)) {
    errors.push(`test file must reference the route name "${input.name}"`);
  }
  if (!/\bexpect\s*\(/.test(input.test) && !/\bassert\b/.test(input.test)) {
    errors.push('test file must make assertions (e.g. expect(...) or assert(...))');
  }

  errors.push(...checkProposalSafety(input.source, 'route source file'));
  errors.push(...checkProposalSafety(input.test, 'route test file'));

  return { errors, warnings };
}

/** Injects a route export/registration into `src/core/server/routes/index.ts` if needed. */
export function registerInRouteIndex(name: string, indexSource: string): string {
  const importLine = `import { route as ${name}Route } from './${name}.js';`;
  const registerLine = `registerServerRoute(${name}Route);`;

  if (indexSource.includes(importLine) || indexSource.includes(`'./${name}.js'`)) {
    return indexSource;
  }

  // Find where customRoutes array is declared
  const customRoutesDecl = 'const customRoutes: ServerRoute[] = [];';
  if (indexSource.includes(customRoutesDecl)) {
    return indexSource.replace(
      customRoutesDecl,
      `${importLine}\n${customRoutesDecl}\n${registerLine}`
    );
  }

  // Fallback: append to top and bottom
  return `${importLine}\n${indexSource}\n${registerLine}\n`;
}
