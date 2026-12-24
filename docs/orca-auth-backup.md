# Encrypted login backups on a headless Orca host

Enable `ORCA_AUTH_MAINTENANCE=1` as described in the [host setup](orca-auth-maintenance.md).

Backup is disabled until the Linux orcad owner sets `ORCA_AUTH_BACKUP_CONFIG`.
Use a native Linux host with procfs, `/usr/bin/age`, `/usr/bin/flock` and
`/usr/bin/gh`. Keep the recovery identity off the server. Create an independent
key with `age-keygen -o /secure/offline/identity` on the recovery machine.
Copy only the printed public recipient to the server.

## Configure the server

Create a dedicated, initialized, private GitHub repository for one Orca
profile. Only README.md, LICENSE, .gitignore and orca-authentication.age are
allowed at the root. Use a separate repository from AgentX. Configure the
server user's default github.com login in gh with contents read/write access
to that repository. The service runs gh from / with the user's HOME, without
inheriting token, host or debug overrides. Keep visibility private and restrict
who can change the default branch, contents and visibility.

Set umask 077. Create a local file outside the checkout in a private directory,
owned by the service user, mode 0600. Use the exact case of OWNER/REPO.
Replace the examples with the public age recipient, the registered Orca
managed account IDs and the expected email of the single active agy login.

```json
{
  "repo": "OWNER/orca-login-backup",
  "recipients": ["age1REPLACE_WITH_PUBLIC_RECIPIENT"],
  "codex": ["ORCA_MANAGED_ACCOUNT_ID"],
  "antigravity": { "accountId": "native", "email": "operator@example.invalid" }
}
```

Set `codex` to `"all"` to back up every signed-in host account and follow
later additions and removals without editing this file. Accounts that are
signed out, have lost their login file, use an API key or hold a login of
another identity are then left out so that the others stay backed up. An empty
snapshot is never published. A list of IDs is strict instead: any account
that cannot be read stops the backup.

Use `[]` for no Codex accounts or `null` for no Antigravity login. At least
one selection is required. Up to 64 Codex accounts and eight native age
recipients are supported. Every recipient can decrypt the entire snapshot.
The optional alternative to `email` is `refreshTokenSha256`, the lowercase
SHA-256 hex digest of the exact native refresh token, pinned locally by the
owner. A changed token then requires updating that pin. Local identity checks
detect mismatches without contacting the login providers.

For example, set this variable in the trusted orcad service environment and
start or restart that profile with its normal launcher.

```sh
export ORCA_AUTH_BACKUP_CONFIG="$HOME/.config/orca-private/backup.json"
```

The orcad host calls `createAuthBackup(host).run()` on changes and every
minute. The same method retries failures. An unchanged snapshot skips GitHub
until the hourly readback. The local receipt in the profile's private
`backup/` directory holds hashes and a verification time. A pending receipt
lets a retry recognize a write whose response was lost. GitHub stores raw age
ciphertext in `orca-authentication.age` on the default branch. Previous
commits retain older ciphertext, including versions encrypted to old keys.

Only host managed Codex subscription logins from marked homes and the active
Antigravity native file slot under `~/.gemini/antigravity-cli` are eligible.
Keyring, WSL, custom login roots, system Codex and saved agy vault entries
are outside this scope. Use regular, owner-only login files and owner-controlled
directories without symlinks or group/other write access. Files that are unsafe,
oversized or changed during collection stop publication, as do missing,
signed-out or mismatched accounts that were selected by ID.
The credential limit is 64 KiB each and the encrypted file limit is 960 KiB.

## Verify or extract offline

On a trusted machine download the raw file from a trusted revision, optionally
an older commit, into a private directory. Check its SHA-256 against a trusted
copy of the receipt's ciphertext hash when available. Anyone with a public
recipient can create a new encrypted file. Protect the source of the snapshot.
Use a trusted Orca checkout with installed dependencies on an offline Linux
machine. Keep the ciphertext and a single native age-keygen identity in
owner-only regular files. Prepare an existing, owner-only parent directory
for recovery. The destination must be new.

From the checkout root use this local module with the workspace TypeScript
runner. It returns counts only. Verification writes no login files.

```sh
pnpm --filter @orca/process-host exec tsx --conditions=orca-source -e '
  const { restoreAuthBackup } = require("../../main/orcad/auth-maintenance/backup/restore.ts")
  restoreAuthBackup({
    file: "/secure/offline/orca-authentication.age",
    identity: "/secure/offline/identity",
    verifyOnly: true
  }).then(console.log)
'
```

To extract, replace `verifyOnly: true` with `to: "/secure/offline/recovered"`.
A successful extraction creates `inventory.json` with the account metadata
and selected host ID, `codex-accounts/<id>/home/auth.json` with its ownership
marker, and the selected native login under `.gemini/antigravity-cli` with
the unified flag when applicable. Treat the entire output as live secrets.
Keep it isolated, stop token refresh on the old host before cutover, and
use the normal account management flow for registration. Recovery never edits
a profile database or switches an active login. Offline validation cannot
determine whether providers still accept the restored tokens.
