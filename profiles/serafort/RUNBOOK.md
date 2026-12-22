# SeraFort Gated Management Runbook (Tier 1–3)

This runbook governs Sentinel's **separate, gated** `serafort-gated` MCP connection to a remote SeraFort server over HTTPS. Keep the read-only `serafort` connection (Tier 0) separate with its own token.

## 1. Token & Intent Scoping

Create a dedicated `sft_agt_...` token bound to Sentinel's host `did:key` (`SERAFORT_GATED_AGENT_TOKEN`):

- **Tier 1 (Simulation / Read):** `policy:simulate`, `theme:preview`, `sso:test`
- **Tier 2 (Staged / Write — reversible via changesets):** `webhook:write`, `oidc:stage`, `rbac:stage`, `theme:write`
- **Tier 3 (Critical / Act — mandatory HITL + `did:key`):** `policy:apply`, `sso:rotate`, `scim:modify`

Do **not** grant `nfc:manage` unless physical badge control is explicitly required.

## 2. Mandatory Pre-Flight Rules

1. **Clock sync (NTP):** Both Sentinel and SeraFort servers must stay within **±60 seconds** or Ed25519 signatures will be rejected.
2. **Blast-radius before `policy-apply_prod`:** SeraFort refuses `policy.apply_prod` unless `policy.simulate_blast_radius` was executed by the **same token** with the **exact same rules** within the last **30 minutes**.
3. **Human approval (`202 Accepted`):** All Tier 3 tools return `202` and wait on SSE (`/api/v1/mcp/approvals/:id/events`) up to `SERAFORT_APPROVAL_WAIT_SECONDS` (default `120`, template sets `300`, max `1800`). If nobody decides in time, retry the exact same call with `_approvalId` once approved in Slack or the admin console (`POST /api/v1/admin/agent-approvals/:id/approve`).

## 3. Staging Rollback Verification Checklist

Before enabling `serafort-gated` against production (`arelis` tenant):

1. Open a changeset on a **staging** tenant.
2. Execute one Tier 2 reversible change (e.g., `theme-apply` or `webhook-set_active` toggling a test webhook).
3. Verify the pre-mutation snapshot exists in SeraFort's changeset record.
4. Roll back the changeset and confirm the resource state matches the pre-mutation snapshot exactly.
5. Trigger a Tier 3 `policy-apply_prod` test **without** running `policy-simulate_blast_radius` first — confirm SeraFort rejects it with `422`.
6. Run `policy-simulate_blast_radius`, then `policy-apply_prod`, confirm it pauses at `202` awaiting approval, and verify both **Deny** (no state change) and **Approve** (single-use execution + hash-chained audit entry).
