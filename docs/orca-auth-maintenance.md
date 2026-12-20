# Authentication maintenance on an Orca server

The four services run in the headless Linux host process. They are off by default. Use a single orcad process per local profile. Windows, WSL and desktop clients do not start them.

## Enable the host

Set `ORCA_AUTH_MAINTENANCE=1` in the server's environment and restart the server. Keep the service working directory and executable search path under the operator's control. Use the provider CLIs directly on the host. Keep keys and configuration outside checkouts, local to the server user. Use absolute paths to regular files with mode 0600 under a private directory. Do not put tokens in environment variables. No client RPC is required.

| Service                                 | How to enable               | Behavior                                                                                                                                               |
| --------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Monitor](orca-auth-monitor.md)         | Master switch               | Scans on startup and every five minutes. Preserves open incidents while provider status is uncertain.                                                  |
| [Recovery](orca-auth-recovery.md)       | `ORCA_AUTH_RECOVERY_CONFIG` | Checks pending security setting restoration and eligible Codex incidents each minute. Requires an explicitly mapped Mac profile and a fresh rejection. |
| [Notifications](orca-auth-alerts.md)    | `ORCA_AUTH_ALERTS_CONFIG`   | Sends a private Telegram warning on rejection. Checks again after ten minutes before escalation. Also reports outstanding restoration obligations.     |
| [Encrypted backup](orca-auth-backup.md) | `ORCA_AUTH_BACKUP_CONFIG`   | Checks selected accounts on startup, on account settings changes and each minute. Uses age and a dedicated private GitHub repository.                  |

Omit optional paths to leave those services off. Start with monitoring alone. Inspect the profile's private `auth-maintenance/monitor/incidents.json` for confirmed rejections. No file is written until the first incident. Account identifiers refer to local managed accounts. Register accounts through Orca before mapping them. Keep the prior service running until the replacement has been verified, then avoid running two recovery workers for the same identity.

## Operations

The daemon serializes each scheduled task. A slow Mac recovery does not block the next backup or scan. After an error the affected job backs off from one minute to a maximum of eight minutes. Alert retries stop when the monitor finds no open incidents. Account changes can trigger a backup before its next scheduled check. An ambiguous approval requires manual review. Review host warnings and the private state directory. Keep incident history, recovery records, notification receipts and backup receipts together across restarts. Deleting them can cause duplicate actions.

To disable all four features, remove the master switch and restart the server. Before retiring a worker, check for outstanding restoration obligations. Backups are never applied automatically. Verify the encrypted snapshot with the separate recovery key and extract only to an isolated destination.
