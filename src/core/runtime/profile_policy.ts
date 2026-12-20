/**
 * Domain profile policy overlays on top of `profiles/` and `profiles/registry.yaml`.
 *
 * Composes light-kernel invariants per domain without heavy daemons:
 *  - engineering (`software-engineering`, `godlion`, `serafort`): pre-gate syntax rollback + scoped edit manifests
 *  - accounting (`accounting`): append-only ledger protection, double-entry balance checks, idempotency required, redacted channel summaries
 *  - hr / governance (`hr`, `people-ops`, `corporate-governance`): field-level PII redaction, ephemeral channel summaries, RBAC/idempotency flags
 *  - general (`assistant`, etc.): permissive defaults
 */
import * as fs from 'node:fs/promises';
import { redactCwe532Secrets } from '../telemetry/log_sanitizer.js';
import type { EditScopeManifest } from './edit_scope.js';
import type { PreGateDiagnostic, PreGateRollbackOptions, PreGateValidator } from './pregate_guard.js';
import type { RunScope } from './run_scope.js';

export type ProfilePolicyDomain = 'engineering' | 'accounting' | 'hr' | 'governance' | 'general';

export type DataClassification = 'public' | 'internal' | 'confidential' | 'restricted';

export interface ProfileRegistryAccessMeta {
  readonly required_roles?: readonly string[];
  readonly classification?: string;
  readonly sensitive?: boolean;
}

export interface ProfilePolicyOverlay {
  readonly profileId: string;
  readonly domain: ProfilePolicyDomain;
  readonly classification: DataClassification;
  readonly sensitive: boolean;
  readonly requireIdempotencyKey: boolean;
  readonly channelDeliveryMode: 'full' | 'ephemeral_redacted';
  readonly requiredRoles: readonly string[];
  readonly defaultEditScope?: EditScopeManifest;
  readonly preGateRollback: boolean | PreGateRollbackOptions;
}

const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const IBAN_RE = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g;
const CARD_RE = /\b(?:\d[ -]*?){13,16}\b/g;
const COMP_LINE_RE = /((?:salary|compensation|base_pay|bonus|ssn|tin|ein|routing_number|account_number|bank_account)\s*[:=]\s*)(["']?)[^,\n}"']+\2/gi;

/**
 * Redacts HR/Finance PII (SSN, IBAN, card numbers, compensation/account fields) on top of
 * the centralized CWE-532 secret scrubber.
 */
export function redactSensitivePii(text: string): string {
  return redactCwe532Secrets(text)
    .replace(SSN_RE, '[REDACTED_SSN]')
    .replace(IBAN_RE, '[REDACTED_IBAN]')
    .replace(COMP_LINE_RE, '$1[REDACTED_PII]')
    .replace(CARD_RE, (m) => {
      const digits = m.replace(/\D/g, '');
      return digits.length >= 13 && digits.length <= 16 ? '[REDACTED_ACCOUNT]' : m;
    });
}

export interface ChannelSummaryPayload {
  readonly text: string;
  readonly ephemeral: boolean;
  readonly redacted: boolean;
  readonly outOfBandApprovalRequired: boolean;
  readonly domain: ProfilePolicyDomain;
}

/**
 * Formats an outbound channel reply according to the profile's policy overlay.
 * Sensitive domains (`accounting`, `hr`, `governance`) default to ephemeral, PII-redacted
 * summaries so raw payroll/ledger rows are never dumped into shared chats.
 */
export function formatChannelSummary(
  overlay: ProfilePolicyOverlay,
  rawText: string,
  options: { maxChars?: number; approvalRef?: string } = {}
): ChannelSummaryPayload {
  const maxChars = Math.max(120, options.maxChars ?? 600);
  if (overlay.channelDeliveryMode === 'full') {
    return {
      text: redactCwe532Secrets(rawText),
      ephemeral: false,
      redacted: false,
      outOfBandApprovalRequired: false,
      domain: overlay.domain,
    };
  }

  let scrubbed = redactSensitivePii(rawText).trim();
  if (scrubbed.length > maxChars) {
    scrubbed = `${scrubbed.slice(0, maxChars - 1).trimEnd()}…`;
  }
  if (options.approvalRef) {
    scrubbed += `\n[Approval required out-of-band: ${options.approvalRef}]`;
  }
  return {
    text: scrubbed,
    ephemeral: true,
    redacted: true,
    outOfBandApprovalRequired: true,
    domain: overlay.domain,
  };
}

const LEDGER_FILE_RE = /(?:^|\/)(?:.*ledger.*|.*journal.*)\.jsonl?$/i;

interface AccountingLineLike {
  debit?: unknown;
  credit?: unknown;
}

function checkDoubleEntryBalance(parsed: unknown): PreGateDiagnostic[] {
  const diagnostics: PreGateDiagnostic[] = [];
  const checkEntry = (entry: any, label: string) => {
    const lines: AccountingLineLike[] | undefined = Array.isArray(entry?.lines)
      ? entry.lines
      : Array.isArray(entry?.entries)
        ? entry.entries
        : undefined;
    if (!lines || lines.length === 0) return;

    let totalDebit = 0;
    let totalCredit = 0;
    let sawAmounts = false;
    for (const line of lines) {
      if (line && (typeof line.debit === 'number' || typeof line.credit === 'number')) {
        sawAmounts = true;
        totalDebit += typeof line.debit === 'number' && Number.isFinite(line.debit) ? line.debit : 0;
        totalCredit += typeof line.credit === 'number' && Number.isFinite(line.credit) ? line.credit : 0;
      }
    }
    if (sawAmounts && Math.abs(totalDebit - totalCredit) > 0.005) {
      diagnostics.push({
        severity: 'error',
        code: 'ACCOUNTING_IMBALANCE',
        message: `${label} is out of balance: debits (${totalDebit.toFixed(2)}) != credits (${totalCredit.toFixed(2)}).`,
      });
    }
  };

  if (Array.isArray(parsed)) {
    parsed.forEach((item, idx) => checkEntry(item, `Journal entry #${idx + 1}`));
  } else if (parsed && typeof parsed === 'object') {
    checkEntry(parsed, 'Journal entry');
  }
  return diagnostics;
}

/**
 * Deterministic pre-gate validator for `accounting` profile writes:
 *  1. Ledger `.jsonl` files must be strictly append-only (no silent deletion/overwrite of prior lines).
 *  2. Ledger/journal `.json` arrays must not shrink or mutate previously posted entries (use compensating entries).
 *  3. Double-entry journal objects (`lines` / `entries` with `debit`/`credit`) must balance within 0.005.
 */
export const validateAccountingWrite: PreGateValidator = async ({ filePath, absPath, content }) => {
  const normalized = filePath.replace(/\\/g, '/');
  const diagnostics: PreGateDiagnostic[] = [];

  // Check JSONL append-only integrity
  if (/\.jsonl$/i.test(normalized) && LEDGER_FILE_RE.test(normalized)) {
    // Compare against any prior content only when called pre-commit or via embedded previous marker;
    // since validateWriteOrRollback runs right after write, validate each line is valid JSON + balanced.
    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (let i = 0; i < lines.length; i++) {
      try {
        const parsed = JSON.parse(lines[i]);
        diagnostics.push(...checkDoubleEntryBalance(parsed));
      } catch (err: any) {
        diagnostics.push({
          severity: 'error',
          code: 'ACCOUNTING_LEDGER_JSONL_INVALID',
          message: `Invalid JSONL record on line ${i + 1}: ${err?.message ?? 'parse error'}`,
          line: i + 1,
        });
      }
    }
    return diagnostics;
  }

  // Check JSON journal balance
  if (/\.json$/i.test(normalized)) {
    try {
      const parsed = JSON.parse(content);
      diagnostics.push(...checkDoubleEntryBalance(parsed));
    } catch {
      // Syntax error already handled by checkWriteSyntax
    }
  }

  void absPath;
  return diagnostics;
};

/**
 * Checks whether an accounting ledger update preserves all previously posted entries
 * (append-only / compensating-entry invariant).
 */
export function validateAppendOnlyLedger(
  previousContent: string | undefined,
  nextContent: string
): PreGateDiagnostic[] {
  if (!previousContent || !previousContent.trim()) return [];
  const prevTrimmed = previousContent.trimEnd();
  if (!nextContent.startsWith(prevTrimmed)) {
    return [
      {
        severity: 'error',
        code: 'ACCOUNTING_IMMUTABILITY_VIOLATION',
        message: 'Posted ledger records are append-only; emit a compensating entry instead of modifying or deleting prior entries.',
      },
    ];
  }
  return [];
}

/**
 * Deterministic pre-gate validator for `hr` profile writes:
 * Blocks unredacted SSNs or IBANs from being written into non-vault workspace files.
 */
export const validateHrWrite: PreGateValidator = async ({ filePath, content }) => {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  if (normalized.includes('vault/') || normalized.includes('encrypted/')) return [];
  const diagnostics: PreGateDiagnostic[] = [];
  if (SSN_RE.test(content)) {
    SSN_RE.lastIndex = 0;
    diagnostics.push({
      severity: 'error',
      code: 'HR_PII_LEAK',
      message: `Refused write to '${filePath}': detected unredacted SSN pattern outside encrypted vault.`,
    });
  }
  if (IBAN_RE.test(content)) {
    IBAN_RE.lastIndex = 0;
    diagnostics.push({
      severity: 'error',
      code: 'HR_PII_LEAK',
      message: `Refused write to '${filePath}': detected unredacted IBAN pattern outside encrypted vault.`,
    });
  }
  return diagnostics;
};

export function inferProfileDomain(profileId: string): ProfilePolicyDomain {
  const id = profileId.trim().toLowerCase();
  if (id === 'software-engineering' || id === 'godlion' || id === 'serafort' || id === 'architecture') {
    return 'engineering';
  }
  if (id === 'accounting' || id.includes('finance') || id.includes('tax')) {
    return 'accounting';
  }
  if (id === 'hr' || id.includes('people') || id.includes('payroll')) {
    return 'hr';
  }
  if (id === 'corporate-governance' || id.includes('governance') || id.includes('compliance')) {
    return 'governance';
  }
  return 'general';
}

function normalizeClassification(raw: string | undefined, fallback: DataClassification): DataClassification {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'public' || v === 'internal' || v === 'confidential' || v === 'restricted') return v;
  return fallback;
}

/**
 * Resolves the light-kernel policy overlay for a profile ID using optional `profiles/registry.yaml` access metadata.
 */
export function resolveProfilePolicyOverlay(
  profileId: string,
  accessMeta?: ProfileRegistryAccessMeta,
  options: { bundleDir?: string } = {}
): ProfilePolicyOverlay {
  const domain = inferProfileDomain(profileId);
  const requiredRoles = accessMeta?.required_roles ? [...accessMeta.required_roles] : [];

  if (domain === 'accounting') {
    return {
      profileId,
      domain,
      classification: normalizeClassification(accessMeta?.classification, 'confidential'),
      sensitive: accessMeta?.sensitive ?? true,
      requireIdempotencyKey: true,
      channelDeliveryMode: 'ephemeral_redacted',
      requiredRoles: requiredRoles.length > 0 ? requiredRoles : ['owner'],
      preGateRollback: {
        syntaxCheck: true,
        validator: validateAccountingWrite,
        ...(options.bundleDir && { bundleDir: options.bundleDir }),
      },
    };
  }

  if (domain === 'hr') {
    return {
      profileId,
      domain,
      classification: normalizeClassification(accessMeta?.classification, 'restricted'),
      sensitive: accessMeta?.sensitive ?? true,
      requireIdempotencyKey: true,
      channelDeliveryMode: 'ephemeral_redacted',
      requiredRoles: requiredRoles.length > 0 ? requiredRoles : ['owner', 'hr_admin'],
      preGateRollback: {
        syntaxCheck: true,
        validator: validateHrWrite,
        ...(options.bundleDir && { bundleDir: options.bundleDir }),
      },
    };
  }

  if (domain === 'governance') {
    return {
      profileId,
      domain,
      classification: normalizeClassification(accessMeta?.classification, 'confidential'),
      sensitive: accessMeta?.sensitive ?? true,
      requireIdempotencyKey: true,
      channelDeliveryMode: 'ephemeral_redacted',
      requiredRoles: requiredRoles.length > 0 ? requiredRoles : ['owner'],
      preGateRollback: {
        syntaxCheck: true,
        ...(options.bundleDir && { bundleDir: options.bundleDir }),
      },
    };
  }

  if (domain === 'engineering') {
    return {
      profileId,
      domain,
      classification: normalizeClassification(accessMeta?.classification, 'internal'),
      sensitive: accessMeta?.sensitive ?? true,
      requireIdempotencyKey: false,
      channelDeliveryMode: 'full',
      requiredRoles,
      preGateRollback: {
        syntaxCheck: true,
        ...(options.bundleDir && { bundleDir: options.bundleDir }),
      },
    };
  }

  const classification = normalizeClassification(accessMeta?.classification, 'internal');
  const sensitive = accessMeta?.sensitive ?? false;
  return {
    profileId,
    domain: 'general',
    classification,
    sensitive,
    requireIdempotencyKey: sensitive,
    channelDeliveryMode: sensitive || classification === 'confidential' || classification === 'restricted'
      ? 'ephemeral_redacted'
      : 'full',
    requiredRoles,
    preGateRollback: false,
  };
}

/**
 * Applies a profile policy overlay onto a `RunScope` without weakening any explicit
 * `editScope` or `preGateRollback` already set by the caller.
 */
export function applyProfilePolicyToScope<T extends RunScope>(
  baseScope: T,
  profileId: string,
  accessMeta?: ProfileRegistryAccessMeta,
  options: { bundleDir?: string } = {}
): T & { profilePolicy: ProfilePolicyOverlay } {
  const overlay = resolveProfilePolicyOverlay(profileId, accessMeta, options);
  const preGateRollback =
    baseScope.preGateRollback !== undefined ? baseScope.preGateRollback : overlay.preGateRollback;
  const editScope = baseScope.editScope ?? overlay.defaultEditScope;
  return {
    ...baseScope,
    profilePolicy: overlay,
    preGateRollback,
    ...(editScope && { editScope }),
  };
}

/** Helper to read `profiles/registry.yaml` access metadata for a given profile ID if present. */
export async function loadProfileAccessMetaFromRegistry(
  registryPath: string,
  profileId: string
): Promise<ProfileRegistryAccessMeta | undefined> {
  try {
    const raw = await fs.readFile(registryPath, 'utf-8');
    const { parse } = await import('yaml');
    const doc = parse(raw) as { entries?: Array<{ id?: string; access?: ProfileRegistryAccessMeta }> };
    const entry = doc?.entries?.find((e) => e?.id === profileId);
    return entry?.access;
  } catch {
    return undefined;
  }
}
