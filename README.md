# @fuyu1993/dsh-cloud-sync

Move a DeepSeek Harness profile to another machine without rebuilding it: the
installed plugin bundles, their configuration and their disabled rows are
encrypted into one file in your own private GitHub Gist, and the other machine
applies that file automatically.

## What a snapshot holds

| Part | Detail |
| --- | --- |
| Bundles | Every dependency this profile installed, with the exact spec and version plus its on/off state. Shipped DSH bundles are omitted; they arrive with DSH itself. |
| Configuration | Every profile row whose configuration the profile overrides — the raw value the Loader runs. |
| Disabled rows | Rows inside those installed bundles that you switched off, so they stay off. |

Not included: sessions, workspaces, credentials, agent presets, anything outside
the profile, and this plugin's own row.

## Setup

1. Install the bundle and restart DeepSeek Harness once (a new bundle's panel
   appears after a restart), then open **Plugins → Cloud sync**.
2. Create a fine-grained GitHub token with **Gists: read and write**, and choose
   a passphrase of at least 8 characters. Save both. They are stored as a
   credential record on this machine, never in the profile patch and never in
   the upload.
3. Press **Upload**. The first upload creates a private gist and writes its id
   into the plugin configuration.
4. On the second machine install the same bundle, paste the **same token and
   passphrase**, paste the gist id, then press **Download and apply**.

Each start then compares the cloud snapshot with the live profile.

The second machine has to obtain this bundle first: publish it to npm and
install `@fuyu1993/dsh-cloud-sync`, or install the same directory there. The
snapshot never lists this plugin, so it cannot restore itself.

## Behaviour

- **Missing bundle** → installed through `pluginManager.installBundle`. DSH
  loads a package once per process, so the report says *restart required*.
- **Version differs** → upgraded through `updateBundle` when the profile saved a
  registry spec, otherwise installed from the recorded spec.
- **Configuration row with a live entry** → written with
  `configEditor.edit()`, so the plugin restarts with the restored configuration.
- **Configuration row whose plugin arrives after a restart** → kept in the
  pending queue under `$DSH_HOME/cloud-sync/state.json` and applied on the next
  start, or from the panel.
- **Local-path dependency** → reported as skipped; the directory exists only on
  the pushing machine.
- **Two consecutive automatic failures** → automation pauses and the panel
  offers *Resume*, so a stale token cannot fail on every start.

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `gistId` | `''` | Target gist. Empty creates one on the first upload. |
| `fileName` | `dsh-cloud-sync.json` | File inside the gist; other files are never touched. |
| `apiBaseUrl` | `https://api.github.com` | GitHub REST base, for GitHub Enterprise. |
| `autoApply` | `true` | Run the comparison and apply it shortly after start-up. |
| `autoInstall` | `true` | Let that pass install and upgrade bundles. |
| `applyConfigs` | `true` | Let that pass write configuration rows. |
| `autoPush` | `false` | Reserved; uploads are explicit in this version. |

Secrets are not settings: `POST /api/cloud-sync/credentials` stores the token
and passphrase as the credential record `cloud-sync/default`.

## Agent tools

| Tool | Use |
| --- | --- |
| `cloud_sync_status` | Readiness, what this profile holds, pending rows, last runs. |
| `cloud_sync_push` | Encrypt and upload the current profile. |
| `cloud_sync_pull` | Diff the cloud snapshot against this machine; `apply: true` executes the plan. |
| `cloud_sync_configure` | Change the non-secret settings; `resume: true` clears a pause and retries pending rows. |
| `cloud_sync_apply_pending` | Apply rows that were waiting for a restart. |

## Security model

- The gist body is AES-256-GCM under a scrypt-derived key. GitHub cannot read
  it, and neither can a leaked gist body without the passphrase.
- The token and passphrase never leave the machine except to be stored in the
  local credential store; `GET /api/cloud-sync/state` reports only whether they
  exist.
- Every HTTP route binds to loopback and every write requires a same-origin JSON
  request, so a page open in the browser cannot drive the sync.
- The snapshot still contains your API keys in plaintext *inside* the
  ciphertext. A weak passphrase is the weak point; pick a real one.

## Layout

```
index.js            Host plugin: tools, start-up pass, route registration
ui.js               Loopback API used by the panel
client.js           Browser panel on the bundle's configuration page
lib/crypto.js       scrypt + AES-256-GCM envelope
lib/gist.js         GitHub Gist REST client (read / create / patch)
lib/snapshot.js     What is collected, what a cloud file must be, how it diffs
lib/state.js        $DSH_HOME/cloud-sync/state.json
lib/service.js      Orchestration over pluginManager / configEditor / credentials
test/               Node test suite (crypto, diffing, end-to-end against a mock gist)
```

## Development

```sh
node --test          # 24 tests, no network
```

The end-to-end test starts a local GitHub-shaped HTTP server and drives the real
Gist client, the real encryption and the real diff/apply code against fake DSH
services, so `apiBaseUrl` can also point at a self-hosted GitHub Enterprise host.
