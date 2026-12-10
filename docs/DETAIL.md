# Cloud sync

Bring a DSH profile to another machine without rebuilding it by hand.

## What travels

One JSON file inside **your own private GitHub Gist**, encrypted with AES-256-GCM
under a passphrase you choose. The file carries:

- every plugin **bundle this profile installed**, with the exact spec and version
  `pnpm` would need, plus whether it is switched on;
- every **configuration row** the profile overrides — the raw value the Loader
  runs, including the configuration of third-party plugins;
- every **disabled row** inside those installed bundles, so a plugin you turned
  off stays off.

It does not carry session logs, workspaces, credentials, or anything about
files outside the profile. Bundles that ship with DSH itself are not listed,
because they arrive with DSH on the other machine.

## What is not in the gist

The GitHub token and the passphrase are **credential records on each machine**,
never fields of the payload and never part of the plugin's configuration row.
The gist body is ciphertext even for GitHub: without the passphrase it is
inconclusive bytes. A snapshot from a machine is still worth protecting — it
holds your API keys — so treat the passphrase as the secret it is.

## Day to day

1. Install this plugin, then restart DeepSeek Harness once — a newly installed
   bundle contributes its panel after a restart. Open **Plugins → Cloud sync**.
2. Paste a fine-grained GitHub token with the **Gists** read/write permission,
   and a passphrase of at least 8 characters. Save both.
3. Press **Upload**. The first upload creates a private gist and fills in its id.
4. On the other machine, install this plugin, paste the **same token and
   passphrase**, and either paste the gist id or press **Download and apply**
   after pasting it once.

After that, each start-up compares the cloud snapshot with the live profile:

- missing bundles are installed (they load after the next restart);
- configuration rows are written through the Loader, so the plugin in question
  restarts with its restored configuration;
- configuration for a plugin that only exists after a restart waits in the
  pending queue and is applied on the next start-up or with **Retry waiting
  rows**.

## Deliberate limits

- **Installing or upgrading a bundle needs a restart.** DSH loads a package once
  per process, so the plugin reports `restart required` instead of pretending the
  new code is live.
- **A local-path dependency is reported, not copied.** A bundle installed from a
  directory that exists only on the pushing machine is listed as skipped.
- **Two failures pause automation.** A broken token, a missing passphrase or an
  unreachable gist would otherwise fail on every start; after two consecutive
  failures the automatic pass stops and the panel offers **Resume**.
- **Only the gist's own file is touched.** The plugin reads and writes one named
  file; other files in the same gist are never listed or modified.
