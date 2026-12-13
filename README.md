# sidecar-plugin-remote

**Remote** (`plugin.remote`, v1.0.0, SDK `^1.2.0`) — a standalone remote-host inventory for Sidecar, inspired by Termix but with
no dependency on it. Nothing is proxied or tunnelled: Remote stores hosts, checks that they are reachable, and hands you the
right launch artifact (`ssh://` / `vnc://` / `https://` URI, `.rdp` / `.vnc` file, `ssh_config` block, CLI command).

Disabled by default. Permissions: `read`, `write`, `manage_settings`.

## Features

| Area | What it does |
| --- | --- |
| **Hosts** | SSH, SFTP, RDP, VNC and HTTPS targets with folder, tags, environment (`prod/staging/dev/lab/client`), pin, web-console URL, notes and optional links to a Contact and a Ticket (dropdowns come from `GET link-options`; empty if those plugins are disabled). |
| **Folders** | Nested tree with colour and host counts. Moves are cycle-checked (a folder can never become its own ancestor). Deleting a folder moves its children and hosts up one level. |
| **Probe** | Live reachability: TCP connect latency plus the first banner line (`SSH-2.0-…`, `RFB 003.008`) for SSH/SFTP/VNC/RDP, `HEAD` request (`HTTP <status>`, falling back to TCP) for HTTPS. 3 s per host, batches of up to 8 hosts under a shared 10 s deadline. Targets are always **stored hosts**, never request-supplied addresses. |
| **Launch** | `POST hosts/:id/launch` records the connect and returns `{ uri, cliCommand, host }`. RDP downloads a `.rdp` file; VNC offers a `.vnc` file. |
| **Export / import** | `~/.ssh/config` blocks (SSH/SFTP hosts), JSON export (no credentials) and JSON import (duplicates skipped, folders rebuilt). |
| **Credentials vault** | Reusable logins. **Administrator-only writes** (`manage_settings` and `securityLevel === 'administrator'`). Secret values (password or private key, ≤ 4096 bytes) live in `ctx.secrets` under `cred_<id>`; the API only ever returns `hasSecret`. Deleting a credential deletes its secret. At most 32 credentials (the `ctx.secrets` key limit). |
| **Snippets** | Saved commands with `{{variable}}` placeholders; the UI substitutes values live and copies the result. |
| **Audit log** | Launches, downloads, probes and deletions with actor and outcome; CSV export is formula-injection safe. |
| **Dashboard widget** | Total / Online / Offline / Pinned plus up to 5 pinned or recent hosts with Probe and Connect. |
| **AI context** | `remote-hosts-context` — host counts plus up to 25 hosts (name, hostname, port, protocol, environment, folder, last status/latency). Never usernames, notes, banners or credentials. |

The nav entry is `/p/plugin.remote`. No overlay is contributed, so the Sidecar AI companion keeps the bottom-right corner.

## Security notes

- Download bodies strip CR/LF/control characters from every interpolated field (RDP/VNC directives, `ssh_config` tokens), and
  hostnames/usernames are validated on input (no whitespace, control characters, slashes, or leading `-`).
- Download filenames are slugs (`[A-Za-z0-9._-]`), matching the host's attachment-header allowlist.
- Errors are fixed `{ "error": "<code>" }` answers; no SQL text, driver message or secret is ever returned.
- The probe makes an outbound connection from the Sidecar server to a host an operator has stored. Treat `write` access as the
  right to point the server at an address.

## API (27 routes)

`folders` (GET/POST, PUT/DELETE `:id`) · `hosts` (GET/POST, PUT/DELETE `:id`) · `hosts/:id/probe` · `hosts/probe-batch` ·
`hosts/:id/launch` · `hosts/:id/download/{rdp,vnc}` · `hosts/export/{ssh-config,json}` · `hosts/import/json` ·
`credentials` (GET/POST, PUT/DELETE `:id`, writes need `manage_settings`) · `snippets` (GET/POST, PUT/DELETE `:id`) ·
`audit` · `audit/export` · `link-options`.

## Layout

```
sidecar.plugin.json      manifest
index.tsx                client (imports only `react`)
server.ts                server (imports only `zod`)
migrations/0001_init.sql unqualified, idempotent tables: remote_folders, remote_credentials, remote_hosts, remote_snippets, remote_audit_log
dist/assets/nav-icon.svg monochrome nav icon
```

Install it from the folder in Sidecar's plugin settings, then enable it.
