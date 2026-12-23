# Automatic Codex recovery on Linux orcad

Enable `ORCA_AUTH_MAINTENANCE=1` as described in the [host setup](orca-auth-maintenance.md).

Recovery is off by default. It is limited to existing Orca host accounts that use
ChatGPT credentials. It requires the official Codex CLI and the approved macctl
Safari worker (registered operation `agentx`, protocol 2). No AgentX CLI, AgentX
profile store, CloudCLI session or new SSH target is used.

## Configuration

Create an owner-only regular JSON file outside all workspaces, in a private
directory. Set `ORCA_AUTH_RECOVERY_CONFIG` to its canonical absolute path in
the orcad service environment. Use mode 0600, no links and one entry per Orca
account ID. For example, a private file might contain

```json
{
  "expectedHostname": "example-mac.local",
  "expectedUser": "operator",
  "accounts": [
    {
      "accountId": "local-id",
      "email": "owner@example.test",
      "providerAccountId": "provider-id",
      "workspaceAccountId": "workspace-id",
      "profile": "Existing Safari profile",
      "flow": "device"
    }
  ]
}
```

Pin all three IDs and the email to the existing managed account. Use the
exact name of a signed-in Safari profile. By default a missing window defers recovery.
Set `"openProfileWindow": true` on a verified account to allow opening its existing
profile in running Safari. The worker closes its new window only if unchanged.
For the default profile also set `"profileId": "DefaultProfile"` and enable opening
the window. Safari requires a fresh window for this profile because titles can
be ambiguous. The worker checks the signed-in email before proceeding.
Choose `device` only if device sign-in is already enabled. Choose `oauth` for
normal browser authorization. Only this flow requests macctl's temporary
loopback forwarding on port 1455. Neither flow enables device sign-in. The
worker continues the Codex consent page once, only if it names the registered
account and no other, and continues Safari's HTTP warning only for this
request's loopback callback. Password, login, MFA, other consent, ambiguous
account, unsupported browser state or identity mismatch require manual
intervention.
Use Orca's existing interactive reauthentication for these cases.

## Invocation and recovery

The server coordinator calls the following methods once per maintenance pass,
including passes with no current incidents. Construct the service once with the
profile's private state directory and shutdown signal.

```ts
const recovery = createAuthRecovery(host, monitor)
await recovery.maintenance()
for (const incident of pendingRestores(host)) {
  await alerts.notify(incident, 'restore-required')
}
for (const incident of unresolved) {
  const result = await recovery.recover(incident)
  // Keep the incident pending until the provider confirms recovery.
}
```

The server log names the Safari step that needs attention without including
an identity or page content. A tab or window that Safari cannot close is
reported and left open. It does not discard a login that already succeeded.

The monitor supplies the initial rejection. Only a fresh second rejection
authorizes the isolated login. A busy queue or unavailable Mac defers work.
A new manual account action takes precedence. Approval is limited to one
attempt per incident across restarts. Identity, current file contents and
account ownership must still match before publication. An inconclusive final
provider check leaves the incident pending. Keep the original incident ID until
the monitor confirms resolution.

For a previous worker interrupted after enabling a previously disabled switch,
copy only the verified outstanding obligation into the matching private account
entry, for example `"restore": {"incidentId": "original-id", "detectedAt": 1797732000000}`.
Use the original epoch milliseconds. Do this only when the original state was
confirmed off. Keep the entry until the same Safari account confirms that
device sign-in is off. Restoration is attempted before any login, even if a
later interactive login already succeeded. An unreachable Mac leaves this
obligation pending. Remove the completed restore field before retiring the
configuration. No code reads or edits the previous worker's private state.

The profile's private `recovery/state.json` holds hashed incident keys only.
Keep this journal across restarts. Deleting it can permit duplicate approvals.
An interrupted private login directory is removed on the next locked pass.
No client UI, remote command or mobile configuration is added.
