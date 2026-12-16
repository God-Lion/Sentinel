import type { CatalogVerification } from '../../core/server/catalog.js';

/**
 * Whether the server would run `command` to verify a change. Mirrors `parseVerificationCommand` on the backend, using the
 * rules the backend publishes, so the form flags a rejected command before it is sent and the two never disagree.
 */
export function isPermittedVerification(policy: CatalogVerification, command: string): boolean {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  const [manager, sub] = tokens;
  const safeToken = new RegExp(policy.argumentPattern);
  return (
    tokens.length >= 2 &&
    policy.packageManagers.includes(manager) &&
    policy.subcommands.includes(sub) &&
    (sub !== 'run' || tokens.length >= 3) &&
    tokens.every((t) => safeToken.test(t))
  );
}

/** Commands worth offering, without the package manager: `test`, `run build`, `run lint`. */
export function verifySuggestions(policy: CatalogVerification | undefined): string[] {
  if (!policy) return [];
  return policy.subcommands.filter((s) => s !== 'run' && s !== 't').map((s) => (s === 'test' ? 'test' : `run ${s}`));
}

/** The allowed shapes in words, for an error message. */
export function describeVerificationPolicy(policy: CatalogVerification): string {
  const named = policy.subcommands.filter((s) => s !== 'run' && s !== 't');
  return `<${policy.packageManagers.join('|')}> ${named.join(' | ')} | run <script>`;
}
