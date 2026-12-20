# CLI authentication monitoring in orcad

Enable `ORCA_AUTH_MAINTENANCE=1` as described in the [host setup](orca-auth-maintenance.md).

Monitoring is off by default. Enable it only through the host's opt-in authentication maintenance service. The monitor needs no separate configuration file, client endpoint, browser, agent prompt or login command. Run one orcad instance per profile and give it an absolute, owner-only state directory on local storage. Install Codex and agy on the service user's PATH. agy needs version 1.5.22 or later for silent usage, or 1.5.30 or later for a unified login.

## Host integration

Use the existing account services and the daemon shutdown signal. The parent owns scheduling and error handling. For example, inside the enabled service startup block:

```ts
import { createAuthMonitor } from './auth-maintenance/monitor'

const monitor = createAuthMonitor({ store, services, stateDir, signal })
const incidents = await monitor.scan()
for (const incident of incidents) {
  const verdict = await monitor.verify(incident)
  // Only a fresh 'rejected' verdict can authorize a recovery attempt or escalation.
}
```

Call `scan()` at startup and every five minutes. It returns all outstanding incidents, including earlier rejections that could not be rechecked. Overlapping scans share work. A separate `verify(target)` waits for earlier checks on the same account, makes a new request and records confirmed transitions. Recheck before acting on a remembered incident. The monitor performs no account switch, notification or recovery. Keep Antigravity out of automatic recovery.

- Codex checks each registered, trusted host account home, including inactive accounts, under Orca's per-home process lock. A short-lived app-server reads the ChatGPT account and usage on the same connection. Its normal native credential refresh may rotate tokens. A matching account and explicit usage 401 from ChatGPT or a definitive refresh-token rejection can open an incident.
- Antigravity checks only the host's current native CLI login under the fixed ID `native`. It runs silent `agy usage --output-format json` after the credential and version gates. A structured 401 or UNAUTHENTICATED can open an incident. The older print-mode command is never used by the monitor.
- Missing files, ambiguous sign-in messages, expiry timestamps, login races, unreachable providers, timeouts, 403, 429 and unsupported CLI versions leave the verdict unknown. A fresh authenticated usage response can confirm recovery even with no quota left. Quota caches, browser sessions, WSL accounts and the Codex system default are outside the scan.

## Private history

`monitor/incidents.json` is a private array of CLI incidents. Each entry contains the provider, Orca account ID, random incident ID, surface and first confirmed rejection time in epoch milliseconds. A resolution adds its time and reason (`recovered` or `removed`). Removal does not count as confirmed recovery. A later rejection starts a new entry. The monitor keeps resolved history and stores no emails, credential fingerprints, paths, raw responses or successful poll logs.

The parent must handle storage failures separately from provider verdicts. Unsafe or malformed state stops publication. Preserve the file and restore a known good private copy before retrying. Deleting the history loses incident IDs and can repeat notifications.
