/**
 * "Remote" — CLIENT HALF (`index.tsx`) of a standalone SDK 1.2 runtime plugin (`plugin.remote`).
 *
 * Imports ONLY `react` (no icon library, no CSS/image imports): every icon is an inline glyph, styling is inline styles plus
 * one scoped `<style>` block (Tailwind does not scan external plugin repos) and the host classes `app-panel`,
 * `app-primary-button`, `app-secondary-button`, `app-input`. No overlay is contributed (the bottom-right corner belongs to
 * the Sidecar AI companion).
 *
 * Contributions: `pages` (`remote-home`, the full inventory) and `dashboardWidgets` (`remote-summary`).
 * Every data call is a same-origin `fetch` against `/api/p/plugin.remote/...`. Credential secrets are WRITE-ONLY here: the
 * UI only ever learns `hasSecret`.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { ClipboardEvent as ReactClipboardEvent, CSSProperties, DragEvent, FormEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';

/* -------------------------------------------------------------------------- */
/* Shapes + constants                                                         */
/* -------------------------------------------------------------------------- */

const PROTOCOLS = ['ssh', 'sftp', 'rdp', 'vnc', 'https'] as const;
type Protocol = (typeof PROTOCOLS)[number];
const ENVIRONMENTS = ['prod', 'staging', 'dev', 'lab', 'client'] as const;
type Environment = (typeof ENVIRONMENTS)[number];

const DEFAULT_PORTS: Record<Protocol, number> = { ssh: 22, sftp: 22, rdp: 3389, vnc: 5900, https: 443 };
const PROTOCOL_COLOR: Record<Protocol, string> = { ssh: '#22c55e', sftp: '#06b6d4', rdp: '#3b82f6', vnc: '#a855f7', https: '#f59e0b' };
const ENV_COLOR: Record<string, string> = { prod: '#ef4444', staging: '#f59e0b', dev: '#22c55e', lab: '#a855f7', client: '#3b82f6' };
const FOLDER_COLORS = ['#3b82f6', '#22c55e', '#f59e0b', '#ef4444', '#a855f7', '#06b6d4', '#ec4899', '#94a3b8'];

type Host = {
    id: string; name: string; hostname: string; port: number; protocol: Protocol; username: string;
    folderId: string | null; credentialId: string | null; credentialName: string | null; credentialUsername: string;
    tags: string[]; environment: string; pinned: boolean; webUrl: string; notes: string;
    contactId: string | null; ticketId: string | null;
    lastStatus: 'online' | 'offline' | 'unknown'; lastLatencyMs: number | null; lastBanner: string | null;
    lastCheckedAt: string | null; lastConnectedAt: string | null; connectCount: number;
};
type Folder = { id: string; name: string; parentId: string | null; color: string; sortOrder: number; hostCount: number };
type Credential = {
    id: string; name: string; username: string; authType: 'password' | 'key'; keyType: string | null;
    notes: string; hasSecret: boolean; hostCount: number;
};
type Snippet = {
    id: string; name: string; category: string; command: string; description: string;
    variables: string[]; protocols: string[]; tags: string[];
};
type AuditEntry = {
    id: string; hostName: string; protocol: string; action: string; actorName: string; actorId: string;
    outcome: string; detail: string; createdAt: string;
};
type LinkOptions = {
    contacts: { id: string; name: string; email: string }[];
    tickets: { id: string; ticketNumber: number | string | null; title: string; status: string }[];
};
type HostDraft = {
    name: string; hostname: string; port: number; protocol: Protocol; username: string; folderId: string; credentialId: string;
    environment: Environment; tags: string; webUrl: string; contactId: string; ticketId: string; notes: string; pinned: boolean;
};
type Launch = { uri: string; cliCommand: string; host: Host };
type PageProps = { subpath?: string; apiBase?: string };
type WidgetProps = { apiBase?: string };

const DEFAULT_API_BASE = '/api/p/plugin.remote';
const PAGE_HREF = '/p/plugin.remote';

/* -------------------------------------------------------------------------- */
/* API helpers                                                                */
/* -------------------------------------------------------------------------- */

class ApiError extends Error {
    constructor(readonly status: number, readonly code: string) { super(code); }
}

const ERROR_TEXT: Record<string, string> = {
    forbidden: 'Administrators only.', invalid_input: 'Some fields are invalid.', not_found: 'Not found — it may have been removed.',
    folder_cycle: 'A folder cannot be moved inside itself or one of its sub-folders.', limit_reached: 'Limit reached.',
    secret_limit: 'The credential vault is full (32 secrets).', unknown_folder: 'That folder no longer exists.',
    unknown_credential: 'That credential no longer exists.', wrong_protocol: 'This host uses a different protocol.',
    folder_too_deep: 'Folders can be nested at most 8 levels deep.', invalid_folder_graph: 'The import file has an invalid folder structure (unknown parent or cycle).',
    import_too_large: 'Import file exceeds the 240 KB limit. Split it into smaller files and import them one at a time.',
    rate_limited: 'Too many reachability checks are running. Try again in a moment.',
    unavailable: 'The service is unavailable right now.', unauthenticated: 'Please sign in again.',
    admin_trust_required: 'An administrator must trust this host’s SSH fingerprint before a vaulted credential can be used.',
    passphrase_invalid: 'Incorrect private key passphrase. Please try again.',
    credential_mismatch: 'Stored credential type does not match its secret. Update it in Credentials Vault.',
    input_backpressure: 'Terminal input is backed up. Slow down and try again.',
    session_closed: 'The terminal session was closed.',
};
const describeError = (error: unknown): string => {
    const code = error instanceof ApiError ? error.code : '';
    return ERROR_TEXT[code] ?? 'Something went wrong. Please try again.';
};

const request = async (base: string, path: string, init?: RequestInit): Promise<Response> => {
    const response = await fetch(`${base}/${path}`, {
        ...init, credentials: 'same-origin', cache: 'no-store',
        headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers },
    });
    if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: unknown } | null;
        throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : 'unavailable');
    }
    return response;
};
const api = async <T,>(base: string, path: string, method = 'GET', body?: unknown): Promise<T> =>
    (await request(base, path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json() as Promise<T>;

const saveBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url; anchor.download = filename; anchor.rel = 'noopener';
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
};
const download = async (base: string, path: string, fallback: string) => {
    const response = await request(base, path, { headers: { accept: '*/*' } });
    const name = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? fallback;
    saveBlob(await response.blob(), name);
};

const copyText = async (text: string): Promise<boolean> => {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back */ }
    try {
        const area = document.createElement('textarea');
        area.value = text; area.style.position = 'fixed'; area.style.opacity = '0';
        document.body.appendChild(area); area.select();
        const done = document.execCommand('copy'); area.remove(); return done;
    } catch { return false; }
};

/** Opens a launch result: RDP downloads its .rdp, web consoles open a tab, everything else hands the URI to the OS. */
const openLaunch = async (base: string, launch: Launch) => {
    const { host } = launch;
    if (host.protocol === 'rdp') return download(base, `hosts/${host.id}/download/rdp`, 'host.rdp');
    if (host.protocol === 'https') { window.open(launch.uri, '_blank', 'noopener,noreferrer'); return; }
    window.location.href = launch.uri;
};

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

const bare = (hostname: string) => hostname.replace(/^\[/, '').replace(/\]$/, '');
const quoteArg = (value: string) => (/^[A-Za-z0-9._@:/+=,%-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);
/** Mirrors the server: bracketed IPv6 is normalised first (hex/colons only), then DNS/IPv4 names that never start with '-'. */
const IPV6_RE = /^(?=(?:[^:]*:){2})[0-9A-Fa-f:]+$/;
const isValidHostname = (value: string): boolean => {
    if (value.length < 1 || value.length > 255) return false;
    if (value.startsWith('[') || value.endsWith(']')) return value.startsWith('[') && value.endsWith(']') && value.length <= 47 && IPV6_RE.test(value.slice(1, -1));
    return /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(value) || (value.length <= 45 && IPV6_RE.test(value));
};
const effectiveUser = (host: Pick<Host, 'username' | 'credentialUsername'>) => host.username || host.credentialUsername || '';

const cliFor = (host: Pick<Host, 'protocol' | 'hostname' | 'port' | 'username' | 'credentialUsername' | 'webUrl'>): string => {
    const user = effectiveUser(host);
    const target = user ? `${user}@${bare(host.hostname)}` : bare(host.hostname);
    switch (host.protocol) {
        case 'ssh': return `ssh${host.port === 22 ? '' : ` -p ${host.port}`} -- ${quoteArg(target)}`;
        case 'sftp': return `sftp${host.port === 22 ? '' : ` -P ${host.port}`} -- ${quoteArg(target)}`;
        case 'rdp': return `mstsc /v:${quoteArg(`${bare(host.hostname)}:${host.port}`)}`;
        case 'vnc': return `vncviewer ${quoteArg(`${bare(host.hostname)}::${host.port}`)}`;
        default: return `curl -I ${quoteArg(host.webUrl || `https://${bare(host.hostname)}:${host.port}`)}`;
    }
};

const uriFor = (draft: { protocol: Protocol; hostname: string; port: number; username: string }): string => {
    const host = bare(draft.hostname).includes(':') ? `[${bare(draft.hostname)}]` : bare(draft.hostname);
    const user = draft.username ? `${encodeURIComponent(draft.username)}@` : '';
    const port = draft.port === DEFAULT_PORTS[draft.protocol] ? '' : `:${draft.port}`;
    return draft.protocol === 'https' ? `https://${host}${port}` : `${draft.protocol}://${user}${host}${port}`;
};

/** `[protocol://][user@]host[:port]` -> pieces (null when it does not look like a host). */
const parseQuick = (text: string, fallback: Protocol) => {
    let rest = text.trim(); let protocol = fallback;
    const scheme = /^([a-z]+):\/\//i.exec(rest);
    if (scheme) {
        const wanted = scheme[1]!.toLowerCase();
        if ((PROTOCOLS as readonly string[]).includes(wanted)) protocol = wanted as Protocol;
        rest = rest.slice(scheme[0].length);
    }
    rest = rest.replace(/\/.*$/, '');
    let username = '';
    const at = rest.lastIndexOf('@');
    if (at >= 0) { username = rest.slice(0, at); rest = rest.slice(at + 1); }
    let port = DEFAULT_PORTS[protocol];
    const portMatch = /^(.*):(\d{1,5})$/.exec(rest);
    if (portMatch && !(rest.includes(':') && !rest.startsWith('[') && rest.split(':').length > 2)) {
        rest = portMatch[1]!; port = Number(portMatch[2]);
    }
    if (!isValidHostname(rest) || port < 1 || port > 65535) return null;
    if (username && !/^(?!-)[A-Za-z0-9._@\\-]{1,128}$/.test(username)) return null;
    return { protocol, hostname: rest, port, username };
};

const ago = (iso: string | null): string => {
    if (!iso) return 'never';
    const diff = Date.now() - Date.parse(iso);
    if (!Number.isFinite(diff)) return 'unknown';
    const s = Math.max(0, Math.round(diff / 1000));
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86400)}d ago`;
};

const statusOf = (host: Host) =>
    host.lastStatus === 'online' ? { color: '#22c55e', label: `Online · ${host.lastLatencyMs ?? 0}ms` }
        : host.lastStatus === 'offline' ? { color: '#ef4444', label: 'Offline' }
            : { color: '#94a3b8', label: 'Unchecked' };

const substitute = (command: string, values: Record<string, string>) =>
    command.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,31})\s*\}\}/g, (whole, name: string) => (values[name] ? values[name]! : whole));

/* -------------------------------------------------------------------------- */
/* Styles                                                                     */
/* -------------------------------------------------------------------------- */

const CSS = `
.rmt{--rmt-line:#94a3b838;--rmt-soft:#94a3b815;--rmt-muted:#526277;--rmt-accent:#1d4ed8;--rmt-danger:#b91c1c;--rmt-surface:#fff;min-width:0;max-width:100%;font-size:14px;line-height:1.5;overflow-wrap:anywhere;container:remote / inline-size}
.dark .rmt{--rmt-muted:#a2b1c7;--rmt-accent:#93c5fd;--rmt-danger:#fda4af;--rmt-surface:#131820}
.rmt *{box-sizing:border-box;min-width:0}
.rmt :is(button,a,input,select,textarea){max-width:100%}
.rmt :is(button,a){cursor:pointer;white-space:normal}
.rmt button:disabled{cursor:not-allowed;opacity:.55}
.rmt :focus-visible{outline:2px solid #60a5fa;outline-offset:2px}
.rmt-shell{display:grid;grid-template-columns:248px minmax(0,1fr);gap:18px;align-items:start}
.rmt-side,.rmt-main,.rmt-card,.rmt-body,.rmt-field{display:flex;flex-direction:column;gap:14px}
.rmt-side{padding:14px;gap:16px}
.rmt-side>div+div{padding-top:12px;border-top:1px solid var(--rmt-line)}
.rmt-files,.rmt-side .rmt-pills{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
.rmt-files button:first-child{grid-column:1/-1}
.rmt-files button,.rmt-actions :is(button,a),.rmt-table button,.rmt-mini :is(button,a){min-height:32px;font-size:12px;padding:5px 8px;line-height:1.35;border-radius:8px}
.rmt-pills,.rmt-bar,.rmt-actions,.rmt-tabs,.rmt-tags,.rmt-between{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.rmt-between{justify-content:space-between}
.rmt-pill,.rmt-icon,.rmt-tab,.rmt-choice{background:transparent;border:0;color:inherit;border-radius:7px;font-size:13px}
.rmt-pill{border:1px solid var(--rmt-line);padding:5px 8px;font-size:12px}
.rmt-side .rmt-pill,.rmt-choice,.rmt-row{display:flex;align-items:center;gap:5px}
.rmt-pill b,.rmt-choice b{margin-left:auto;font-size:11px;font-weight:600;color:var(--rmt-muted);font-variant-numeric:tabular-nums}
.rmt :is(.rmt-pill,.rmt-row,.rmt-tab,.rmt-icon):hover,.rmt-table tbody tr:hover{background:var(--rmt-soft)}
.rmt .rmt-pill[aria-pressed=true],.rmt .rmt-row[aria-current=true]{background:#3b82f61c;border-color:#3b82f677;color:var(--rmt-accent)}
.rmt-h,.rmt-table th{font-size:11px;font-weight:650;letter-spacing:.08em;text-transform:uppercase;color:var(--rmt-muted);margin:0}
.rmt-row{border-radius:7px;padding:2px 4px;gap:2px}
.rmt-choice{flex:1;text-align:left;padding:5px 3px}
.rmt-branches{flex:none;align-self:stretch;background:repeating-linear-gradient(90deg,transparent 4px,var(--rmt-line) 4px 5px,transparent 5px 10px)}
.rmt-icon{color:var(--rmt-muted);padding:3px;min-width:24px}
.rmt-tabs{border-bottom:1px solid var(--rmt-line);gap:2px}
.rmt-tab{color:var(--rmt-muted);padding:9px 12px;border-radius:7px 7px 0 0;border-bottom:2px solid transparent;font-weight:600}
.rmt-tab[aria-selected=true]{color:var(--rmt-accent);border-bottom-color:#3b82f6;background:#3b82f60c}
.rmt-bar .app-input{width:auto;min-width:0}
.rmt-bar select{max-width:min(100%,200px);text-overflow:ellipsis}
.rmt-grow{flex:1 1 180px}
.rmt-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(310px,100%),1fr));gap:12px}
.rmt-card{border:1px solid var(--rmt-line);border-radius:14px;padding:15px;gap:10px;background:var(--rmt-surface);transition:border-color .15s}
.rmt-card:is(:hover,:focus-within){border-color:#3b82f688}
.rmt-badge,.rmt-tag{display:inline-flex;align-items:center;max-width:100%;border-radius:6px;padding:2px 7px;font-size:11px;background:var(--rmt-soft)}
.rmt-badge{font-weight:650;border:1px solid color-mix(in srgb,currentColor 30%,transparent);background:color-mix(in srgb,currentColor 9%,transparent)}
.rmt-tone{color:color-mix(in srgb,var(--tone) 68%,#081226)}
.dark .rmt-tone{color:color-mix(in srgb,var(--tone) 68%,white)}
.rmt-tags{gap:5px}
.rmt-tags:empty{display:none}
.rmt-linked{color:var(--rmt-accent);background:#3b82f61a;border-radius:20px}
.rmt-dot{width:8px;height:8px;border-radius:50%;flex:none;display:inline-block}
.rmt-truncate{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rmt-banner{margin-top:8px;border-left:2px solid var(--rmt-line);padding-left:8px}
.rmt-actions{gap:6px;margin-top:auto;padding-top:10px;border-top:1px solid var(--rmt-line)}
.rmt-host-actions{display:grid;grid-template-columns:1.35fr 1fr 1fr}
.rmt-host-actions>*{height:100%}
.rmt .rmt-danger{color:var(--rmt-danger)}
.rmt .rmt-danger:hover{background:#f43f5e1c;border-color:#f43f5e77}
.rmt-muted{color:var(--rmt-muted)}
.rmt-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
.rmt-modal.app-panel{margin:auto;width:calc(100% - 24px);max-width:560px;max-height:85dvh;padding:0;color:inherit;overflow:hidden;box-shadow:0 24px 90px #02061766}
.rmt-modal[open]{display:flex;flex-direction:column}
.rmt-modal::backdrop{background:#020617a8;backdrop-filter:blur(5px)}
.rmt-modal-head{padding:14px 18px;border-bottom:1px solid var(--rmt-line);flex:none}
.rmt-modal-head h2{flex:1;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.rmt-body{overflow-y:auto;overscroll-behavior:contain;padding:18px;min-height:0}
.rmt-body>*{flex:none}
.rmt-body form>div,.rmt-body .rmt-field>div{flex-wrap:wrap}
.rmt-field{gap:5px;font-size:12px;font-weight:500}
.rmt-field .app-input{width:100%;font-weight:400}
.rmt-field textarea{resize:vertical}
.rmt-two,.rmt-vars{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.rmt-vars{grid-template-columns:repeat(auto-fit,minmax(min(135px,100%),1fr))}
.rmt-vars .rmt-muted{color:var(--rmt-accent)}
.rmt-table{width:100%;border-collapse:collapse;font-size:13px;table-layout:fixed;text-align:left}
.rmt-table th,.rmt-table td{padding:11px 9px;border-bottom:1px solid var(--rmt-line);vertical-align:middle}
.rmt-table th{background:var(--rmt-soft)}
.rmt-table th:last-child{width:19%}
.rmt-table time{font-size:12px;font-variant-numeric:tabular-nums}
.rmt-pre{background:#090f1b;color:#dce9ff;border:1px solid #334155;border-radius:9px;padding:12px;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.7;margin:0}
.rmt-command{border-radius:9px;background:#090f1b}
.rmt-command .rmt-pre{border:0}
.rmt-command .rmt-h{padding:8px 12px;color:#8cded3;border-bottom:1px solid #243147}
.rmt-note{border-radius:8px;padding:9px 12px;font-size:13px;border:1px solid var(--rmt-line)}
.rmt-drop{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border:1px dashed var(--rmt-line);border-radius:8px;background:var(--rmt-soft);transition:border-color .15s,background .15s}
.rmt-drop-active{border-color:#3b82f6;background:#3b82f618}
.rmt-error{border-color:#ef444477;background:#ef44441a}
.rmt-info{border-color:#10b98166;background:#10b98114}
.rmt-empty{text-align:center;padding:32px 14px;color:var(--rmt-muted);margin:0}
.rmt-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));padding:10px 0;background:var(--rmt-soft);border-radius:10px;text-align:center;font-variant-numeric:tabular-nums}
.rmt-stats>div+div{border-left:1px solid var(--rmt-line)}
.rmt-mini{display:flex;align-items:center;gap:8px;padding:8px 0;border-top:1px solid var(--rmt-line)}
.rmt a:hover{text-decoration:underline}
@media(max-width:919px){.rmt-shell{grid-template-columns:minmax(0,1fr)}}
@container remote (max-width:860px){
 .rmt-shell{grid-template-columns:minmax(0,1fr)}
 .rmt-side{display:grid;grid-template-columns:1fr 1fr}
 .rmt-side>button,.rmt-files{grid-column:1/-1}
 .rmt-side>div:nth-child(3){border:0;padding:0}
 .rmt-files{grid-template-columns:repeat(3,1fr)}
 .rmt-files button:first-child{grid-column:auto}
}
@container remote (max-width:1050px){
 .rmt-table,.rmt-table tbody,.rmt-table tr{display:block}
 .rmt-table thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
 .rmt-table tr{padding:10px 14px;border-bottom:1px solid var(--rmt-line)}
 .rmt-table td{display:grid;grid-template-columns:85px minmax(0,1fr);gap:8px;border:0;padding:3px 0;text-align:left}
 .rmt-table td::before{content:attr(data-label);color:var(--rmt-muted);font-size:12px}
 .rmt-table td>*{justify-self:start}
 .rmt-table td.rmt-tools{display:flex;gap:6px;justify-content:flex-end}
}
@container remote (max-width:510px){
 .rmt-side{display:flex}
 .rmt-files{grid-template-columns:1fr 1fr}
 .rmt-files button:first-child{grid-column:1/-1}
 .rmt-tab{padding:8px 6px;font-size:12px}
 .rmt-bar .rmt-grow{flex-basis:100%}
 .rmt-bar select{flex:1 1 110px;max-width:100%}
}
@container remote (max-width:320px){
 .rmt-mini{flex-wrap:wrap}
 .rmt-mini>div{flex-basis:calc(100% - 20px)}
 .rmt-host-actions,.rmt-stats{grid-template-columns:1fr 1fr}
}
@media(max-width:520px){.rmt-two{grid-template-columns:minmax(0,1fr)}}
.rmt-ssh-actions{grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.rmt-ssh-actions>button:first-child{grid-column:1/-1}
@container remote (max-width:320px){.rmt-ssh-actions{grid-template-columns:repeat(2,minmax(0,1fr))}}
.rmt-shell-terminal{grid-template-columns:minmax(0,1fr)}
.rmt-shell-terminal>.rmt-side{display:none}
.rmt-termbox{--t-bg:#080e19;--t-fg:#e1ebfa;--t-cur:#99f6e4;display:flex;flex-direction:column;gap:10px;height:calc(100dvh - var(--term-top,220px));min-height:320px}
.rmt-termbox-exp,.rmt-termbox:fullscreen{height:100dvh;padding:10px;background:var(--rmt-surface)}
.rmt-termbox-exp{position:fixed;inset:0;z-index:100}
.rmt-sess{display:flex;align-items:center;gap:6px;overflow-x:auto;flex:none;padding:4px;scrollbar-width:thin}
.rmt-sess>.rmt-pill{flex:none;white-space:nowrap}
.rmt-stab{display:flex;align-items:center;gap:2px;flex:none;max-width:min(80%,260px);padding:4px 6px 4px 10px;border:1px solid var(--rmt-line);border-radius:9px;color:var(--rmt-muted)}
.rmt-stab:hover{background:var(--rmt-soft)}
.rmt-stab[aria-selected=true]{border-color:#3b82f699;background:#3b82f61c;color:var(--rmt-accent);box-shadow:inset 0 -2px #3b82f6}
.rmt-stab .rmt-icon{flex:none}
.rmt-stab .rmt-stab-main{display:flex;align-items:center;gap:6px;min-width:0;background:transparent;border:0;color:inherit;font-size:13px;padding:3px 2px;white-space:nowrap}
.rmt-stab .rmt-stab-main span.rmt-stab-name{overflow:hidden;text-overflow:ellipsis;font-weight:600}
.rmt-stab .rmt-stab-sub{color:var(--rmt-muted);font-size:11px;overflow:hidden;text-overflow:ellipsis;max-width:90px}
.rmt-pulse{animation:rmt-pulse 1s ease-in-out infinite}
@keyframes rmt-pulse{50%{opacity:.35}}
.rmt-ttool,.rmt-toolgroup{display:flex;flex-wrap:wrap;align-items:center;gap:7px}
.rmt-ttool{justify-content:space-between;flex:none}
@media(max-height:520px){.rmt-termbox .rmt-ttool{max-height:30dvh;overflow-y:auto;padding:4px}}
.rmt-toolgroup:first-child{flex:1 1 310px}
.rmt-toolgroup:first-child>.rmt-truncate{flex:1 1 120px}
.rmt-ttool :is(button,select){min-height:33px;font-size:12px;padding:5px 10px;border-radius:8px;width:auto;white-space:nowrap}
.rmt-ttool select.app-input{width:155px;text-overflow:ellipsis}
.rmt-term{position:relative;flex:1 0 160px;background:var(--t-bg);border:1px solid #334155;border-radius:11px;overflow:hidden;color-scheme:dark}
.rmt-term:focus-within{border-color:#60a5fa;box-shadow:0 0 0 3px #3b82f62b}
.rmt-term-scroll{position:absolute;right:1px;top:10px;bottom:10px;width:14px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#526682 transparent}
.rmt-term-scroll:hover{scrollbar-color:#849aba transparent}
.rmt-term-scr{position:absolute;inset:12px 18px 12px 14px;overflow:hidden;outline:none;cursor:text;color:var(--t-fg);font-family:ui-monospace,SFMono-Regular,"Cascadia Mono",Menlo,Consolas,"Liberation Mono",monospace;font-size:13px;line-height:17px;font-variant-ligatures:none;overflow-wrap:normal;word-break:normal}
.rmt .rmt-term-scr:focus-visible{outline:none}
.rmt-term-rows ::selection{background:#315887;color:white}
.rmt-term-rows{white-space:pre;user-select:text;-webkit-user-select:text}
.rmt-term-row{height:17px;white-space:pre;overflow:hidden}
.rmt-term-probe{position:absolute;left:0;top:0;display:block;visibility:hidden;white-space:pre;pointer-events:none}
.rmt-term-rows .tb{font-weight:700}
.rmt-term-rows .td{opacity:.6}
.rmt-term-rows .ti{font-style:italic}
.rmt-term-rows .tu{text-decoration:underline}
.rmt-cur{display:inline-block;width:1ch;vertical-align:top;background:var(--t-cur);color:var(--t-bg)}
.rmt-term-scr:focus .rmt-cur{animation:rmt-blink 1.3s steps(1,end) infinite}
.rmt-term-scr:not(:focus) .rmt-cur{background:transparent;color:inherit;outline:1px solid var(--t-cur);outline-offset:-1px}
@keyframes rmt-blink{0%,64%{opacity:1}65%,100%{opacity:.3}}
@media(prefers-reduced-motion:reduce){.rmt-term-scr:focus .rmt-cur,.rmt-pulse{animation:none}}
.rmt-term-ovl{overflow:auto;position:absolute;inset:0;z-index:2;display:flex;align-items:center;justify-content:center;padding:16px;background:#0b1120d9;color:#e2e8f0;text-align:center}
.rmt-term-ovl>div{margin:auto;max-width:440px;display:flex;flex-direction:column;gap:10px;align-items:center}
.rmt-term-end{position:absolute;left:0;right:0;bottom:0;z-index:2;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;background:#111a2eee;color:#e2e8f0;border-top:1px solid #334155;font-size:13px}
.rmt-welcome{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:clamp(24px,6vw,72px) 16px;text-align:center}
.rmt-welcome p{margin:0;max-width:46ch}
.rmt-welcome .rmt-pills{justify-content:center;max-width:min(100%,600px)}
.rmt-launch{padding:7px 12px;border-radius:20px;background:var(--rmt-soft)}
.rmt-launch:hover{border-color:var(--rmt-accent);color:var(--rmt-accent)}
.rmt-ssh-form{display:flex;flex-direction:column;gap:14px}
.rmt-ssh-form .rmt-pills .rmt-pill{flex:1;padding:8px;font-weight:600}
.rmt-ssh-form .rmt-error{border-left:4px solid #dc2626;background:#ef444418}
.rmt-ssh-form .rmt-error strong:first-child{display:block;color:var(--rmt-danger);font-size:14px;margin-bottom:4px}
.rmt-fingerprint{display:grid;gap:6px}
.rmt-fingerprint code{font-size:13px;user-select:all;line-height:1.65}
.rmt-fingerprint button{color:var(--rmt-accent);padding:4px 9px}
.rmt-modal :is(button,input):focus-visible{outline:2px solid var(--rmt-accent);outline-offset:2px}
.rmt-term-live{position:absolute;right:14px;bottom:12px;z-index:3;font-size:12px;padding:3px 10px}
`;

const panelPad: CSSProperties = { padding: 14 };

/* -------------------------------------------------------------------------- */
/* Shared UI                                                                  */
/* -------------------------------------------------------------------------- */

function Modal({ title, onClose, children, width }: { title: string; onClose: () => void; children: ReactNode; width?: number }) {
    const ref = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        const dialog = ref.current!;
        dialog.showModal();
        (dialog.querySelector<HTMLElement>('[data-initial-focus]') ?? dialog.querySelector<HTMLElement>('input:not([type=hidden]), textarea, [data-cancel]'))?.focus();
        return () => dialog.close();
    }, []);
    return (
        <dialog ref={ref} className="app-panel rmt-modal" aria-label={title} style={{ maxWidth: width }}
            onCancel={onClose} onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
            <div className="rmt-between rmt-modal-head">
                <h2 style={{ margin: 0, fontSize: 17 }} title={title}>{title}</h2>
                <button type="button" className="rmt-icon" onClick={onClose} aria-label="Close">✕</button>
            </div>
            <div className="rmt-body">{children}</div>
        </dialog>
    );
}

const tone = (color: string) => ({ '--tone': color } as CSSProperties);

const Field = ({ label, children }: { label: string; children: ReactNode }) => (
    <label className="rmt-field"><span className="rmt-muted">{label}</span>{children}</label>
);

function Note({ kind, children }: { kind: 'error' | 'info'; children: ReactNode }) {
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (kind === 'error' && ref.current?.closest('dialog')) ref.current.scrollIntoView({ block: 'nearest' });
    }, [kind, children]);
    return (
        <div ref={ref} className={`rmt-note ${kind === 'error' ? 'rmt-error' : 'rmt-info'}`} role={kind === 'error' ? 'alert' : 'status'}>{children}</div>
    );
}

const StatusDot = ({ host }: { host: Host }) => {
    const status = statusOf(host);
    return <span className="rmt-dot" style={{ background: status.color, boxShadow: host.lastStatus === 'online' ? `0 0 6px ${status.color}` : undefined }} title={status.label} />;
};

/* -------------------------------------------------------------------------- */
/* Folder tree helpers                                                        */
/* -------------------------------------------------------------------------- */

const MAX_FOLDER_DEPTH = 8;
const MAX_IMPORT_BYTES = 240 * 1024;
type FlatFolder = Folder & { depth: number };
const flattenFolders = (folders: Folder[]): FlatFolder[] => {
    const byParent = new Map<string | null, Folder[]>();
    for (const folder of folders) {
        const key = folder.parentId && folders.some(f => f.id === folder.parentId) ? folder.parentId : null;
        byParent.set(key, [...(byParent.get(key) ?? []), folder]);
    }
    const out: FlatFolder[] = [];
    const visited = new Set<string>();
    const walk = (parent: string | null, depth: number) => {
        for (const folder of (byParent.get(parent) ?? []).sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))) {
            if (visited.has(folder.id)) continue;
            visited.add(folder.id);
            // The server allows MAX_FOLDER_DEPTH levels; anything deeper (legacy data) is still listed, indented at the last level.
            out.push({ ...folder, depth: Math.min(depth, MAX_FOLDER_DEPTH - 1) }); walk(folder.id, depth + 1);
        }
    };
    walk(null, 0);
    return out;
};
const descendantIds = (folders: Folder[], id: string): Set<string> => {
    const ids = new Set<string>([id]);
    let grew = true;
    while (grew) {
        grew = false;
        for (const folder of folders) if (folder.parentId && ids.has(folder.parentId) && !ids.has(folder.id)) { ids.add(folder.id); grew = true; }
    }
    return ids;
};

/* -------------------------------------------------------------------------- */
/* Modals                                                                     */
/* -------------------------------------------------------------------------- */

function FolderModal({ folders, folder, onClose, onSave }: {
    folders: Folder[]; folder: Folder | null; onClose: () => void;
    onSave: (value: { name: string; parentId: string | null; color: string }) => Promise<void>;
}) {
    const [name, setName] = useState(folder?.name ?? '');
    const [parentId, setParentId] = useState(folder?.parentId ?? '');
    const [color, setColor] = useState(folder?.color ?? FOLDER_COLORS[0]!);
    const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
    const blocked = folder ? descendantIds(folders, folder.id) : new Set<string>();
    const submit = async (event: FormEvent) => {
        event.preventDefault(); setBusy(true); setError('');
        try { await onSave({ name: name.trim(), parentId: parentId || null, color }); } catch (e) { setError(describeError(e)); setBusy(false); }
    };
    return (
        <Modal title={folder ? 'Edit folder' : 'New folder'} onClose={onClose} width={440}>
            <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {error ? <Note kind="error">{error}</Note> : null}
                <Field label="Name"><input className="app-input" value={name} maxLength={80} required onChange={e => setName(e.target.value)} /></Field>
                <Field label="Parent folder">
                    <select className="app-input" value={parentId} onChange={e => setParentId(e.target.value)}>
                        <option value="">— Top level —</option>
                        {flattenFolders(folders).filter(f => !blocked.has(f.id)).map(f => <option key={f.id} value={f.id}>{'  '.repeat(f.depth)}{f.name}</option>)}
                    </select>
                </Field>
                <div className="rmt-field"><span className="rmt-muted">Color</span>
                    <div style={{ display: 'flex', gap: 8 }}>
                        {FOLDER_COLORS.map(c => (
                            <button key={c} type="button" aria-label={`Color ${c}`} aria-pressed={color === c} onClick={() => setColor(c)}
                                style={{ width: 24, height: 24, borderRadius: '50%', background: c, cursor: 'pointer', border: color === c ? '2px solid #fff' : '2px solid transparent' }} />
                        ))}
                    </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" className="app-secondary-button" onClick={onClose}>Cancel</button>
                    <button type="submit" className="app-primary-button" disabled={busy || !name.trim()}>{busy ? 'Saving…' : 'Save'}</button>
                </div>
            </form>
        </Modal>
    );
}

const emptyDraft = (folderId = ''): HostDraft => ({
    name: '', hostname: '', port: 22, protocol: 'ssh', username: '', folderId, credentialId: '', environment: 'prod',
    tags: '', webUrl: '', contactId: '', ticketId: '', notes: '', pinned: false,
});
const draftFromHost = (host: Host): HostDraft => ({
    name: host.name, hostname: host.hostname, port: host.port, protocol: host.protocol, username: host.username,
    folderId: host.folderId ?? '', credentialId: host.credentialId ?? '', environment: (ENVIRONMENTS as readonly string[]).includes(host.environment) ? host.environment as Environment : 'prod',
    tags: host.tags.join(', '), webUrl: host.webUrl, contactId: host.contactId ?? '', ticketId: host.ticketId ?? '', notes: host.notes, pinned: host.pinned,
});

function HostModal({ base, host, initial, folders, credentials, onClose, onSave }: {
    base: string; host: Host | null; initial: HostDraft; folders: Folder[]; credentials: Credential[];
    onClose: () => void; onSave: (draft: HostDraft) => Promise<void>;
}) {
    const [draft, setDraft] = useState<HostDraft>(initial);
    const [links, setLinks] = useState<LinkOptions>({ contacts: [], tickets: [] });
    const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
    const set = <K extends keyof HostDraft>(key: K, value: HostDraft[K]) => setDraft(current => ({ ...current, [key]: value }));
    useEffect(() => {
        let alive = true;
        api<LinkOptions>(base, 'link-options').then(value => { if (alive) setLinks(value); }).catch(() => undefined);
        return () => { alive = false; };
    }, [base]);
    const submit = async (event: FormEvent) => {
        event.preventDefault(); setBusy(true); setError('');
        try { await onSave(draft); } catch (e) { setError(describeError(e)); setBusy(false); }
    };
    return (
        <Modal title={host ? `Edit ${host.name}` : 'Add host'} onClose={onClose}>
            <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {error ? <Note kind="error">{error}</Note> : null}
                <div className="rmt-two">
                    <Field label="Name"><input className="app-input" value={draft.name} maxLength={120} required onChange={e => set('name', e.target.value)} /></Field>
                    <Field label="Protocol">
                        <select className="app-input" value={draft.protocol} onChange={e => {
                            const protocol = e.target.value as Protocol;
                            setDraft(c => ({ ...c, protocol, port: c.port === DEFAULT_PORTS[c.protocol] ? DEFAULT_PORTS[protocol] : c.port }));
                        }}>
                            {PROTOCOLS.map(p => <option key={p} value={p}>{p.toUpperCase()}</option>)}
                        </select>
                    </Field>
                </div>
                <div className="rmt-two">
                    <Field label="Hostname / IP"><input className="app-input" aria-invalid={!!draft.hostname && !isValidHostname(draft.hostname)} value={draft.hostname} maxLength={255} required placeholder="srv01.example.com" onChange={e => set('hostname', e.target.value.trim())} />
                        {draft.hostname && !isValidHostname(draft.hostname) && <span className="rmt-danger">Use a hostname or IP without a protocol or port.</span>}
                    </Field>
                    <Field label="Port"><input className="app-input" type="number" min={1} max={65535} value={draft.port} required onChange={e => set('port', Number(e.target.value))} /></Field>
                </div>
                <div className="rmt-two">
                    <Field label="Username (optional)"><input className="app-input" value={draft.username} maxLength={128} onChange={e => set('username', e.target.value.trim())} /></Field>
                    <Field label="Environment">
                        <select className="app-input" value={draft.environment} onChange={e => set('environment', e.target.value as Environment)}>
                            {ENVIRONMENTS.map(env => <option key={env} value={env}>{env[0]!.toUpperCase() + env.slice(1)}</option>)}
                        </select>
                    </Field>
                </div>
                <div className="rmt-two">
                    <Field label="Folder">
                        <select className="app-input" value={draft.folderId} onChange={e => set('folderId', e.target.value)}>
                            <option value="">— None —</option>
                            {flattenFolders(folders).map(f => <option key={f.id} value={f.id}>{'  '.repeat(f.depth)}{f.name}</option>)}
                        </select>
                    </Field>
                    <Field label="Credential">
                        <select className="app-input" value={draft.credentialId} onChange={e => set('credentialId', e.target.value)}>
                            <option value="">— None —</option>
                            {credentials.map(c => <option key={c.id} value={c.id}>{c.name}{c.username ? ` (${c.username})` : ''}</option>)}
                        </select>
                    </Field>
                </div>
                <Field label="Tags (comma-separated)"><input className="app-input" value={draft.tags} onChange={e => set('tags', e.target.value)} placeholder="web, db, edge" /></Field>
                <Field label="Web URL (optional — web console / admin UI)"><input className="app-input" type="url" value={draft.webUrl} maxLength={500} placeholder="https://srv01.example.com:8443" onChange={e => set('webUrl', e.target.value.trim())} /></Field>
                <div className="rmt-two">
                    <Field label="Linked contact">
                        <select className="app-input" value={draft.contactId} onChange={e => set('contactId', e.target.value)}>
                            <option value="">— None —</option>
                            {draft.contactId && !links.contacts.some(c => c.id === draft.contactId) ? <option value={draft.contactId}>{draft.contactId}</option> : null}
                            {links.contacts.map(c => <option key={c.id} value={c.id}>{c.name}{c.email ? ` · ${c.email}` : ''}</option>)}
                        </select>
                    </Field>
                    <Field label="Linked ticket">
                        <select className="app-input" value={draft.ticketId} onChange={e => set('ticketId', e.target.value)}>
                            <option value="">— None —</option>
                            {draft.ticketId && !links.tickets.some(t => t.id === draft.ticketId) ? <option value={draft.ticketId}>{draft.ticketId}</option> : null}
                            {links.tickets.map(t => <option key={t.id} value={t.id}>{t.ticketNumber != null ? `#${t.ticketNumber} ` : ''}{t.title}</option>)}
                        </select>
                    </Field>
                </div>
                <Field label="Notes"><textarea className="app-input" rows={3} maxLength={4000} value={draft.notes} onChange={e => set('notes', e.target.value)} /></Field>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={draft.pinned} onChange={e => set('pinned', e.target.checked)} /> Pin ★</label>
                    <div style={{ display: 'flex', gap: 8 }}>
                        <button type="button" className="app-secondary-button" onClick={onClose}>Cancel</button>
                        <button type="submit" className="app-primary-button" disabled={busy}>{busy ? 'Saving…' : 'Save host'}</button>
                    </div>
                </div>
            </form>
        </Modal>
    );
}

function QuickConnectModal({ onClose, onConnect, onSave }: {
    onClose: () => void; onConnect: (value: NonNullable<ReturnType<typeof parseQuick>>) => void;
    onSave: (value: NonNullable<ReturnType<typeof parseQuick>>, connect: boolean) => Promise<void>;
}) {
    const [protocol, setProtocol] = useState<Protocol>('ssh');
    const [text, setText] = useState('');
    const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
    const parsed = parseQuick(text, protocol);
    const run = async (action: 'connect' | 'save' | 'both') => {
        if (!parsed) { setError('Enter something like admin@10.0.0.5:2222'); return; }
        setBusy(true); setError('');
        try {
            if (action === 'connect') onConnect(parsed); else await onSave(parsed, action === 'both');
        } catch (e) { setError(describeError(e)); setBusy(false); }
    };
    return (
        <Modal title="Quick connect" onClose={onClose} width={480}>
            <p className="rmt-muted" style={{ margin: 0, fontSize: 13 }}>Connect to an ad-hoc target — nothing is stored unless you save it to the inventory.</p>
            {error ? <Note kind="error">{error}</Note> : null}
            <div style={{ display: 'grid', gridTemplateColumns: '110px 1fr', gap: 8 }}>
                <select className="app-input" value={protocol} aria-label="Protocol" onChange={e => setProtocol(e.target.value as Protocol)}>
                    {PROTOCOLS.map(p => <option key={p} value={p}>{p.toUpperCase()}</option>)}
                </select>
                <input className="app-input" aria-invalid={!!text && !parsed} value={text} placeholder="user@host:port" aria-label="Target" onChange={e => { setError(''); setText(e.target.value); }}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void run('connect'); } }} />
            </div>
            {text && !parsed && !error ? <Note kind="error">Enter a hostname or IP with an optional user and port, such as admin@10.0.0.5:2222.</Note> : null}
            {parsed ? <code className="rmt-pre rmt-mono">{uriFor(parsed)}{'\n'}{cliFor({ ...parsed, credentialUsername: '', webUrl: '' })}</code> : null}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="app-secondary-button" disabled={busy || !parsed} onClick={() => void run('save')}>Save to inventory</button>
                <button type="button" className="app-secondary-button" disabled={busy || !parsed} onClick={() => void run('both')}>Save &amp; connect</button>
                <button type="button" className="app-primary-button" disabled={busy || !parsed} onClick={() => void run('connect')}>Connect</button>
            </div>
        </Modal>
    );
}

const detectKeyType = (content: string, filename: string): 'rsa' | 'ed25519' | 'ecdsa' | 'other' | null => {
    const head = content.slice(0, 256);
    if (/BEGIN RSA PRIVATE KEY/i.test(head) || /PuTTY-User-Key-File-\d+:\s*ssh-rsa/i.test(head)) return 'rsa';
    if (/BEGIN EC PRIVATE KEY/i.test(head) || /PuTTY-User-Key-File-\d+:\s*ecdsa-sha2/i.test(head)) return 'ecdsa';
    if (/PuTTY-User-Key-File-\d+:\s*ssh-ed25519/i.test(head)) return 'ed25519';
    const lower = filename.toLowerCase();
    if (lower.includes('ed25519')) return 'ed25519';
    if (lower.includes('ecdsa')) return 'ecdsa';
    if (lower.includes('rsa')) return 'rsa';
    if (/PuTTY-User-Key-File/i.test(head)) return 'other';
    return null;
};

function CredentialModal({ credential, onClose, onSave }: {
    credential: Credential | null; onClose: () => void;
    onSave: (value: { name: string; username: string; authType: 'password' | 'key'; keyType: string | null; notes: string; secret: string; clearSecret: boolean }) => Promise<void>;
}) {
    const [name, setName] = useState(credential?.name ?? '');
    const [username, setUsername] = useState(credential?.username ?? '');
    const [authType, setAuthType] = useState<'password' | 'key'>(credential?.authType ?? 'password');
    const [keyType, setKeyType] = useState(credential?.keyType ?? 'ed25519');
    const [notes, setNotes] = useState(credential?.notes ?? '');
    const [secret, setSecret] = useState(''); const [clearSecret, setClearSecret] = useState(false);
    const [uploadedFile, setUploadedFile] = useState(''); const [dragging, setDragging] = useState(false);
    const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
    const fileRef = useRef<HTMLInputElement | null>(null);
    const bytes = new TextEncoder().encode(secret).length;

    const loadKeyFile = async (file: File) => {
        setError('');
        if (file.size === 0) { setError('Selected key file is empty.'); return; }
        if (file.size > 4096) { setError(`Key file is too large (${file.size} bytes). Maximum supported size is 4096 bytes.`); return; }
        try {
            const buf = await file.arrayBuffer();
            const raw = new Uint8Array(buf);
            if (raw.includes(0)) { setError('Key file appears to be binary. Upload a UTF-8 text private key (PEM, OpenSSH, or PPK).'); return; }
            const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
            if (!text.trim()) { setError('Selected key file is empty.'); return; }
            setSecret(text);
            setUploadedFile(file.name);
            setClearSecret(false);
            const detected = detectKeyType(text, file.name);
            if (detected) setKeyType(detected);
            if (!credential && !name.trim()) {
                const suggested = file.name.replace(/\.(pem|key|ppk|txt|priv|openssh)$/i, '').replace(/[\u0000-\u001f\u007f]+/g, '').trim().slice(0, 120);
                if (suggested) setName(suggested);
            }
        } catch {
            setError('Could not read key file as UTF-8 text. Upload a text-format private key (PEM, OpenSSH, or PPK).');
        }
    };

    const onDropKey = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        setDragging(false);
        const file = event.dataTransfer.files?.[0];
        if (file) void loadKeyFile(file);
    };

    const submit = async (event: FormEvent) => {
        event.preventDefault(); setBusy(true); setError('');
        try { await onSave({ name: name.trim(), username: username.trim(), authType, keyType: authType === 'key' ? keyType : null, notes, secret, clearSecret }); }
        catch (e) { setError(describeError(e)); setBusy(false); }
    };
    return (
        <Modal title={credential ? `Edit ${credential.name}` : 'New credential'} onClose={onClose} width={500}>
            <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }} autoComplete="off">
                {error ? <Note kind="error">{error}</Note> : null}
                <div className="rmt-two">
                    <Field label="Name"><input className="app-input" value={name} required maxLength={120} onChange={e => setName(e.target.value)} /></Field>
                    <Field label="Username"><input className="app-input" value={username} maxLength={128} autoComplete="off" onChange={e => setUsername(e.target.value)} /></Field>
                </div>
                <div className="rmt-two">
                    <Field label="Type">
                        <select className="app-input" value={authType} onChange={e => { setAuthType(e.target.value as 'password' | 'key'); setUploadedFile(''); setDragging(false); }}>
                            <option value="password">Password</option><option value="key">Private key</option>
                        </select>
                    </Field>
                    {authType === 'key' ? (
                        <Field label="Key type">
                            <select className="app-input" value={keyType} onChange={e => setKeyType(e.target.value)}>
                                {['ed25519', 'rsa', 'ecdsa', 'other'].map(k => <option key={k} value={k}>{k}</option>)}
                            </select>
                        </Field>
                    ) : <span />}
                </div>
                <Field label={credential?.hasSecret ? 'Replace secret (leave blank to keep the stored one)' : 'Secret (write-only)'}>
                    {authType === 'key' ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
                            onDragOver={e => { e.preventDefault(); setDragging(true); }}
                            onDragLeave={() => setDragging(false)}
                            onDrop={onDropKey}>
                            <input ref={fileRef} type="file" hidden onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void loadKeyFile(f); }} />
                            <div className={`rmt-drop${dragging ? ' rmt-drop-active' : ''}`}>
                                <button type="button" className="app-secondary-button" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => fileRef.current?.click()}>Upload key file</button>
                                {uploadedFile ? (
                                    <>
                                        <span className="rmt-tag rmt-truncate" style={{ maxWidth: 220 }} title={uploadedFile}>{uploadedFile}</span>
                                        <button type="button" className="rmt-icon" style={{ marginLeft: 'auto', fontSize: 12 }} onClick={() => { setSecret(''); setUploadedFile(''); setError(''); }}>Clear</button>
                                    </>
                                ) : (
                                    <span className="rmt-muted" style={{ fontSize: 12 }}>or drop a .pem, .key, .ppk, or id_ed25519 file</span>
                                )}
                            </div>
                            <textarea className="app-input rmt-mono" rows={6} value={secret} autoComplete="off" spellCheck={false}
                                placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                                onChange={e => { setSecret(e.target.value); setUploadedFile(''); setClearSecret(false); }} />
                        </div>
                    ) : <input className="app-input" type="password" value={secret} autoComplete="new-password" onChange={e => { setSecret(e.target.value); setClearSecret(false); }} />}
                </Field>
                <div className="rmt-muted" style={{ fontSize: 12, color: bytes > 4096 ? '#ef4444' : undefined }}>{bytes} / 4096 bytes · stored server-side, never shown again.</div>
                {credential?.hasSecret ? <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={clearSecret} onChange={e => setClearSecret(e.target.checked)} /> Remove stored secret</label> : null}
                <Field label="Notes"><textarea className="app-input" rows={2} maxLength={2000} value={notes} onChange={e => setNotes(e.target.value)} /></Field>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" className="app-secondary-button" onClick={onClose}>Cancel</button>
                    <button type="submit" className="app-primary-button" disabled={busy || bytes > 4096 || !name.trim()}>{busy ? 'Saving…' : 'Save credential'}</button>
                </div>
            </form>
        </Modal>
    );
}

function SnippetModal({ snippet, onClose, onSave }: {
    snippet: Snippet | null; onClose: () => void;
    onSave: (value: { name: string; category: string; command: string; description: string; protocols: string[] }) => Promise<void>;
}) {
    const [name, setName] = useState(snippet?.name ?? '');
    const [category, setCategory] = useState(snippet?.category ?? 'General');
    const [command, setCommand] = useState(snippet?.command ?? '');
    const [description, setDescription] = useState(snippet?.description ?? '');
    const [protocols, setProtocols] = useState<string[]>(snippet?.protocols.length ? snippet.protocols : ['ssh']);
    const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
    const submit = async (event: FormEvent) => {
        event.preventDefault(); setBusy(true); setError('');
        try { await onSave({ name: name.trim(), category: category.trim() || 'General', command, description, protocols }); } catch (e) { setError(describeError(e)); setBusy(false); }
    };
    return (
        <Modal title={snippet ? 'Edit snippet' : 'New snippet'} onClose={onClose}>
            <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {error ? <Note kind="error">{error}</Note> : null}
                <div className="rmt-two">
                    <Field label="Name"><input className="app-input" value={name} required maxLength={120} onChange={e => setName(e.target.value)} /></Field>
                    <Field label="Category"><input className="app-input" value={category} maxLength={40} onChange={e => setCategory(e.target.value)} /></Field>
                </div>
                <Field label="Command — use {{variable}} placeholders"><textarea className="app-input rmt-mono" rows={4} required maxLength={4000} value={command} onChange={e => setCommand(e.target.value)} placeholder="sudo systemctl restart {{service}}" /></Field>
                <Field label="Description"><input className="app-input" value={description} maxLength={500} onChange={e => setDescription(e.target.value)} /></Field>
                <div className="rmt-pills" role="group" aria-label="Protocols">
                    {PROTOCOLS.map(p => (
                        <button key={p} type="button" className="rmt-pill" aria-pressed={protocols.includes(p)}
                            onClick={() => setProtocols(c => (c.includes(p) ? (c.length > 1 ? c.filter(x => x !== p) : c) : [...c, p]))}>{p.toUpperCase()}</button>
                    ))}
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" className="app-secondary-button" onClick={onClose}>Cancel</button>
                    <button type="submit" className="app-primary-button" disabled={busy}>{busy ? 'Saving…' : 'Save snippet'}</button>
                </div>
            </form>
        </Modal>
    );
}

/* -------------------------------------------------------------------------- */
/* Host card                                                                  */
/* -------------------------------------------------------------------------- */

function HostCard({ host, folder, contactName, ticketLabel, busy, onConnect, onOsLaunch, onCopy, onProbe, onPin, onEdit, onDelete, onDownloadVnc }: {
    host: Host; folder: Folder | null; contactName: string | null; ticketLabel: string | null; busy: boolean;
    onConnect: () => void; onOsLaunch: () => void; onCopy: () => void; onProbe: () => void; onPin: () => void; onEdit: () => void; onDelete: () => void; onDownloadVnc: () => void;
}) {
    const status = statusOf(host);
    const tip = `${status.label}${host.lastBanner ? `\nBanner: ${host.lastBanner}` : ''}\nChecked: ${ago(host.lastCheckedAt)}`;
    return (
        <article className="rmt-card" aria-label={host.name}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span title={tip} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'help' }}><StatusDot host={host} /><span className="rmt-tone" style={{ ...tone(status.color), fontSize: 12, fontWeight: 600 }}>{status.label}</span></span>
                <span style={{ flex: 1 }} />
                <span className="rmt-badge rmt-tone" style={tone(PROTOCOL_COLOR[host.protocol])}>{host.protocol.toUpperCase()}</span>
                <span className="rmt-badge rmt-tone" style={{ ...tone(ENV_COLOR[host.environment] ?? '#94a3b8'), borderRadius: 20 }}>{host.environment}</span>
            </div>
            <div>
                <div style={{ fontWeight: 600, fontSize: 15, overflowWrap: 'anywhere' }}>{host.pinned ? '★ ' : ''}{host.name}</div>
                <div className="rmt-mono rmt-muted" style={{ overflowWrap: 'anywhere' }}>{effectiveUser(host) ? `${effectiveUser(host)}@` : ''}{host.hostname.includes(':') ? `[${bare(host.hostname)}]` : host.hostname}:{host.port}</div>
                {host.lastBanner ? <div className="rmt-mono rmt-muted rmt-truncate rmt-banner" title={`Banner: ${host.lastBanner}`}>{host.lastBanner}</div> : null}
            </div>
            <div className="rmt-tags">
                {folder ? <span className="rmt-tag"><span className="rmt-dot" style={{ background: folder.color, width: 7, height: 7, marginRight: 4, alignSelf: 'center' }} />{folder.name}</span> : null}
                {host.tags.map(tag => <span key={tag} className="rmt-tag">#{tag}</span>)}
                {contactName ? <span className="rmt-tag rmt-linked" title="Linked contact">Contact · {contactName}</span> : null}
                {ticketLabel ? <span className="rmt-tag rmt-linked" title="Linked ticket">Ticket · {ticketLabel}</span> : null}
                {host.credentialName ? <span className="rmt-tag" title="Credential">Login · {host.credentialName}</span> : null}
            </div>
            {host.notes ? <div className="rmt-muted" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{host.notes.length > 140 ? `${host.notes.slice(0, 140)}…` : host.notes}</div> : null}
            <div className="rmt-muted" style={{ fontSize: 11, marginTop: 'auto' }}>{host.connectCount} connects · last {ago(host.lastConnectedAt)}</div>
            <div className={`rmt-actions rmt-host-actions${host.protocol === 'ssh' ? ' rmt-ssh-actions' : ''}`} style={{ marginTop: 0 }}>
                <button type="button" className="app-primary-button" disabled={busy} title={host.protocol === 'ssh' ? 'Open an in-browser terminal' : undefined} onClick={onConnect}>{host.protocol === 'rdp' ? 'Connect (.rdp)' : host.protocol === 'ssh' ? 'Connect in terminal' : 'Connect'}</button>
                {host.protocol === 'ssh' ? <button type="button" className="app-secondary-button" disabled={busy} title="Launch your OS SSH client (ssh://)" onClick={onOsLaunch}>OS / CLI</button> : null}
                <button type="button" className="app-secondary-button" onClick={onCopy}>Copy CLI</button>
                <button type="button" className="app-secondary-button" disabled={busy} onClick={onProbe}>Probe</button>
                <button type="button" className="app-secondary-button" aria-pressed={host.pinned} onClick={onPin}>{host.pinned ? 'Unpin ★' : 'Pin ★'}</button>
                <button type="button" className="app-secondary-button" onClick={onEdit}>Edit</button>
                <button type="button" className="app-secondary-button rmt-danger" onClick={onDelete}>Delete</button>
                {host.protocol === 'vnc' ? <button type="button" className="app-secondary-button" onClick={onDownloadVnc}>.vnc file</button> : null}
                {host.webUrl ? <a className="app-secondary-button" style={{ padding: '4px 10px', fontSize: 12 }} href={host.webUrl} target="_blank" rel="noopener noreferrer">Web UI</a> : null}
            </div>
        </article>
    );
}

/* -------------------------------------------------------------------------- */
/* Page                                                                       */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* In-browser SSH terminal: VT100/ANSI emulator                               */
/* -------------------------------------------------------------------------- */

type Cell = { c: string; fg: number; bg: number; a: number };
type Saved = { cx: number; cy: number; fg: number; bg: number; a: number; wrap: boolean; autoWrap: boolean };
const A_BOLD = 1, A_DIM = 2, A_ITAL = 4, A_UL = 8, A_INV = 16, A_HID = 32;
const BLANK: Cell = { c: ' ', fg: -1, bg: -1, a: 0 };
const SCROLLBACK_MAX = 1500;
const TRUE_COLOR = 0x1000000;
const TERM_FG = '#d5deee';
const TERM_BG = '#0b1120';
const ANSI16 = [
    '#3b4252', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#abb2bf',
    '#5c6370', '#ff7b86', '#b5e890', '#f2d58b', '#7cc2ff', '#dd8cf0', '#6fd3df', '#e6edf3',
];
const hex2 = (n: number) => n.toString(16).padStart(2, '0');
const colorOf = (n: number): string => {
    if (n >= TRUE_COLOR) return `#${(n - TRUE_COLOR).toString(16).padStart(6, '0')}`;
    if (n < 16) return ANSI16[n] ?? TERM_FG;
    if (n < 232) {
        const i = n - 16;
        const lv = (v: number) => (v === 0 ? 0 : 55 + 40 * v);
        return `#${hex2(lv(Math.floor(i / 36)))}${hex2(lv(Math.floor(i / 6) % 6))}${hex2(lv(i % 6))}`;
    }
    const g = 8 + 10 * (n - 232);
    return `#${hex2(g)}${hex2(g)}${hex2(g)}`;
};
const clampInt = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

class Term {
    cols: number; rows: number;
    grid: Cell[][]; sb: Cell[][] = [];
    cx = 0; cy = 0; wrap = false;
    fg = -1; bg = -1; a = 0;
    top = 0; bot: number;
    alt = false; appCursor = false; showCursor = true; autoWrap = true; bracketed = false;
    title = '';
    onReply: (data: string) => void = () => undefined;
    onTitle: (title: string) => void = () => undefined;
    private mainGrid: Cell[][] | null = null;
    private saved: Saved = { cx: 0, cy: 0, fg: -1, bg: -1, a: 0, wrap: false, autoWrap: true };
    private altSaved: Saved = { cx: 0, cy: 0, fg: -1, bg: -1, a: 0, wrap: false, autoWrap: true };
    private st: 'g' | 'esc' | 'inter' | 'csi' | 'osc' | 'str' = 'g';
    private buf = '';
    private lastCh = ' ';

    constructor(cols: number, rows: number) {
        this.cols = cols; this.rows = rows; this.bot = rows - 1;
        this.grid = this.blankGrid();
    }

    /* ----- helpers ----- */
    private erased(): Cell { return this.bg < 0 ? BLANK : { c: ' ', fg: -1, bg: this.bg, a: 0 }; }
    private newRow(bg = this.bg): Cell[] { return new Array<Cell>(this.cols).fill(bg < 0 ? BLANK : { c: ' ', fg: -1, bg, a: 0 }); }
    private blankGrid(): Cell[][] { return Array.from({ length: this.rows }, () => this.newRow(-1)); }
    private row(): Cell[] { return this.grid[this.cy]!; }
    private wipe(row: Cell[], from: number, to: number) {
        const e = this.erased();
        for (let i = Math.max(0, from); i < Math.min(to, this.cols); i++) row[i] = e;
    }
    private snap(): Saved { return { cx: this.cx, cy: this.cy, fg: this.fg, bg: this.bg, a: this.a, wrap: this.wrap, autoWrap: this.autoWrap }; }
    private restore(s: Saved) {
        this.cx = clampInt(s.cx, 0, this.cols - 1); this.cy = clampInt(s.cy, 0, this.rows - 1);
        this.fg = s.fg; this.bg = s.bg; this.a = s.a; this.wrap = s.wrap; this.autoWrap = s.autoWrap;
    }

    reset() {
        this.fg = -1; this.bg = -1; this.a = 0; this.alt = false; this.mainGrid = null;
        this.appCursor = false; this.showCursor = true; this.autoWrap = true; this.bracketed = false;
        this.top = 0; this.bot = this.rows - 1; this.cx = 0; this.cy = 0; this.wrap = false;
        this.grid = this.blankGrid(); this.sb = []; this.st = 'g'; this.buf = ''; this.title = '';
    }
    /** Local "Clear": wipes screen + scrollback, keeps modes. */
    clearAll() {
        this.sb = []; this.grid = this.blankGrid(); this.cx = 0; this.cy = 0; this.wrap = false;
        this.top = 0; this.bot = this.rows - 1;
    }
    dump(): string {
        const lines = [...this.sb, ...this.grid].map(r => r.map(c => c.c).join('').replace(/\s+$/, ''));
        return lines.join('\n').replace(/\s+$/, '');
    }

    resize(cols: number, rows: number) {
        cols = Math.max(2, cols); rows = Math.max(2, rows);
        if (cols === this.cols && rows === this.rows) return;
        const fixWidth = (g: Cell[][]) => { for (const r of g) { if (r.length > cols) r.length = cols; else while (r.length < cols) r.push(BLANK); } };
        const fixRows = (g: Cell[][], active: boolean, usesSb: boolean) => {
            while (g.length > rows) {
                if (active && this.cy >= rows) {
                    const r = g.shift()!;
                    if (usesSb) { this.sb.push(r); if (this.sb.length > SCROLLBACK_MAX) this.sb.shift(); }
                    this.cy--;
                } else g.pop();
            }
            while (g.length < rows) {
                if (active && usesSb && this.sb.length > 0) { g.unshift(this.sb.pop()!); this.cy++; } else g.push(new Array<Cell>(cols).fill(BLANK));
            }
        };
        fixWidth(this.grid); if (this.mainGrid) fixWidth(this.mainGrid);
        this.cols = cols;
        fixRows(this.grid, true, !this.alt);
        if (this.mainGrid) fixRows(this.mainGrid, false, false);
        fixWidth(this.grid);
        this.rows = rows; this.top = 0; this.bot = rows - 1; this.wrap = false;
        this.cx = clampInt(this.cx, 0, cols - 1); this.cy = clampInt(this.cy, 0, rows - 1);
    }

    /* ----- scrolling ----- */
    private scrollUp(n: number) {
        n = Math.min(n, this.bot - this.top + 1);
        for (let i = 0; i < n; i++) {
            const [r] = this.grid.splice(this.top, 1);
            if (!this.alt && this.top === 0 && r) { this.sb.push(r); if (this.sb.length > SCROLLBACK_MAX) this.sb.shift(); }
            this.grid.splice(this.bot, 0, this.newRow());
        }
    }
    private scrollDown(n: number) {
        n = Math.min(n, this.bot - this.top + 1);
        for (let i = 0; i < n; i++) { this.grid.splice(this.bot, 1); this.grid.splice(this.top, 0, this.newRow()); }
    }
    private lf() { if (this.cy === this.bot) this.scrollUp(1); else if (this.cy < this.rows - 1) this.cy++; }
    private ri() { if (this.cy === this.top) this.scrollDown(1); else if (this.cy > 0) this.cy--; }

    /* ----- output ----- */
    private put(ch: string) {
        this.lastCh = ch;
        const code = ch.codePointAt(0) ?? 0;
        if ((code >= 0x300 && code <= 0x36f) || code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) {
            const px = this.wrap ? this.cx : this.cx - 1;
            if (px >= 0) { const r = this.row(); const prev = r[px]; if (prev) r[px] = { ...prev, c: prev.c + ch }; }
            return;
        }
        if (this.wrap) { if (this.autoWrap) { this.cx = 0; this.lf(); } this.wrap = false; }
        this.row()[this.cx] = { c: ch, fg: this.fg, bg: this.bg, a: this.a };
        if (this.cx >= this.cols - 1) { if (this.autoWrap) this.wrap = true; } else this.cx++;
    }
    private ctl(code: number) {
        switch (code) {
            case 0x1b: this.st = 'esc'; break;
            case 0x08: this.wrap = false; if (this.cx > 0) this.cx--; break;
            case 0x09: this.wrap = false; this.cx = Math.min(this.cols - 1, (Math.floor(this.cx / 8) + 1) * 8); break;
            case 0x0a: case 0x0b: case 0x0c: this.wrap = false; this.lf(); break;
            case 0x0d: this.wrap = false; this.cx = 0; break;
            default: break; /* BEL and the rest are ignored */
        }
    }

    /** Stateful: an escape sequence may be split across any two calls. */
    feed(s: string) {
        for (const ch of s) {
            const code = ch.codePointAt(0) ?? 0;
            if (this.st !== 'g' && (code === 0x18 || code === 0x1a)) { this.st = 'g'; continue; }
            switch (this.st) {
                case 'g':
                    if (code < 0x20) this.ctl(code);
                    else if (code === 0x7f || (code >= 0x80 && code < 0xa0)) { /* ignored */ }
                    else this.put(ch);
                    break;
                case 'esc': this.st = 'g'; this.esc(ch); break;
                case 'inter': this.st = 'g'; break;
                case 'csi':
                    if (code === 0x1b) this.st = 'esc';
                    else if (code < 0x20) this.ctl(code);
                    else if (code >= 0x40 && code <= 0x7e) { this.st = 'g'; this.csi(ch, this.buf); }
                    else if (this.buf.length < 96) this.buf += ch;
                    break;
                case 'osc':
                    if (code === 0x07 || code === 0x9c) { this.st = 'g'; this.osc(this.buf); }
                    else if (code === 0x1b) { this.osc(this.buf); this.st = 'esc'; }
                    else if (this.buf.length < 2048) this.buf += ch;
                    break;
                case 'str':
                    if (code === 0x07 || code === 0x9c) this.st = 'g';
                    else if (code === 0x1b) this.st = 'esc';
                    break;
            }
        }
    }

    private esc(ch: string) {
        switch (ch) {
            case '[': this.st = 'csi'; this.buf = ''; break;
            case ']': this.st = 'osc'; this.buf = ''; break;
            case 'P': case '_': case '^': case 'X': this.st = 'str'; break;
            case '(': case ')': case '*': case '+': case '-': case '.': case '/': case '#': case '%': case ' ': this.st = 'inter'; break;
            case '7': this.saved = this.snap(); break;
            case '8': this.restore(this.saved); break;
            case 'M': this.wrap = false; this.ri(); break;
            case 'D': this.wrap = false; this.lf(); break;
            case 'E': this.wrap = false; this.cx = 0; this.lf(); break;
            case 'c': this.reset(); break;
            case '\x1b': this.st = 'esc'; break;
            default: break;
        }
    }

    private osc(buf: string) {
        const m = /^([012]);([\s\S]*)$/.exec(buf);
        if (m && m[1] !== '1') {
            this.title = (m[2] ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120);
            this.onTitle(this.title);
        }
    }

    private setModes(ps: number[], on: boolean) {
        for (const p of ps) {
            switch (p) {
                case 1: this.appCursor = on; break;
                case 7: this.autoWrap = on; if (!on) this.wrap = false; break;
                case 25: this.showCursor = on; break;
                case 2004: this.bracketed = on; break;
                case 47: case 1047: if (on) this.enterAlt(false); else this.exitAlt(false); break;
                case 1049: if (on) this.enterAlt(true); else this.exitAlt(true); break;
                default: break;
            }
        }
    }
    private enterAlt(save: boolean) {
        if (this.alt) return;
        this.alt = true;
        if (save) this.altSaved = this.snap();
        this.mainGrid = this.grid; this.grid = this.blankGrid();
        this.top = 0; this.bot = this.rows - 1; this.wrap = false;
    }
    private exitAlt(restore: boolean) {
        if (!this.alt) return;
        this.alt = false;
        this.grid = this.mainGrid ?? this.blankGrid(); this.mainGrid = null;
        this.top = 0; this.bot = this.rows - 1; this.wrap = false;
        if (restore) this.restore(this.altSaved);
    }

    private eraseDisplay(mode: number) {
        const { cols } = this;
        if (mode === 0) { this.wipe(this.row(), this.cx, cols); for (let r = this.cy + 1; r < this.rows; r++) this.wipe(this.grid[r]!, 0, cols); }
        else if (mode === 1) { for (let r = 0; r < this.cy; r++) this.wipe(this.grid[r]!, 0, cols); this.wipe(this.row(), 0, this.cx + 1); }
        else if (mode === 2) { for (let r = 0; r < this.rows; r++) this.wipe(this.grid[r]!, 0, cols); }
        else if (mode === 3) this.sb = [];
    }

    private sgr(ps: number[]) {
        for (let i = 0; i < ps.length; i++) {
            const p = ps[i] ?? 0;
            if (p === 0) { this.fg = -1; this.bg = -1; this.a = 0; }
            else if (p === 1) this.a |= A_BOLD;
            else if (p === 2) this.a |= A_DIM;
            else if (p === 3) this.a |= A_ITAL;
            else if (p === 4 || p === 21) this.a |= A_UL;
            else if (p === 7) this.a |= A_INV;
            else if (p === 8) this.a |= A_HID;
            else if (p === 22) this.a &= ~(A_BOLD | A_DIM);
            else if (p === 23) this.a &= ~A_ITAL;
            else if (p === 24) this.a &= ~A_UL;
            else if (p === 27) this.a &= ~A_INV;
            else if (p === 28) this.a &= ~A_HID;
            else if (p >= 30 && p <= 37) this.fg = p - 30;
            else if (p >= 40 && p <= 47) this.bg = p - 40;
            else if (p >= 90 && p <= 97) this.fg = p - 90 + 8;
            else if (p >= 100 && p <= 107) this.bg = p - 100 + 8;
            else if (p === 39) this.fg = -1;
            else if (p === 49) this.bg = -1;
            else if (p === 38 || p === 48) {
                let color = -1;
                if (ps[i + 1] === 5) { color = clampInt(ps[i + 2] ?? 0, 0, 255); i += 2; }
                else if (ps[i + 1] === 2) {
                    color = TRUE_COLOR + (clampInt(ps[i + 2] ?? 0, 0, 255) << 16) + (clampInt(ps[i + 3] ?? 0, 0, 255) << 8) + clampInt(ps[i + 4] ?? 0, 0, 255);
                    i += 4;
                } else break;
                if (p === 38) this.fg = color; else this.bg = color;
            }
        }
    }

    private csi(final: string, raw: string) {
        if (/[ -\/]$/.test(raw)) return; /* intermediates (DECSCUSR, DECSTR …) are ignored */
        let priv = ''; let body = raw;
        if (body !== '' && '?<>='.includes(body.charAt(0))) { priv = body.charAt(0); body = body.slice(1); }
        const ps = body.split(/[;:]/).map(x => Number.parseInt(x, 10) || 0);
        const n = (i: number, d = 1) => { const v = ps[i]; return v !== undefined && v > 0 ? v : d; };
        if (priv === '?') { if (final === 'h' || final === 'l') this.setModes(ps, final === 'h'); return; }
        if (priv === '>') { if (final === 'c') this.onReply('\x1b[>0;0;0c'); return; }
        if (priv !== '') return;
        const { rows, cols } = this;
        switch (final) {
            case 'A': case 'F': { this.cy = Math.max(this.cy >= this.top ? this.top : 0, this.cy - n(0)); this.wrap = false; if (final === 'F') this.cx = 0; break; }
            case 'B': case 'e': case 'E': { this.cy = Math.min(this.cy <= this.bot ? this.bot : rows - 1, this.cy + n(0)); this.wrap = false; if (final === 'E') this.cx = 0; break; }
            case 'C': case 'a': this.cx = Math.min(cols - 1, this.cx + n(0)); this.wrap = false; break;
            case 'D': this.cx = Math.max(0, this.cx - n(0)); this.wrap = false; break;
            case 'G': case '`': this.cx = clampInt(n(0) - 1, 0, cols - 1); this.wrap = false; break;
            case 'H': case 'f': this.cy = clampInt(n(0) - 1, 0, rows - 1); this.cx = clampInt(n(1) - 1, 0, cols - 1); this.wrap = false; break;
            case 'd': this.cy = clampInt(n(0) - 1, 0, rows - 1); this.wrap = false; break;
            case 'J': this.eraseDisplay(ps[0] ?? 0); break;
            case 'K': {
                const mode = ps[0] ?? 0;
                if (mode === 0) this.wipe(this.row(), this.cx, cols); else if (mode === 1) this.wipe(this.row(), 0, this.cx + 1); else if (mode === 2) this.wipe(this.row(), 0, cols);
                break;
            }
            case 'X': this.wipe(this.row(), this.cx, this.cx + n(0)); break;
            case 'L': if (this.cy >= this.top && this.cy <= this.bot) { for (let i = 0; i < Math.min(n(0), this.bot - this.cy + 1); i++) { this.grid.splice(this.bot, 1); this.grid.splice(this.cy, 0, this.newRow()); } this.cx = 0; this.wrap = false; } break;
            case 'M': if (this.cy >= this.top && this.cy <= this.bot) { for (let i = 0; i < Math.min(n(0), this.bot - this.cy + 1); i++) { this.grid.splice(this.cy, 1); this.grid.splice(this.bot, 0, this.newRow()); } this.cx = 0; this.wrap = false; } break;
            case '@': { const r = this.row(); const k = Math.min(n(0), cols - this.cx); r.splice(this.cx, 0, ...new Array<Cell>(k).fill(this.erased())); r.length = cols; this.wrap = false; break; }
            case 'P': { const r = this.row(); const k = Math.min(n(0), cols - this.cx); r.splice(this.cx, k); while (r.length < cols) r.push(this.erased()); this.wrap = false; break; }
            case 'S': this.scrollUp(n(0)); break;
            case 'T': this.scrollDown(n(0)); break;
            case 'r': {
                const t = n(0) - 1; const b = (ps[1] ?? 0) > 0 ? (ps[1] as number) - 1 : rows - 1;
                if (t < b && b < rows) { this.top = t; this.bot = b; this.cx = 0; this.cy = 0; this.wrap = false; }
                break;
            }
            case 's': this.saved = this.snap(); break;
            case 'u': this.restore(this.saved); break;
            case 'm': this.sgr(ps); break;
            case 'n': if (ps[0] === 6) this.onReply(`\x1b[${this.cy + 1};${this.cx + 1}R`); else if (ps[0] === 5) this.onReply('\x1b[0n'); break;
            case 'c': if ((ps[0] ?? 0) === 0) this.onReply('\x1b[?1;2c'); break;
            case 'b': for (let i = 0, k = Math.min(n(0), 500); i < k; i++) this.put(this.lastCh); break;
            default: break;
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Terminal rendering helpers                                                 */
/* -------------------------------------------------------------------------- */

const esc = (t: string) => t.replace(/[&<>]/g, ch => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'));
const isBlankCell = (c: Cell) => c.c === ' ' && c.bg < 0 && (c.a & (A_INV | A_UL)) === 0;
const attrCache = new Map<string, string>();
const cellAttrs = (fg: number, bg: number, a: number): string => {
    if (fg < 0 && bg < 0 && a === 0) return '';
    const key = `${fg}|${bg}|${a}`;
    const hit = attrCache.get(key);
    if (hit !== undefined) return hit;
    let f = fg < 0 ? null : colorOf(fg); let b = bg < 0 ? null : colorOf(bg);
    if (a & A_INV) { const nf = b ?? TERM_BG; b = f ?? TERM_FG; f = nf; }
    if (a & A_HID) f = b ?? TERM_BG;
    const cls = `${a & A_BOLD ? 'tb ' : ''}${a & A_DIM ? 'td ' : ''}${a & A_ITAL ? 'ti ' : ''}${a & A_UL ? 'tu' : ''}`.trim();
    const style = `${f ? `color:${f};` : ''}${b ? `background:${b};` : ''}`;
    const out = `${cls ? `class="${cls}"` : ''}${cls && style ? ' ' : ''}${style ? `style="${style}"` : ''}`;
    if (attrCache.size > 2000) attrCache.clear();
    attrCache.set(key, out);
    return out;
};
const rowHtml = (line: Cell[] | undefined, cols: number, cur: number): string => {
    const cells = line ?? [];
    let last = Math.min(cols, Math.max(cells.length, cur + 1)) - 1;
    while (last >= 0 && last !== cur && isBlankCell(cells[last] ?? BLANK)) last--;
    let out = ''; let text = ''; let pf = -1; let pb = -1; let pa = 0;
    const flush = () => {
        if (!text) return;
        const attrs = cellAttrs(pf, pb, pa);
        out += attrs ? `<span ${attrs}>${esc(text)}</span>` : esc(text);
        text = '';
    };
    for (let x = 0; x <= last; x++) {
        const cell = cells[x] ?? BLANK;
        if (x === cur) { flush(); out += `<span class="rmt-cur">${esc(cell.c)}</span>`; continue; }
        if (cell.fg !== pf || cell.bg !== pb || cell.a !== pa) { flush(); pf = cell.fg; pb = cell.bg; pa = cell.a; }
        text += cell.c;
    }
    flush();
    return out;
};

/** xterm-compatible key encoding. Returns null for keys that must keep their browser behaviour. */
const keySeq = (e: { key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }, altGr: boolean, appCursor: boolean): string | null => {
    const { key, altKey: alt, shiftKey: shift } = e;
    const ctrl = e.ctrlKey && !altGr;
    const mod = 1 + (shift ? 1 : 0) + (alt && !altGr ? 2 : 0) + (ctrl ? 4 : 0);
    const cursorKey = (f: string) => (mod > 1 ? `\x1b[1;${mod}${f}` : appCursor ? `\x1bO${f}` : `\x1b[${f}`);
    const tilde = (n: number) => (mod > 1 ? `\x1b[${n};${mod}~` : `\x1b[${n}~`);
    const fLow = (f: string) => (mod > 1 ? `\x1b[1;${mod}${f}` : `\x1bO${f}`);
    switch (key) {
        case 'Enter': return alt ? '\x1b\r' : '\r';
        case 'Backspace': return ctrl ? '\x08' : alt ? '\x1b\x7f' : '\x7f';
        case 'Tab': return shift ? '\x1b[Z' : '\t';
        case 'Escape': return '\x1b';
        case 'ArrowUp': return cursorKey('A');
        case 'ArrowDown': return cursorKey('B');
        case 'ArrowRight': return cursorKey('C');
        case 'ArrowLeft': return cursorKey('D');
        case 'Home': return cursorKey('H');
        case 'End': return cursorKey('F');
        case 'Insert': return tilde(2);
        case 'Delete': return tilde(3);
        case 'PageUp': return tilde(5);
        case 'PageDown': return tilde(6);
        case 'F1': return fLow('P');
        case 'F2': return fLow('Q');
        case 'F3': return fLow('R');
        case 'F4': return fLow('S');
        case 'F5': return tilde(15);
        case 'F6': return tilde(17);
        case 'F7': return tilde(18);
        case 'F8': return tilde(19);
        case 'F9': return tilde(20);
        case 'F10': return tilde(21);
        case 'F11': return tilde(23);
        case 'F12': return tilde(24);
        default: break;
    }
    if ([...key].length !== 1) return null;
    if (altGr) return key;
    if (ctrl) {
        const lower = key.toLowerCase();
        if (lower >= 'a' && lower <= 'z') { const code = String.fromCharCode(lower.charCodeAt(0) - 96); return alt ? `\x1b${code}` : code; }
        switch (key) {
            case '[': return '\x1b';
            case '\\': return '\x1c';
            case ']': return '\x1d';
            case '^': case '6': return '\x1e';
            case '_': case '-': case '/': return '\x1f';
            case '@': case ' ': case '2': return '\x00';
            default: return null;
        }
    }
    return alt ? `\x1b${key}` : key;
};

/* -------------------------------------------------------------------------- */
/* In-browser SSH terminal: session transport (host SSH bridge)               */
/* -------------------------------------------------------------------------- */

type TermStatus = 'connecting' | 'auth' | 'connected' | 'exited' | 'error';
type SshCreds = { username?: string; password?: string; passphrase?: string };
type SshAuthHint = { kind: 'auth_required' | 'passphrase_required' | 'passphrase_invalid' | 'auth_failed'; authType: 'password' | 'key' | null; hasStoredKey: boolean };
/** Host-key prompt: first sight of a host (TOFU) or a pinned fingerprint that no longer matches. */
type HostKeyPrompt = { kind: 'untrusted' | 'mismatch'; fingerprint: string; expected: string; hostname: string; port: number };
type TrustOptions = { trustFingerprint: string; replaceHostKey?: boolean };
type TermHandle = { paint: () => void; fit: () => void; focus: () => void; selection: () => string };

const SSH_API = '/api/remote/ssh/sessions';
let sessionSeq = 0;
let lastCols = 100;
let lastRows = 30;

const b64Bytes = (b64: string): Uint8Array => {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
};
/** <= 12 KiB per request even for 3-byte characters; never splits a surrogate pair. */
const splitInput = (data: string, max = 4000): string[] => {
    const parts: string[] = [];
    for (let i = 0; i < data.length;) {
        let end = Math.min(data.length, i + max);
        const code = data.charCodeAt(end - 1);
        if (end < data.length && code >= 0xd800 && code <= 0xdbff) end--;
        parts.push(data.slice(i, end)); i = end;
    }
    return parts;
};
const deleteRemote = (sid: string) => {
    try { void fetch(`${SSH_API}/${encodeURIComponent(sid)}`, { method: 'DELETE', credentials: 'same-origin', keepalive: true }).catch(() => undefined); } catch { /* best effort */ }
};
const cleanLine = (t: string) => t.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 200);

class TermSession {
    readonly key: string;
    readonly term: Term;
    status: TermStatus = 'connecting';
    message = ''; fallback = false; auth: SshAuthHint | null = null;
    hostKey: HostKeyPrompt | null = null; notice = '';
    private pending: SshCreds | null = null; private noticeTimer = 0;
    title = ''; target: string; typedUser = '';
    sessionId: string | null = null;
    scrollOff = 0;
    sentCols = 0; sentRows = 0;
    handle: TermHandle | null = null;
    private es: EventSource | null = null;
    private decoder = new TextDecoder('utf-8', { fatal: false });
    private queue = ''; private flushTimer = 0; private resizeTimer = 0; private raf = 0;
    private chain: Promise<void> = Promise.resolve();
    private gen = 0;

    constructor(readonly host: Host, readonly notify: () => void) {
        this.key = `ssh-${++sessionSeq}`;
        this.term = new Term(lastCols, lastRows);
        const user = effectiveUser(host);
        this.target = `${user ? `${user}@` : ''}${bare(host.hostname)}:${host.port}`;
        this.term.onReply = d => this.send(d);
        this.term.onTitle = t => { this.title = t; this.notify(); };
    }

    get live() { return this.sessionId !== null && (this.status === 'connected' || this.status === 'connecting'); }

    schedulePaint() {
        if (this.raf || !this.handle) return;
        this.raf = requestAnimationFrame(() => { this.raf = 0; this.handle?.paint(); });
    }
    private stopStream() { if (this.es) { this.es.close(); this.es = null; } }
    private clearTimers() {
        window.clearTimeout(this.flushTimer); window.clearTimeout(this.resizeTimer); this.flushTimer = 0; this.resizeTimer = 0; this.queue = '';
    }
    private release() {
        this.stopStream(); this.clearTimers();
        const sid = this.sessionId; this.sessionId = null;
        if (sid) deleteRemote(sid);
    }
    private fail(message: string, fallback = false) {
        this.status = 'error'; this.message = message; this.fallback = fallback; this.auth = null; this.hostKey = null; this.pending = null;
        this.notify(); this.schedulePaint();
    }
    /** Non-fatal inline status (e.g. input back-pressure); never closes the terminal. */
    private flash(text: string) {
        this.notice = text;
        window.clearTimeout(this.noticeTimer);
        this.noticeTimer = window.setTimeout(() => { this.notice = ''; this.noticeTimer = 0; this.notify(); }, 3500);
        this.notify();
    }
    private note(text: string) { this.term.feed(`\r\n\x1b[90m[${cleanLine(text)}]\x1b[0m\r\n`); this.schedulePaint(); }

    async connect(creds: SshCreds = {}, trust?: TrustOptions): Promise<void> {
        this.release();
        const gen = ++this.gen;
        if (creds.username) this.typedUser = creds.username;
        this.status = 'connecting'; this.message = ''; this.auth = null; this.fallback = false; this.hostKey = null; this.pending = null;
        this.term.reset(); this.title = ''; this.scrollOff = 0;
        this.decoder = new TextDecoder('utf-8', { fatal: false });
        this.notify(); this.schedulePaint();
        const payload: Record<string, unknown> = { hostId: this.host.id, cols: this.term.cols, rows: this.term.rows };
        const username = creds.username || this.typedUser;
        if (username) payload.username = username;
        if (creds.password) payload.password = creds.password;
        if (creds.passphrase) payload.passphrase = creds.passphrase;
        if (trust) { payload.trustFingerprint = trust.trustFingerprint; if (trust.replaceHostKey) payload.replaceHostKey = true; }
        let res: Response;
        try {
            res = await fetch(SSH_API, {
                method: 'POST', credentials: 'same-origin', cache: 'no-store',
                headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(payload),
            });
        } catch {
            if (gen === this.gen) this.fail('Could not reach the server. Check your connection and try again.');
            return;
        }
        const data = ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>;
        if (gen !== this.gen) { if (res.ok && typeof data.sessionId === 'string') deleteRemote(data.sessionId); return; }
        const code = typeof data.error === 'string' ? data.error : '';
        const authType = data.authType === 'key' ? 'key' : data.authType === 'password' ? 'password' : null;
        if (res.ok) {
            if (typeof data.sessionId !== 'string') { this.fail('The server returned an invalid terminal session.'); return; }
            this.sessionId = data.sessionId;
            if (typeof data.username === 'string' && typeof data.hostname === 'string') this.target = `${data.username}@${bare(data.hostname)}:${typeof data.port === 'number' ? data.port : this.host.port}`;
            this.sentCols = typeof data.cols === 'number' ? data.cols : this.term.cols;
            this.sentRows = typeof data.rows === 'number' ? data.rows : this.term.rows;
            this.open(data.sessionId, gen);
            this.notify();
        } else if (res.status === 422 && (code === 'auth_required' || code === 'passphrase_required')) {
            this.auth = { kind: code, authType, hasStoredKey: data.hasStoredKey === true }; this.status = 'auth'; this.notify();
        } else if (res.status === 422 && code === 'host_key_untrusted' && typeof data.fingerprint === 'string' && data.fingerprint) {
            this.pending = creds;
            this.hostKey = { kind: 'untrusted', fingerprint: data.fingerprint, expected: '', hostname: typeof data.hostname === 'string' ? data.hostname : this.host.hostname, port: typeof data.port === 'number' ? data.port : this.host.port };
            this.status = 'auth'; this.notify();
        } else if (res.status === 409 && code === 'host_key_mismatch' && typeof data.actual === 'string' && data.actual) {
            this.pending = creds;
            this.hostKey = { kind: 'mismatch', fingerprint: data.actual, expected: typeof data.expected === 'string' ? data.expected : '', hostname: typeof data.hostname === 'string' ? data.hostname : this.host.hostname, port: typeof data.port === 'number' ? data.port : this.host.port };
            this.status = 'auth'; this.notify();
        } else if (res.status === 422 && code === 'passphrase_invalid') {
            this.auth = { kind: 'passphrase_invalid', authType: 'key', hasStoredKey: data.hasStoredKey === true };
            this.status = 'auth'; this.message = ERROR_TEXT.passphrase_invalid!; this.notify();
        } else if (res.status === 409 && code === 'credential_mismatch') {
            this.fail(ERROR_TEXT.credential_mismatch!);
        } else if (res.status === 403 && code === 'admin_trust_required') {
            this.fail(ERROR_TEXT.admin_trust_required!);
        } else if (res.status === 401 && code === 'auth_failed') {
            this.auth = { kind: 'auth_failed', authType, hasStoredKey: data.hasStoredKey === true };
            this.status = 'auth'; this.message = 'Authentication failed — check username, password, or key passphrase'; this.notify();
        } else if (res.status === 403) {
            this.fail('Technician or Administrator permission is required to open an SSH terminal.');
        } else if (res.status === 429) {
            this.fail('Too many active terminal sessions. Close an open tab and try again.');
        } else if (res.status === 404) {
            if (code === 'unknown_host' || code === 'host_not_found') this.fail('This host no longer exists. Refresh the inventory and try again.');
            else this.fail('The in-browser SSH terminal is not available on this server yet. You can still connect with your own SSH client.', true);
        } else {
            this.fail(`Could not open the terminal (${code || `HTTP ${res.status}`}).`);
        }
    }

    private open(sid: string, gen: number) {
        const es = new EventSource(`${SSH_API}/${encodeURIComponent(sid)}/stream`, { withCredentials: true });
        this.es = es;
        const live = () => gen === this.gen && this.es === es;
        const markUp = () => { if (live() && this.status === 'connecting') { this.status = 'connected'; this.notify(); this.handle?.fit(); } };
        es.onopen = markUp;
        es.addEventListener('ready', ev => {
            if (!live()) return;
            try {
                const d = JSON.parse((ev as MessageEvent<string>).data) as { cols?: unknown; rows?: unknown };
                if (typeof d.cols === 'number' && typeof d.rows === 'number') { this.sentCols = d.cols; this.sentRows = d.rows; }
            } catch { /* ignore */ }
            markUp(); this.handle?.fit();
        });
        es.addEventListener('data', ev => {
            if (!live()) return;
            markUp();
            try {
                const d = JSON.parse((ev as MessageEvent<string>).data) as { b64?: unknown };
                if (typeof d.b64 !== 'string') return;
                const text = this.decoder.decode(b64Bytes(d.b64), { stream: true });
                const before = this.term.sb.length;
                this.term.feed(text);
                if (this.scrollOff > 0) this.scrollOff += Math.max(0, this.term.sb.length - before);
                this.schedulePaint();
            } catch { /* malformed chunk */ }
        });
        es.addEventListener('exit', ev => {
            if (!live()) return;
            let d: { code?: unknown; signal?: unknown; reason?: unknown } = {};
            try { d = JSON.parse((ev as MessageEvent<string>).data) as typeof d; } catch { /* ignore */ }
            const reason = typeof d.reason === 'string' && d.reason ? d.reason : typeof d.code === 'number' ? `exit code ${d.code}` : typeof d.signal === 'string' && d.signal ? `signal ${d.signal}` : 'session closed';
            this.stopStream(); this.clearTimers(); this.sessionId = null;
            this.status = 'exited'; this.message = cleanLine(reason);
            this.note(`Session ended: ${reason}`); this.notify();
        });
        es.onerror = () => {
            if (!live() || this.status === 'exited') return;
            this.stopStream();
            this.status = 'error'; this.message = 'The terminal connection was lost.';
            this.note('Connection lost'); this.notify();
        };
    }

    cancelAuth() { if (this.status === 'auth') this.fail(this.hostKey ? 'Connection cancelled — the host key was not trusted.' : 'Sign-in cancelled.'); }
    /** Retries the connect with the fingerprint the user just approved, preserving the pending credentials. */
    trustHostKey() {
        const key = this.hostKey; const creds = this.pending ?? {};
        if (!key || this.status !== 'auth') return;
        void this.connect(creds, key.kind === 'mismatch' ? { trustFingerprint: key.fingerprint, replaceHostKey: true } : { trustFingerprint: key.fingerprint });
    }
    disconnect() {
        this.gen++; this.release();
        if (this.status !== 'exited' && this.status !== 'error') { this.status = 'exited'; this.message = 'Disconnected.'; this.note('Disconnected'); }
        this.notify();
    }
    dispose() {
        this.gen++; this.release(); this.handle = null; this.pending = null; window.clearTimeout(this.noticeTimer);
        if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    }
    private gone(closed = false) {
        this.stopStream(); this.clearTimers(); this.sessionId = null;
        this.status = 'exited'; this.message = closed ? 'The session was closed.' : 'The session is no longer available.';
        this.note(closed ? 'Session closed' : 'Session is no longer available'); this.notify();
    }

    private async post(sid: string, path: string, body: unknown): Promise<void> {
        try {
            const res = await fetch(`${SSH_API}/${encodeURIComponent(sid)}/${path}`, {
                method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
            });
            if (res.status === 429 || res.status === 410) {
                const body = await res.json().catch(() => null) as { error?: unknown } | null;
                const code = typeof body?.error === 'string' ? body.error : '';
                if (res.status === 429) {
                    if (code === 'input_backpressure' && sid === this.sessionId) this.flash('Terminal input is backed up — slow down; some input may be dropped.');
                    return;
                }
                if (sid === this.sessionId) this.gone(code === 'session_closed');
                return;
            }
            if (res.status === 404 && sid === this.sessionId) this.gone();
        } catch { /* transient; the stream reports real failures */ }
    }

    /** ~8 ms batching; control keys and pastes flush at once. */
    send(data: string) {
        if (!data || !this.live) return;
        this.queue += data;
        if (data.length > 1 || /[\x00-\x1f\x7f]/.test(data)) this.flush();
        else if (!this.flushTimer) this.flushTimer = window.setTimeout(() => this.flush(), 8);
    }
    private flush() {
        window.clearTimeout(this.flushTimer); this.flushTimer = 0;
        const sid = this.sessionId; const data = this.queue; this.queue = '';
        if (!sid || !data) return;
        for (const part of splitInput(data)) this.chain = this.chain.then(() => this.post(sid, 'input', { data: part }));
    }
    type(data: string) { this.scrollOff = 0; this.send(data); }
    paste(text: string) {
        const clean = text.replace(/\x1b/g, '').replace(/\r\n|\n/g, '\r');
        if (!clean) return;
        this.type(this.term.bracketed ? `\x1b[200~${clean}\x1b[201~` : clean);
    }
    requestResize(cols: number, rows: number) {
        lastCols = cols; lastRows = rows;
        window.clearTimeout(this.resizeTimer);
        this.resizeTimer = window.setTimeout(() => {
            const sid = this.sessionId;
            if (!sid || (cols === this.sentCols && rows === this.sentRows)) return;
            this.sentCols = cols; this.sentRows = rows;
            this.chain = this.chain.then(() => this.post(sid, 'resize', { cols, rows }));
        }, 120);
    }
    scrollBy(lines: number) {
        if (this.term.alt) return;
        this.scrollOff = clampInt(this.scrollOff + lines, 0, this.term.sb.length);
        this.schedulePaint();
    }
    clear() {
        this.term.clearAll(); this.scrollOff = 0;
        if (this.live && !this.term.alt) this.send('\x0c');
        this.schedulePaint();
    }
    async copy(): Promise<boolean> { return copyText(this.handle?.selection() || this.term.dump()); }
}

/* -------------------------------------------------------------------------- */
/* In-browser SSH terminal: views                                             */
/* -------------------------------------------------------------------------- */

const PROBE_LEN = 50;

function TermView({ s, onOs, onCopyCli, onReconnect }: { s: TermSession; onOs: () => void; onCopyCli: () => void; onReconnect: () => void }) {
    const screenRef = useRef<HTMLDivElement>(null);
    const railRef = useRef<HTMLDivElement>(null);
    const rowsRef = useRef<HTMLDivElement>(null);
    const probeRef = useRef<HTMLSpanElement>(null);
    const [scrolled, setScrolled] = useState(false);

    useEffect(() => {
        const screen = screenRef.current; const rowsEl = rowsRef.current; const probe = probeRef.current;
        const rail = railRef.current;
        if (!screen || !rowsEl || !probe || !rail) return undefined;
        const t = s.term; const cache: string[] = []; let liveBtn = false;
        const paint = () => {
            const sbLen = t.sb.length;
            if (t.alt) s.scrollOff = 0;
            s.scrollOff = clampInt(s.scrollOff, 0, sbLen);
            const off = s.scrollOff;
            while (rowsEl.childElementCount > t.rows) { rowsEl.lastElementChild?.remove(); cache.pop(); }
            while (rowsEl.childElementCount < t.rows) { const d = document.createElement('div'); d.className = 'rmt-term-row'; rowsEl.appendChild(d); cache.push(''); }
            for (let r = 0; r < t.rows; r++) {
                const idx = sbLen - off + r;
                const line = idx < sbLen ? t.sb[idx] : t.grid[idx - sbLen];
                const cur = off === 0 && t.showCursor && r === t.cy ? t.cx : -1;
                const html = rowHtml(line, t.cols, cur);
                if (html !== cache[r]) { cache[r] = html; const el = rowsEl.children[r]; if (el) el.innerHTML = html; }
            }
            // Keep native dragging and touch scrolling without mounting every history row.
            const history = t.alt ? 0 : sbLen;
            const spacer = rail.firstElementChild as HTMLElement;
            const height = `calc(100% + ${history * 17}px)`;
            if (spacer.style.height !== height) spacer.style.height = height;
            const top = (history - off) * 17;
            if (Math.abs(rail.scrollTop - top) > 8.5) rail.scrollTop = top;
            const want = off > 0;
            if (want !== liveBtn) { liveBtn = want; setScrolled(want); }
        };
        const fit = () => {
            const box = probe.getBoundingClientRect();
            const cw = box.width / PROBE_LEN; const ch = box.height;
            const availW = screen.clientWidth; const availH = screen.clientHeight;
            if (!(cw > 1) || !(ch > 1) || availW < cw * 4 || availH < ch * 2) return;
            const cols = Math.floor(availW / cw); const rows = Math.floor(availH / ch);
            if (cols !== t.cols || rows !== t.rows) { t.resize(cols, rows); s.notify(); paint(); }
            if (t.cols !== s.sentCols || t.rows !== s.sentRows) s.requestResize(t.cols, t.rows);
        };
        const handle: TermHandle = {
            paint, fit,
            focus: () => screen.focus({ preventScroll: true }),
            selection: () => { const sel = window.getSelection(); return sel && sel.rangeCount > 0 && screen.contains(sel.anchorNode) ? sel.toString() : ''; },
        };
        s.handle = handle;
        const ro = new ResizeObserver(() => fit());
        ro.observe(screen);
        const wheel = (e: WheelEvent) => {
            const dir = Math.sign(e.deltaY);
            if (!dir) return;
            e.preventDefault();
            if (t.alt) s.send((dir < 0 ? (t.appCursor ? '\x1bOA' : '\x1b[A') : (t.appCursor ? '\x1bOB' : '\x1b[B')).repeat(3));
            else s.scrollBy(-dir * 3);
        };
        screen.addEventListener('wheel', wheel, { passive: false });
        void document.fonts?.ready.then(fit).catch(() => undefined);
        fit(); paint(); screen.focus({ preventScroll: true });
        return () => { ro.disconnect(); screen.removeEventListener('wheel', wheel); if (s.handle === handle) s.handle = null; };
    }, [s]);

    const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
        if (e.nativeEvent.isComposing || e.metaKey) return;
        const altGr = e.getModifierState('AltGraph');
        const { key } = e;
        if (e.ctrlKey && !altGr && e.shiftKey && key.toLowerCase() === 'c') { e.preventDefault(); e.stopPropagation(); void s.copy(); return; }
        /* Ctrl+V / Ctrl+Shift+V fall through to the browser's paste event (see onPaste). */
        if (e.ctrlKey && !altGr && key.toLowerCase() === 'v') return;
        if (e.shiftKey && (key === 'PageUp' || key === 'PageDown')) {
            e.preventDefault(); e.stopPropagation(); s.scrollBy((key === 'PageUp' ? 1 : -1) * Math.max(1, s.term.rows - 1)); return;
        }
        const seq = keySeq(e, altGr, s.term.appCursor);
        if (seq === null) return;
        e.preventDefault(); e.stopPropagation();
        s.type(seq);
    };
    const onPaste = (e: ReactClipboardEvent<HTMLDivElement>) => {
        e.preventDefault(); e.stopPropagation();
        s.paste(e.clipboardData.getData('text'));
    };

    return (
        <div className="rmt-term">
            <div ref={screenRef} className="rmt-term-scr" tabIndex={0} role="textbox" aria-multiline="true" aria-label={`SSH terminal for ${s.host.name}`}
                onKeyDown={onKeyDown} onPaste={onPaste}>
                <div ref={rowsRef} className="rmt-term-rows" />
                <span ref={probeRef} className="rmt-term-probe" aria-hidden="true">{'M'.repeat(PROBE_LEN)}</span>
            </div>
            <div ref={railRef} className="rmt-term-scroll" tabIndex={-1} aria-hidden="true"
                onScroll={e => {
                    const rail = e.currentTarget;
                    const offset = Math.round((rail.scrollHeight - rail.clientHeight - rail.scrollTop) / 17);
                    if (offset !== s.scrollOff) s.scrollBy(offset - s.scrollOff);
                }}><div /></div>
            {scrolled ? <button type="button" className="app-primary-button rmt-term-live" onClick={() => { s.scrollOff = 0; s.schedulePaint(); s.handle?.focus(); }}>↓ Live</button> : null}
            {s.status === 'connecting' || s.status === 'auth' ? (
                <div className="rmt-term-ovl" role="status"><div>
                    <strong>{s.status === 'auth' ? (s.hostKey ? 'Waiting for host key confirmation…' : 'Waiting for sign-in…') : `Connecting to ${s.target}…`}</strong>
                    <span style={{ fontSize: 12, opacity: 0.75 }}>{s.host.name}</span>
                </div></div>
            ) : null}
            {s.status === 'error' ? (
                <div className="rmt-term-ovl" role="alert"><div>
                    <strong>{s.fallback ? 'In-browser terminal unavailable' : 'Terminal disconnected'}</strong>
                    <span style={{ fontSize: 13 }}>{s.message}</span>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
                        <button type="button" className="app-primary-button" onClick={onReconnect}>{s.fallback ? 'Retry' : 'Reconnect'}</button>
                        {s.fallback ? <button type="button" className="app-secondary-button" onClick={onOs}>Open in OS SSH client</button> : null}
                        {s.fallback ? <button type="button" className="app-secondary-button" onClick={onCopyCli}>Copy ssh command</button> : null}
                    </div>
                </div></div>
            ) : null}
            {s.status === 'exited' ? (
                <div className="rmt-term-end" role="status">
                    <span style={{ flex: 1 }}>Session ended{s.message ? ` — ${s.message}` : ''}</span>
                    <button type="button" className="app-primary-button" style={{ padding: '3px 10px', fontSize: 12 }} onClick={onReconnect}>Reconnect</button>
                </div>
            ) : null}
        </div>
    );
}

function SshAuthModal({ s, onSubmit, onCancel }: { s: TermSession; onSubmit: (creds: SshCreds) => void; onCancel: () => void }) {
    const hint = s.auth;
    const [username, setUsername] = useState(s.typedUser || effectiveUser(s.host));
    const [mode, setMode] = useState<'password' | 'key'>(hint?.kind === 'passphrase_required' || hint?.kind === 'passphrase_invalid' || hint?.authType === 'key' ? 'key' : 'password');
    const [secret, setSecret] = useState('');
    const submit = (event: FormEvent) => {
        event.preventDefault();
        const user = username.trim();
        onSubmit({ ...(user ? { username: user } : {}), ...(secret ? (mode === 'key' ? { passphrase: secret } : { password: secret }) : {}) });
    };
    return (
        <Modal title={`SSH sign-in · ${s.host.name}`} onClose={onCancel} width={440}>
            <form onSubmit={submit} className="rmt-ssh-form" autoComplete="off">
                <div className="rmt-mono rmt-muted">{s.target}</div>
                {hint?.kind === 'auth_failed' ? <Note kind="error">Authentication failed — check username, password, or key passphrase</Note> : null}
                {hint?.kind === 'passphrase_invalid' ? <Note kind="error">{ERROR_TEXT.passphrase_invalid}</Note> : null}
                {hint?.kind === 'passphrase_required' ? <Note kind="info">{hint.hasStoredKey ? 'The stored private key for this host is passphrase-protected.' : 'This host’s private key is passphrase-protected.'} Enter its passphrase to continue.</Note> : null}
                {hint?.kind === 'auth_required' ? <Note kind="info">Enter your SSH credentials.{hint.hasStoredKey ? ' A stored key is available.' : ''}</Note> : null}
                <Field label="Username"><input className="app-input" value={username} maxLength={128} autoComplete="off" spellCheck={false} onChange={e => setUsername(e.target.value)} /></Field>
                <div className="rmt-pills" role="group" aria-label="Authentication method">
                    <button type="button" className="rmt-pill" aria-pressed={mode === 'password'} onClick={() => { if (mode !== 'password') { setMode('password'); setSecret(''); } }}>Password</button>
                    <button type="button" className="rmt-pill" aria-pressed={mode === 'key'} onClick={() => { if (mode !== 'key') { setMode('key'); setSecret(''); } }}>Key passphrase</button>
                </div>
                <Field label={mode === 'key' ? 'Private key passphrase (leave blank if none)' : 'Password'}>
                    <input className="app-input" type="password" data-initial-focus={s.typedUser || effectiveUser(s.host) ? '' : undefined} value={secret} autoComplete="new-password" onChange={e => setSecret(e.target.value)} />
                </Field>
                <div className="rmt-muted" style={{ fontSize: 12 }}>Used for this connection only — never stored in the browser or the vault.</div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" className="app-secondary-button" onClick={onCancel}>Cancel</button>
                    <button type="submit" className="app-primary-button" disabled={!username.trim() && !secret}>Connect</button>
                </div>
            </form>
        </Modal>
    );
}

function HostKeyModal({ s, onTrust, onCancel }: { s: TermSession; onTrust: () => void; onCancel: () => void }) {
    const key = s.hostKey!;
    const mismatch = key.kind === 'mismatch';
    const [copied, setCopied] = useState('');
    const copy = async (label: string, value: string) => { setCopied((await copyText(value)) ? label : 'failed'); };
    const print = (label: string, value: string, tint?: string) => (
        <div className="rmt-fingerprint">
            <div className="rmt-between"><span className="rmt-h">{label}</span>
                <button type="button" className="rmt-pill" aria-label={`Copy ${label}`} disabled={!value} onClick={() => void copy(label, value)}>{copied === label ? 'Copied' : 'Copy'}</button>
            </div>
            <code className="rmt-pre rmt-mono" style={tint ? { borderColor: tint } : undefined} aria-label={label}>{value || 'unknown'}</code>
        </div>
    );
    return (
        <Modal title={mismatch ? 'SSH host key changed' : 'Trust SSH host fingerprint'} onClose={onCancel} width={540}>
            <div className="rmt-ssh-form">
                <div><strong>{s.host.name}</strong> <span className="rmt-muted rmt-mono">{bare(key.hostname)}:{key.port}</span></div>
                {mismatch ? (
                    <Note kind="error">
                        <strong>Warning — the server fingerprint has changed</strong> The server may have been rebuilt or reinstalled — or someone may be intercepting the connection (MITM).
                        Your vaulted credentials were <strong>not</strong> sent. Only continue if you can verify the new fingerprint with the server owner.
                    </Note>
                ) : (
                    <Note kind="info">This is your first connection to this host. Verify the fingerprint below matches your server (for example with <code className="rmt-mono">ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>) before trusting it.</Note>
                )}
                {mismatch ? (
                    <>
                        {print('Expected (pinned)', key.expected)}
                        {print('Received (server)', key.fingerprint, '#ef4444')}
                    </>
                ) : print('SHA-256 fingerprint', key.fingerprint)}
                {copied === 'failed' ? <span className="rmt-muted" role="status" style={{ fontSize: 12 }}>Copy failed — select the text manually.</span> : null}
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
                    <button type="button" className="app-secondary-button" data-cancel onClick={onCancel}>Cancel</button>
                    <button type="button" className={mismatch ? 'app-secondary-button rmt-danger' : 'app-primary-button'} onClick={onTrust}>
                        {mismatch ? 'Replace Fingerprint & Connect (Admin)' : 'Trust & Connect'}
                    </button>
                </div>
            </div>
        </Modal>
    );
}

function SnippetRunModal({ snippet, onClose, onSend }: { snippet: Snippet; onClose: () => void; onSend: (text: string, enter: boolean) => void }) {
    const [values, setValues] = useState<Record<string, string>>({});
    const text = substitute(snippet.command, values);
    const unresolved = /\{\{\s*[A-Za-z_][A-Za-z0-9_]{0,31}\s*\}\}/.test(text);
    return (
        <Modal title={`Send “${snippet.name}”`} onClose={onClose} width={500}>
            <div className="rmt-vars">
                {snippet.variables.map(name => (
                    <Field key={name} label={`{{${name}}}`}><input spellCheck={false} className="app-input rmt-mono" value={values[name] ?? ''} placeholder={name} onChange={e => setValues(c => ({ ...c, [name]: e.target.value }))} /></Field>
                ))}
            </div>
            <div className="rmt-command"><div className="rmt-h rmt-mono">&gt;_ Command preview</div><pre className="rmt-pre rmt-mono" aria-label="Command preview">{text}</pre></div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="app-secondary-button" onClick={onClose}>Cancel</button>
                <button type="button" className="app-secondary-button" disabled={unresolved} onClick={() => onSend(text, false)}>Insert (no Enter)</button>
                <button type="button" className="app-primary-button" disabled={unresolved} onClick={() => onSend(text, true)}>Run</button>
            </div>
        </Modal>
    );
}

const STATUS_COLOR: Record<TermStatus, string> = { connecting: '#f59e0b', auth: '#f59e0b', connected: '#22c55e', exited: '#94a3b8', error: '#ef4444' };
const STATUS_LABEL: Record<TermStatus, string> = { connecting: 'Connecting', auth: 'Sign-in needed', connected: 'Connected', exited: 'Ended', error: 'Error' };

function TerminalWorkspace({ sessions, activeKey, hosts, snippets, onSelect, onClose, onReconnect, onNewSession, onQuick, onOpenHost, onOsLaunch, onCopyCli }: {
    sessions: TermSession[]; activeKey: string | null; hosts: Host[]; snippets: Snippet[];
    onSelect: (key: string) => void; onClose: (key: string) => void; onReconnect: (s: TermSession, creds?: SshCreds) => void;
    onNewSession: () => void; onQuick: () => void; onOpenHost: (host: Host) => void; onOsLaunch: (host: Host) => void; onCopyCli: (host: Host) => void;
}) {
    const active = sessions.find(x => x.key === activeKey) ?? sessions[0] ?? null;
    const boxRef = useRef<HTMLDivElement>(null);
    const [fs, setFs] = useState(false);
    const [expanded, setExpanded] = useState(false);
    const [runSnippet, setRunSnippet] = useState<Snippet | null>(null);
    const [notice, setNotice] = useState('');
    const sshSnippets = useMemo(() => snippets.filter(sn => sn.protocols.length === 0 || sn.protocols.includes('ssh')), [snippets]);
    const recent = useMemo(() => hosts.filter(h => h.protocol === 'ssh')
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || (Date.parse(b.lastConnectedAt ?? '') || 0) - (Date.parse(a.lastConnectedAt ?? '') || 0)).slice(0, 8), [hosts]);

    useEffect(() => {
        const on = () => setFs(document.fullscreenElement !== null && document.fullscreenElement === boxRef.current);
        document.addEventListener('fullscreenchange', on);
        return () => document.removeEventListener('fullscreenchange', on);
    }, []);
    useEffect(() => { if (!notice) return undefined; const timer = setTimeout(() => setNotice(''), 2200); return () => clearTimeout(timer); }, [notice]);

    useEffect(() => {
        const box = boxRef.current;
        if (!box || !active) return;
        const fit = () => {
            const top = Math.max(0, box.getBoundingClientRect().top);
            box.style.setProperty('--term-top', `${Math.ceil(top) + 24}px`);
        };
        const observer = new ResizeObserver(fit);
        observer.observe(box.closest('.rmt') ?? box);
        window.addEventListener('resize', fit);
        fit();
        const selected = box.querySelector<HTMLElement>('.rmt-stab[aria-selected=true]');
        if (selected?.parentElement) {
            const strip = selected.parentElement;
            const delta = selected.getBoundingClientRect().left - strip.getBoundingClientRect().left;
            strip.scrollLeft += Math.min(0, delta - 4) + Math.max(0, delta + selected.offsetWidth + 4 - strip.clientWidth);
        }
        return () => { observer.disconnect(); window.removeEventListener('resize', fit); };
    }, [active, expanded, fs]);

    if (!active) {
        return (
            <div className="app-panel rmt-welcome">
                <span className="rmt-pre rmt-mono" style={{ color: '#99f6e4', fontSize: 18, lineHeight: 1 }} aria-hidden="true">&gt;_</span>
                <h2 style={{ margin: 0, fontSize: 19 }}>Start an SSH session</h2>
                <p className="rmt-muted">Connect from your browser. Sessions stay open while you switch between Remote tabs.</p>
                <div className="rmt-pills">
                    <button type="button" className="app-primary-button" onClick={onQuick}>+ Quick Connect</button>
                    <button type="button" className="app-secondary-button" onClick={onNewSession}>Browse hosts</button>
                </div>
                {recent.length > 0 ? (
                    <>
                        <p className="rmt-h" style={{ marginTop: 12 }}>Saved SSH hosts</p>
                        <div className="rmt-pills">
                            {recent.map(h => <button key={h.id} type="button" className="rmt-pill rmt-launch" title={h.hostname} onClick={() => onOpenHost(h)}>{h.pinned ? '★ ' : '› '}{h.name}</button>)}
                        </div>
                    </>
                ) : null}
            </div>
        );
    }

    const toggleFs = () => {
        const box = boxRef.current;
        if (!box) return;
        if (document.fullscreenElement) { void document.exitFullscreen().catch(() => undefined); return; }
        if (expanded) { setExpanded(false); return; }
        if (typeof box.requestFullscreen === 'function') box.requestFullscreen().catch(() => setExpanded(true)); else setExpanded(true);
    };
    const sendText = (text: string, enter: boolean) => {
        active.type(`${text.replace(/[\r\n]+$/, '').replace(/\r?\n/g, '\r')}${enter ? '\r' : ''}`);
        active.handle?.focus();
    };
    const doCopy = async () => setNotice((await active.copy()) ? 'Copied' : 'Copy failed');
    const doPaste = async () => {
        try { active.paste(await navigator.clipboard.readText()); active.handle?.focus(); } catch { setNotice('Clipboard blocked — press Ctrl+Shift+V in the terminal'); }
    };
    const ended = active.status === 'exited' || active.status === 'error';

    return (
        <div ref={boxRef} className={`rmt-termbox${expanded ? ' rmt-termbox-exp' : ''}`}>
            <div className="rmt-sess" role="tablist" aria-label="Terminal sessions">
                {sessions.map(x => (
                    <div key={x.key} className="rmt-stab" role="tab" aria-selected={x.key === active.key}>
                        <button type="button" className="rmt-stab-main" onClick={() => onSelect(x.key)} title={`${x.target} · ${STATUS_LABEL[x.status]}${x.title ? ` · ${x.title}` : ''}`}>
                            <span className={`rmt-dot${x.status === 'connecting' || x.status === 'auth' ? ' rmt-pulse' : ''}`} style={{ background: STATUS_COLOR[x.status] }} />
                            <span className="rmt-stab-name">{x.host.name}</span>
                            {x.title ? <span className="rmt-stab-sub rmt-truncate">{x.title}</span> : null}
                        </button>
                        {x.status === 'exited' || x.status === 'error' ? <button type="button" className="rmt-icon" aria-label={`Reconnect ${x.host.name}`} title="Reconnect" onClick={() => onReconnect(x)}>↻</button> : null}
                        <button type="button" className="rmt-icon" aria-label={`Close ${x.host.name}`} title="Close tab" onClick={() => onClose(x.key)}>×</button>
                    </div>
                ))}
                <button type="button" className="rmt-pill" onClick={onNewSession}>+ New</button>
                <button type="button" className="rmt-pill" onClick={onQuick}>+ Quick Connect</button>
            </div>

            <div className="rmt-ttool">
                <div className="rmt-toolgroup">
                    <span className="rmt-mono rmt-truncate" style={{ maxWidth: 'min(100%,320px)', fontWeight: 600 }} title={active.target}>{active.target}</span>
                    <span className="rmt-badge rmt-tone" style={tone(STATUS_COLOR[active.status])}>{STATUS_LABEL[active.status]}</span>
                    <span className="rmt-muted rmt-mono" title="Terminal size">{active.term.cols} × {active.term.rows}</span>
                </div>
                <div className="rmt-toolgroup">
                    <select className="app-input" aria-label="Send snippet" value="" disabled={!active.live || sshSnippets.length === 0}
                        onChange={e => {
                            const sn = sshSnippets.find(x => x.id === e.target.value);
                            if (!sn) return;
                            if (sn.variables.length > 0) setRunSnippet(sn); else sendText(sn.command, true);
                        }}>
                        <option value="">{sshSnippets.length === 0 ? 'No SSH snippets' : 'Send snippet…'}</option>
                        {sshSnippets.map(sn => <option key={sn.id} value={sn.id}>{sn.category} · {sn.name}{sn.variables.length ? ' …' : ''}</option>)}
                    </select>
                    <button type="button" className="app-secondary-button" onClick={() => onReconnect(active)} disabled={active.status === 'connecting'}>Reconnect</button>
                    <button type="button" className="app-secondary-button" onClick={() => { active.clear(); active.handle?.focus(); }}>Clear</button>
                    <button type="button" className="app-secondary-button" onClick={() => void doCopy()} title="Copy selection (or the whole buffer). Ctrl+Shift+C">Copy</button>
                    <button type="button" className="app-secondary-button" onClick={() => void doPaste()} disabled={!active.live} title="Paste. Ctrl+Shift+V">Paste</button>
                    <button type="button" className="app-secondary-button" onClick={toggleFs}>{fs || expanded ? 'Exit fullscreen' : 'Fullscreen'}</button>
                    <button type="button" className="app-secondary-button rmt-danger" onClick={() => active.disconnect()} disabled={ended}>Disconnect</button>
                </div>
                {notice || active.notice ? <span className="rmt-muted" role="status" style={{ fontSize: 12 }}>{notice || active.notice}</span> : null}
            </div>

            <TermView key={active.key} s={active} onOs={() => onOsLaunch(active.host)} onCopyCli={() => onCopyCli(active.host)} onReconnect={() => onReconnect(active)} />

            {active.status === 'auth' && active.hostKey ? (
                <HostKeyModal key={`${active.key}-${active.hostKey.kind}-${active.hostKey.fingerprint}`} s={active} onCancel={() => active.cancelAuth()} onTrust={() => active.trustHostKey()} />
            ) : null}
            {active.status === 'auth' && active.auth ? (
                <SshAuthModal key={`${active.key}-${active.auth.kind}-${active.message}`} s={active} onCancel={() => active.cancelAuth()} onSubmit={creds => onReconnect(active, creds)} />
            ) : null}
            {runSnippet ? <SnippetRunModal snippet={runSnippet} onClose={() => setRunSnippet(null)} onSend={(text, enter) => { setRunSnippet(null); sendText(text, enter); }} /> : null}
        </div>
    );
}

/* -------------------------------------------------------------------------- */
/* Page state                                                                 */
/* -------------------------------------------------------------------------- */

type TabId = 'hosts' | 'terminal' | 'snippets' | 'credentials' | 'audit';
type Filter = 'all' | 'pinned' | Protocol;
type Toast = { kind: 'error' | 'info'; text: string } | null;

function RemotePage({ apiBase }: PageProps) {
    const base = apiBase || DEFAULT_API_BASE;
    const [tab, setTab] = useState<TabId>('hosts');
    const [hosts, setHosts] = useState<Host[]>([]);
    const [folders, setFolders] = useState<Folder[]>([]);
    const [credentials, setCredentials] = useState<Credential[]>([]);
    const [snippets, setSnippets] = useState<Snippet[]>([]);
    const [audit, setAudit] = useState<AuditEntry[]>([]);
    const [links, setLinks] = useState<LinkOptions>({ contacts: [], tickets: [] });
    const [loading, setLoading] = useState(true);
    const [toast, setToast] = useState<Toast>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [filter, setFilter] = useState<Filter>('all');
    const [folderSel, setFolderSel] = useState<string | null>(null);
    const [search, setSearch] = useState('');
    const [env, setEnv] = useState('all');
    const [tag, setTag] = useState('all');
    const [snippetCategory, setSnippetCategory] = useState('all');
    const [snippetSearch, setSnippetSearch] = useState('');
    const [modal, setModal] = useState<
        | { kind: 'host'; host: Host | null; initial: HostDraft } | { kind: 'folder'; folder: Folder | null } | { kind: 'quick' }
        | { kind: 'credential'; credential: Credential | null } | { kind: 'snippet'; snippet: Snippet | null }
        | { kind: 'delete'; label: string; run: () => Promise<void> } | null>(null);
    const importRef = useRef<HTMLInputElement>(null);
    const [sessions, setSessions] = useState<TermSession[]>([]);
    const [activeKey, setActiveKey] = useState<string | null>(null);
    const [, bump] = useReducer((n: number) => n + 1, 0);
    const sessionsRef = useRef<TermSession[]>([]);
    sessionsRef.current = sessions;
    useEffect(() => {
        const hide = () => { for (const s of sessionsRef.current) s.dispose(); };
        window.addEventListener('pagehide', hide);
        return () => { window.removeEventListener('pagehide', hide); hide(); };
    }, []);

    const say =useCallback((kind: 'error' | 'info', text: string) => setToast({ kind, text }), []);
    useEffect(() => { if (toast?.kind === 'info') { const t = setTimeout(() => setToast(null), 4000); return () => clearTimeout(t); } return undefined; }, [toast]);

    const loadCore = useCallback(async () => {
        try {
            const [h, f, c, s] = await Promise.all([
                api<{ hosts: Host[] }>(base, 'hosts'), api<{ folders: Folder[] }>(base, 'folders'),
                api<{ credentials: Credential[] }>(base, 'credentials'), api<{ snippets: Snippet[] }>(base, 'snippets'),
            ]);
            setHosts(h.hosts); setFolders(f.folders); setCredentials(c.credentials); setSnippets(s.snippets);
            api<LinkOptions>(base, 'link-options').then(setLinks).catch(() => undefined);
        } catch (e) { say('error', describeError(e)); } finally { setLoading(false); }
    }, [base, say]);
    const loadAudit = useCallback(async () => {
        try { setAudit((await api<{ entries: AuditEntry[] }>(base, 'audit?limit=300')).entries); } catch (e) { say('error', describeError(e)); }
    }, [base, say]);
    useEffect(() => { void loadCore(); }, [loadCore]);
    useEffect(() => { if (tab === 'audit') void loadAudit(); }, [tab, loadAudit]);

    const run = useCallback(async (key: string, work: () => Promise<void>) => {
        setBusy(key);
        try { await work(); } catch (e) { say('error', describeError(e)); } finally { setBusy(null); }
    }, [say]);

    const folderById = useMemo(() => new Map(folders.map(f => [f.id, f])), [folders]);
    const flat = useMemo(() => flattenFolders(folders), [folders]);
    const allTags = useMemo(() => [...new Set(hosts.flatMap(h => h.tags))].sort(), [hosts]);
    const folderScope = useMemo(() => (folderSel && folderSel !== '__none' ? descendantIds(folders, folderSel) : null), [folders, folderSel]);

    const visible = useMemo(() => {
        const needle = search.trim().toLowerCase();
        return hosts.filter(h => {
            if (filter === 'pinned' && !h.pinned) return false;
            if (filter !== 'all' && filter !== 'pinned' && h.protocol !== filter) return false;
            if (folderSel === '__none' && h.folderId) return false;
            if (folderScope && !(h.folderId && folderScope.has(h.folderId))) return false;
            if (env !== 'all' && h.environment !== env) return false;
            if (tag !== 'all' && !h.tags.includes(tag)) return false;
            return !needle || [h.name, h.hostname, h.notes, h.username, ...h.tags].some(v => v.toLowerCase().includes(needle));
        });
    }, [hosts, filter, folderSel, folderScope, env, tag, search]);

    const patchHost = (updated: Host) => setHosts(current => current.map(h => (h.id === updated.id ? updated : h)));

    const connect = (host: Host) => run(`c:${host.id}`, async () => {
        const launch = await api<Launch>(base, `hosts/${host.id}/launch`, 'POST');
        patchHost(launch.host);
        await openLaunch(base, launch);
        say('info', host.protocol === 'rdp' ? `Downloaded ${host.name}.rdp` : `Launching ${launch.uri}`);
    });
    const openTerminal = (host: Host) => {
        const s = new TermSession(host, bump);
        setSessions(current => [...current, s]); setActiveKey(s.key); setTab('terminal');
        void s.connect();
    };
    const closeSession = (key: string) => {
        const index = sessions.findIndex(x => x.key === key);
        sessions[index]?.dispose();
        const rest = sessions.filter(x => x.key !== key);
        setSessions(rest);
        setActiveKey(current => (current === key ? rest[Math.max(0, index - 1)]?.key ?? null : current));
    };
    const copyCli = (host: Host) => { void copyText(cliFor(host)).then(ok => say(ok ? 'info' : 'error', ok ? 'Copied CLI command.' : 'Copy failed — select the command manually.')); };
    const probe = (host: Host) => run(`p:${host.id}`, async () => patchHost((await api<{ host: Host }>(base, `hosts/${host.id}/probe`, 'POST')).host));
    const probeVisible = () => run('probe-all', async () => {
        const ids = visible.map(h => h.id);
        for (let i = 0; i < ids.length; i += 8) {
            const result = await api<{ hosts: Host[] }>(base, 'hosts/probe-batch', 'POST', { ids: ids.slice(i, i + 8) });
            setHosts(current => current.map(h => result.hosts.find(r => r.id === h.id) ?? h));
        }
        say('info', `Probed ${ids.length} host${ids.length === 1 ? '' : 's'}.`);
    });
    const togglePin = (host: Host) => run(`pin:${host.id}`, async () => patchHost((await api<{ host: Host }>(base, `hosts/${host.id}`, 'PUT', { pinned: !host.pinned })).host));

    const saveHost = async (existing: Host | null, draft: HostDraft) => {
        const body = {
            name: draft.name.trim(), hostname: draft.hostname.trim(), port: draft.port, protocol: draft.protocol, username: draft.username.trim(),
            folderId: draft.folderId || null, credentialId: draft.credentialId || null, environment: draft.environment,
            tags: [...new Set(draft.tags.split(',').map(t => t.trim()).filter(Boolean))].slice(0, 20), webUrl: draft.webUrl.trim(), notes: draft.notes,
            contactId: draft.contactId || null, ticketId: draft.ticketId || null, pinned: draft.pinned,
        };
        const saved = existing
            ? (await api<{ host: Host }>(base, `hosts/${existing.id}`, 'PUT', body)).host
            : (await api<{ host: Host }>(base, 'hosts', 'POST', body)).host;
        setHosts(current => (existing ? current.map(h => (h.id === saved.id ? saved : h)) : [saved, ...current]));
        void loadCore(); setModal(null);
    };

    const quickBody = (q: NonNullable<ReturnType<typeof parseQuick>>) => ({ name: q.hostname, hostname: q.hostname, port: q.port, protocol: q.protocol, username: q.username });
    const deleteHost = (host: Host) => setModal({
        kind: 'delete', label: `host “${host.name}”`,
        run: async () => { await api(base, `hosts/${host.id}`, 'DELETE'); setHosts(c => c.filter(h => h.id !== host.id)); void loadCore(); },
    });

    const exportFile = (path: string, fallback: string) => run(`x:${path}`, () => download(base, path, fallback));
    const importFile = (file: File | undefined) => {
        if (!file) return;
        void run('import', async () => {
            if (file.size > 1_000_000) throw new ApiError(400, 'invalid_input');
            let parsed: unknown;
            try { parsed = JSON.parse(await file.text()); } catch { throw new ApiError(400, 'invalid_input'); }
            if (new TextEncoder().encode(JSON.stringify(parsed)).length > MAX_IMPORT_BYTES) throw new ApiError(413, 'import_too_large');
            const result = await api<{ created: number; skipped: number; foldersCreated: number }>(base, 'hosts/import/json', 'POST', parsed);
            say('info', `Imported ${result.created} host(s), skipped ${result.skipped} duplicate(s), ${result.foldersCreated} new folder(s).`);
            await loadCore();
        });
    };

    const contactName = (id: string | null) => (id ? links.contacts.find(c => c.id === id)?.name ?? 'Contact' : null);
    const ticketLabel = (id: string | null) => {
        if (!id) return null;
        const ticket = links.tickets.find(t => t.id === id);
        return ticket ? `${ticket.ticketNumber != null ? `#${ticket.ticketNumber}` : 'Ticket'}` : 'Ticket';
    };

    const sideCount = (id: string) => { const scope = descendantIds(folders, id); return hosts.filter(h => h.folderId && scope.has(h.folderId)).length; };

    return (
        <div className="rmt" data-plugin-extension="remote-home">
            <style>{CSS}</style>
            <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, gap: 8, flexWrap: 'wrap' }}>
                <div>
                    <h1 style={{ margin: 0, fontSize: 22 }}>Remote Access</h1>
                    <p className="rmt-muted" style={{ margin: 0, fontSize: 13 }}>Manage hosts, check reachability and launch sessions.</p>
                </div>
                <span className="rmt-muted" style={{ fontSize: 12 }}>{hosts.length} hosts · {hosts.filter(h => h.lastStatus === 'online').length} online</span>
            </header>
            {toast ? <div style={{ marginBottom: 10 }}><Note kind={toast.kind}>{toast.text}</Note></div> : null}

            <div className={tab === 'terminal' ? 'rmt-shell rmt-shell-terminal' : 'rmt-shell'}>
                <aside className="app-panel rmt-side" aria-label="Remote navigation">
                    <button type="button" className="app-primary-button" onClick={() => setModal({ kind: 'quick' })}><span className="rmt-mono" aria-hidden="true">&gt;_</span> Quick Connect</button>
                    <div>
                        <p className="rmt-h" style={{ marginBottom: 6 }}>Inventory</p>
                        <div className="rmt-pills">
                            <button type="button" className="rmt-pill" aria-pressed={filter === 'all'} onClick={() => { setFilter('all'); setTab('hosts'); }}>All Hosts <b>{hosts.length}</b></button>
                            <button type="button" className="rmt-pill" aria-pressed={filter === 'pinned'} onClick={() => { setFilter('pinned'); setTab('hosts'); }}>Pinned <b>{hosts.filter(h => h.pinned).length}</b></button>
                            {PROTOCOLS.map(p => <button key={p} type="button" className="rmt-pill" aria-pressed={filter === p} onClick={() => { setFilter(p); setTab('hosts'); }}>
                                <span className="rmt-dot" style={{ background: PROTOCOL_COLOR[p] }} />{p.toUpperCase()}
                                <b>{hosts.filter(h => h.protocol === p).length}</b>
                            </button>)}
                        </div>
                    </div>
                    <div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                            <p className="rmt-h">Folders</p>
                            <button type="button" className="rmt-pill" onClick={() => setModal({ kind: 'folder', folder: null })}>+ Folder</button>
                        </div>
                        <div role="group" aria-label="Folders">
                            <div className="rmt-row" aria-current={folderSel === null}>
                                <button type="button" className="rmt-choice" aria-pressed={folderSel === null} onClick={() => { setFolderSel(null); setTab('hosts'); }}>All folders <b>{hosts.length}</b></button>
                            </div>
                            {flat.map(folder => (
                                <div key={folder.id} className="rmt-row" aria-current={folderSel === folder.id}>
                                    {folder.depth > 0 && <span className="rmt-branches" style={{ width: folder.depth * 10 }} />}
                                    <button type="button" className="rmt-choice" aria-pressed={folderSel === folder.id} onClick={() => { setFolderSel(folder.id); setTab('hosts'); }}>
                                        <span className="rmt-dot" style={{ background: folder.color }} />
                                        <span className="rmt-truncate" title={folder.name}>{folder.name}</span>
                                        <b>{sideCount(folder.id)}</b>
                                    </button>
                                    <button type="button" className="rmt-icon" aria-label={`Edit ${folder.name}`} onClick={e => { e.stopPropagation(); setModal({ kind: 'folder', folder }); }}>✎</button>
                                    <button type="button" className="rmt-icon" aria-label={`Delete ${folder.name}`} onClick={e => {
                                        e.stopPropagation();
                                        setModal({ kind: 'delete', label: `folder “${folder.name}” (its hosts and sub-folders move up one level)`, run: async () => {
                                            await api(base, `folders/${folder.id}`, 'DELETE'); if (folderSel === folder.id) setFolderSel(null); await loadCore();
                                        } });
                                    }}>✕</button>
                                </div>
                            ))}
                            <div className="rmt-row" aria-current={folderSel === '__none'}>
                                <button type="button" className="rmt-choice" aria-pressed={folderSel === '__none'} onClick={() => { setFolderSel('__none'); setTab('hosts'); }}>Unfiled <b>{hosts.filter(h => !h.folderId).length}</b></button>
                            </div>
                        </div>
                    </div>
                    <div className="rmt-files">
                        <button type="button" className="app-secondary-button" disabled={busy === 'x:hosts/export/ssh-config'} onClick={() => void exportFile('hosts/export/ssh-config', 'sidecar-ssh-config.txt')}>Export ~/.ssh/config</button>
                        <button type="button" className="app-secondary-button" onClick={() => void exportFile('hosts/export/json', 'sidecar-remote-hosts.json')}>Export JSON</button>
                        <button type="button" className="app-secondary-button" onClick={() => importRef.current?.click()}>Import JSON</button>
                        <input ref={importRef} type="file" accept="application/json,.json" hidden onChange={e => { importFile(e.target.files?.[0]); e.target.value = ''; }} />
                    </div>
                </aside>

                <section className="rmt-main" aria-label="Remote content">
                    <div className="rmt-tabs" role="tablist">
                        {([['hosts', 'Hosts'], ['terminal', sessions.length > 0 ? `Terminal (${sessions.length})` : 'Terminal'], ['snippets', 'Snippets'], ['credentials', 'Credentials Vault'], ['audit', 'Audit Log']] as const).map(([id, label]) => (
                            <button key={id} type="button" role="tab" className="rmt-tab" aria-selected={tab === id} onClick={() => setTab(id)}>{label}</button>
                        ))}
                    </div>

                    {loading ? <div className="app-panel" style={panelPad}>Loading…</div> : null}

                    {!loading && tab === 'hosts' ? (
                        <>
                            <div className="rmt-bar">
                                <input className="app-input rmt-grow" type="search" placeholder="Search hosts, tags, notes…" aria-label="Search hosts" value={search} onChange={e => setSearch(e.target.value)} />
                                <select className="app-input" aria-label="Environment" value={env} onChange={e => setEnv(e.target.value)}>
                                    <option value="all">All environments</option>
                                    {ENVIRONMENTS.map(x => <option key={x} value={x}>{x[0]!.toUpperCase() + x.slice(1)}</option>)}
                                </select>
                                <select className="app-input" aria-label="Tag" value={tag} onChange={e => setTag(e.target.value)}>
                                    <option value="all">All tags</option>
                                    {allTags.map(x => <option key={x} value={x}>#{x}</option>)}
                                </select>
                                <button type="button" className="app-secondary-button" disabled={busy === 'probe-all' || visible.length === 0} onClick={() => void probeVisible()}>{busy === 'probe-all' ? 'Probing…' : `Probe Visible (${visible.length})`}</button>
                                <button type="button" className="app-primary-button" onClick={() => setModal({ kind: 'host', host: null, initial: emptyDraft(folderSel && folderSel !== '__none' ? folderSel : '') })}>+ Add Host</button>
                            </div>
                            {visible.length === 0 ? (
                                <div className="app-panel rmt-empty">
                                    <p style={{ margin: 0 }}>{hosts.length === 0 ? 'No hosts yet.' : 'No hosts match these filters.'}</p>
                                    {hosts.length === 0 ? <p className="rmt-muted" style={{ margin: '6px 0 0' }}>Add your first host or use Quick Connect.</p> : null}
                                </div>
                            ) : (
                                <div className="rmt-cards">
                                    {visible.map(host => (
                                        <HostCard key={host.id} host={host} folder={host.folderId ? folderById.get(host.folderId) ?? null : null}
                                            contactName={contactName(host.contactId)} ticketLabel={ticketLabel(host.ticketId)} busy={busy === `c:${host.id}` || busy === `p:${host.id}`}
                                            onConnect={() => (host.protocol === 'ssh' ? openTerminal(host) : void connect(host))}
                                            onOsLaunch={() => void connect(host)}
                                            onCopy={() => copyCli(host)}
                                            onProbe={() => void probe(host)} onPin={() => void togglePin(host)}
                                            onEdit={() => setModal({ kind: 'host', host, initial: draftFromHost(host) })} onDelete={() => deleteHost(host)}
                                            onDownloadVnc={() => void exportFile(`hosts/${host.id}/download/vnc`, 'host.vnc')} />
                                    ))}
                                </div>
                            )}
                        </>
                    ) : null}

                    {tab === 'terminal' ? (
                        <TerminalWorkspace sessions={sessions} activeKey={activeKey} hosts={hosts} snippets={snippets}
                            onSelect={setActiveKey} onClose={closeSession}
                            onReconnect={(s, creds) => { setActiveKey(s.key); void s.connect(creds); }}
                            onNewSession={() => setTab('hosts')} onQuick={() => setModal({ kind: 'quick' })}
                            onOpenHost={openTerminal} onOsLaunch={host => void connect(host)} onCopyCli={copyCli} />
                    ) : null}

                    {!loading && tab === 'snippets' ? (
                        <SnippetsTab snippets={snippets} category={snippetCategory} search={snippetSearch} onCategory={setSnippetCategory} onSearch={setSnippetSearch}
                            onNew={() => setModal({ kind: 'snippet', snippet: null })} onEdit={snippet => setModal({ kind: 'snippet', snippet })}
                            onDelete={snippet => setModal({ kind: 'delete', label: `snippet “${snippet.name}”`, run: async () => { await api(base, `snippets/${snippet.id}`, 'DELETE'); setSnippets(c => c.filter(s => s.id !== snippet.id)); } })}
                            onCopied={ok => say(ok ? 'info' : 'error', ok ? 'Copied command.' : 'Copy failed.')} />
                    ) : null}

                    {!loading && tab === 'credentials' ? (
                        <>
                            <div className="rmt-bar">
                                <div className="rmt-grow rmt-muted" style={{ fontSize: 13 }}>Reusable logins for your hosts. Secret values are write-only — they are stored server-side and never sent back to the browser.</div>
                                <button type="button" className="app-primary-button" onClick={() => setModal({ kind: 'credential', credential: null })}>+ Add Credential</button>
                            </div>
                            {credentials.length === 0 ? <div className="app-panel rmt-empty">No credentials yet. Add a login to reuse it across hosts.</div> : (
                                <div className="app-panel" style={{ padding: 0 }}>
                                    <table className="rmt-table">
                                        <thead><tr><th>Name</th><th>Username</th><th>Type</th><th>Secret</th><th>Hosts</th><th /></tr></thead>
                                        <tbody>
                                            {credentials.map(c => (
                                                <tr key={c.id}>
                                                    <td data-label="Name" style={{ fontWeight: 600 }}>{c.name}</td><td data-label="Username" className="rmt-mono">{c.username || '—'}</td>
                                                    <td data-label="Type">{c.authType === 'key' ? `Key${c.keyType ? ` (${c.keyType})` : ''}` : 'Password'}</td>
                                                    <td data-label="Secret"><span className="rmt-badge rmt-tone" style={tone(c.hasSecret ? '#22c55e' : '#94a3b8')}>{c.hasSecret ? 'Secret stored' : 'No secret'}</span></td>
                                                    <td data-label="Hosts">{c.hostCount}</td>
                                                    <td className="rmt-tools" style={{ textAlign: 'right' }}>
                                                        <button type="button" className="app-secondary-button" style={{ padding: '3px 10px', fontSize: 12 }} onClick={() => setModal({ kind: 'credential', credential: c })}>Edit</button>{' '}
                                                        <button type="button" className="app-secondary-button rmt-danger"
                                                            onClick={() => setModal({ kind: 'delete', label: `credential “${c.name}” and its stored secret`, run: async () => { await api(base, `credentials/${c.id}`, 'DELETE'); await loadCore(); } })}>Delete</button>
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                        </>
                    ) : null}

                    {!loading && tab === 'audit' ? (
                        <>
                            <div className="rmt-bar">
                                <div className="rmt-grow rmt-muted" style={{ fontSize: 13 }}>Launches, downloads, probes and deletions (latest 300).</div>
                                <button type="button" className="app-secondary-button" onClick={() => void loadAudit()}>Refresh</button>
                                <button type="button" className="app-primary-button" onClick={() => void exportFile('audit/export', 'remote-audit-log.csv')}>Export CSV</button>
                            </div>
                            <div className="app-panel" style={{ padding: 0 }}>
                                {audit.length === 0 ? <p className="rmt-empty">No activity yet. Probe or connect to a host to record an event.</p> : (
                                    <table className="rmt-table">
                                        <thead><tr><th>Time</th><th>Actor</th><th>Host</th><th>Protocol</th><th>Action</th><th>Outcome</th><th>Detail</th></tr></thead>
                                        <tbody>
                                            {audit.map(a => (
                                                <tr key={a.id}>
                                                    <td data-label="Time"><time dateTime={a.createdAt} title={a.createdAt}>{new Date(a.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' })}</time></td>
                                                    <td data-label="Actor">{a.actorName || a.actorId}</td>
                                                    <td data-label="Host">{a.hostName || '—'}</td>
                                                    <td data-label="Protocol">{a.protocol.toUpperCase() || '—'}</td>
                                                    <td data-label="Action">{a.action}</td>
                                                    <td data-label="Outcome"><span className="rmt-badge rmt-tone" style={tone(a.outcome === 'ok' ? '#22c55e' : '#ef4444')}>{a.outcome}</span></td>
                                                    <td data-label="Detail" className="rmt-muted">{a.detail || '—'}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                )}
                            </div>
                        </>
                    ) : null}
                </section>
            </div>

            {modal?.kind === 'host' ? <HostModal base={base} host={modal.host} initial={modal.initial} folders={folders} credentials={credentials} onClose={() => setModal(null)} onSave={draft => saveHost(modal.host, draft)} /> : null}
            {modal?.kind === 'folder' ? (
                <FolderModal folders={folders} folder={modal.folder} onClose={() => setModal(null)} onSave={async value => {
                    if (modal.folder) await api(base, `folders/${modal.folder.id}`, 'PUT', value); else await api(base, 'folders', 'POST', value);
                    await loadCore(); setModal(null);
                }} />
            ) : null}
            {modal?.kind === 'quick' ? (
                <QuickConnectModal onClose={() => setModal(null)}
                    onConnect={q => { setModal(null); if (q.protocol === 'rdp') { say('info', 'Save RDP targets to the inventory to download a .rdp file.'); return; } if (q.protocol === 'https') window.open(uriFor(q), '_blank', 'noopener,noreferrer'); else window.location.href = uriFor(q); }}
                    onSave={async (q, connectAfter) => {
                        const saved = (await api<{ host: Host }>(base, 'hosts', 'POST', quickBody(q))).host;
                        setHosts(c => [saved, ...c]); setModal(null);
                        if (connectAfter) { if (saved.protocol === 'ssh') openTerminal(saved); else await connect(saved); } else say('info', `Saved ${saved.name}.`);
                    }} />
            ) : null}
            {modal?.kind === 'credential' ? (
                <CredentialModal credential={modal.credential} onClose={() => setModal(null)} onSave={async value => {
                    const body: Record<string, unknown> = { name: value.name, username: value.username, authType: value.authType, keyType: value.keyType, notes: value.notes };
                    if (value.secret) body.secret = value.secret;
                    if (modal.credential) { if (value.clearSecret && !value.secret) body.clearSecret = true; await api(base, `credentials/${modal.credential.id}`, 'PUT', body); }
                    else await api(base, 'credentials', 'POST', body);
                    await loadCore(); setModal(null);
                }} />
            ) : null}
            {modal?.kind === 'snippet' ? (
                <SnippetModal snippet={modal.snippet} onClose={() => setModal(null)} onSave={async value => {
                    if (modal.snippet) await api(base, `snippets/${modal.snippet.id}`, 'PUT', value); else await api(base, 'snippets', 'POST', value);
                    const fresh = await api<{ snippets: Snippet[] }>(base, 'snippets'); setSnippets(fresh.snippets); setModal(null);
                }} />
            ) : null}
            {modal?.kind === 'delete' ? (
                <Modal title="Confirm delete" onClose={() => setModal(null)} width={420}>
                    <p style={{ margin: 0 }}>Delete {modal.label}? This cannot be undone.</p>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                        <button type="button" className="app-secondary-button" data-cancel onClick={() => setModal(null)}>Cancel</button>
                        <button type="button" className="app-primary-button" style={{ background: '#dc2626' }} onClick={() => { const job = modal.run; setModal(null); void run('delete', job); }}>Delete</button>
                    </div>
                </Modal>
            ) : null}
        </div>
    );
}

/* -------------------------------------------------------------------------- */
/* Snippets tab                                                               */
/* -------------------------------------------------------------------------- */

function SnippetCard({ snippet, onEdit, onDelete, onCopied }: { snippet: Snippet; onEdit: () => void; onDelete: () => void; onCopied: (ok: boolean) => void }) {
    const [values, setValues] = useState<Record<string, string>>({});
    const preview = substitute(snippet.command, values);
    const [copied, setCopied] = useState<string | null>(null);
    useEffect(() => {
        if (copied === null) return;
        const timer = setTimeout(() => setCopied(null), 1800);
        return () => clearTimeout(timer);
    }, [copied]);
    const copy = async () => {
        const ok = await copyText(preview);
        setCopied(ok ? preview : null);
        onCopied(ok);
    };
    return (
        <article className="rmt-card">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <strong style={{ flex: 1, overflowWrap: 'anywhere' }}>{snippet.name}</strong>
                <span className="rmt-badge rmt-tone" style={tone('#06b6d4')}>{snippet.category}</span>
            </div>
            {snippet.description ? <div className="rmt-muted" style={{ fontSize: 12 }}>{snippet.description}</div> : null}
            {snippet.variables.length > 0 ? (
                <div className="rmt-vars rmt-mono">
                    {snippet.variables.map(name => (
                        <Field key={name} label={`{{${name}}}`}><input spellCheck={false} className="app-input rmt-mono" value={values[name] ?? ''} placeholder={name} aria-label={`Variable ${name}`} onChange={e => setValues(c => ({ ...c, [name]: e.target.value }))} /></Field>
                    ))}
                </div>
            ) : null}
            <div className="rmt-command">
                <div className="rmt-h rmt-mono">&gt;_ Command preview</div>
                <pre className="rmt-pre rmt-mono" aria-label="Command preview">{preview}</pre>
            </div>
            <div className="rmt-actions">
                <button type="button" className="app-primary-button" aria-live="polite" onClick={() => void copy()}>{copied === preview ? '✓ Copied' : 'Copy command'}</button>
                <button type="button" className="app-secondary-button" onClick={onEdit}>Edit</button>
                <button type="button" className="app-secondary-button rmt-danger" onClick={onDelete}>Delete</button>
                <span className="rmt-muted" style={{ fontSize: 11, alignSelf: 'center' }}>{snippet.protocols.map(p => p.toUpperCase()).join(' · ')}</span>
            </div>
        </article>
    );
}

function SnippetsTab({ snippets, category, search, onCategory, onSearch, onNew, onEdit, onDelete, onCopied }: {
    snippets: Snippet[]; category: string; search: string; onCategory: (v: string) => void; onSearch: (v: string) => void;
    onNew: () => void; onEdit: (s: Snippet) => void; onDelete: (s: Snippet) => void; onCopied: (ok: boolean) => void;
}) {
    const categories = useMemo(() => [...new Set(snippets.map(s => s.category))].sort(), [snippets]);
    const shown = snippets.filter(s => (category === 'all' || s.category === category)
        && (!search.trim() || [s.name, s.command, s.description].some(v => v.toLowerCase().includes(search.trim().toLowerCase()))));
    return (
        <>
            <div className="rmt-bar">
                <input className="app-input rmt-grow" type="search" placeholder="Search snippets…" aria-label="Search snippets" value={search} onChange={e => onSearch(e.target.value)} />
                <select className="app-input" aria-label="Category" value={category} onChange={e => onCategory(e.target.value)}>
                    <option value="all">All categories</option>
                    {categories.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
                <button type="button" className="app-primary-button" onClick={onNew}>+ New Snippet</button>
            </div>
            {shown.length === 0 ? <div className="app-panel rmt-empty">{snippets.length === 0 ? 'No snippets yet. Save your common commands with {{variables}}.' : 'No snippets match.'}</div> : (
                <div className="rmt-cards">{shown.map(s => <SnippetCard key={s.id} snippet={s} onEdit={() => onEdit(s)} onDelete={() => onDelete(s)} onCopied={onCopied} />)}</div>
            )}
        </>
    );
}

/* -------------------------------------------------------------------------- */
/* Dashboard widget                                                           */
/* -------------------------------------------------------------------------- */

function RemoteSummaryWidget({ apiBase }: WidgetProps) {
    const base = apiBase || DEFAULT_API_BASE;
    const [hosts, setHosts] = useState<Host[] | null>(null);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState<string | null>(null);

    useEffect(() => {
        let alive = true;
        api<{ hosts: Host[] }>(base, 'hosts').then(v => { if (alive) setHosts(v.hosts); }).catch(e => { if (alive) setError(describeError(e)); });
        return () => { alive = false; };
    }, [base]);

    const top = useMemo(() => {
        const list = [...(hosts ?? [])];
        list.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (Date.parse(b.lastConnectedAt ?? '') || 0) - (Date.parse(a.lastConnectedAt ?? '') || 0));
        return list.slice(0, 5);
    }, [hosts]);

    const probe = async (host: Host) => {
        setError(''); setBusy(host.id);
        try {
            const updated = (await api<{ host: Host }>(base, `hosts/${host.id}/probe`, 'POST')).host;
            setHosts(c => (c ?? []).map(h => (h.id === updated.id ? updated : h)));
        } catch (e) { setError(describeError(e)); } finally { setBusy(null); }
    };
    const connect = async (host: Host) => {
        setError(''); setBusy(host.id);
        try {
            const launch = await api<Launch>(base, `hosts/${host.id}/launch`, 'POST');
            setHosts(c => (c ?? []).map(h => (h.id === launch.host.id ? launch.host : h)));
            await openLaunch(base, launch);
        } catch (e) { setError(describeError(e)); } finally { setBusy(null); }
    };

    const stats = [
        ['Total', hosts?.length ?? 0, undefined], ['Online', hosts?.filter(h => h.lastStatus === 'online').length ?? 0, '#22c55e'],
        ['Offline', hosts?.filter(h => h.lastStatus === 'offline').length ?? 0, '#ef4444'], ['Pinned', hosts?.filter(h => h.pinned).length ?? 0, '#f59e0b'],
    ] as const;

    return (
        <section className="app-panel rmt" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }} aria-label="Remote hosts" data-plugin-extension="remote-summary">
            <style>{CSS}</style>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <h2 style={{ margin: 0, fontSize: 16 }}>Remote Hosts</h2>
                <a href={PAGE_HREF} className="rmt-muted" style={{ fontSize: 12 }}>Open Remote →</a>
            </div>
            {error ? <Note kind="error">{error}</Note> : null}
            <div className="rmt-stats">
                {stats.map(([label, value, color]) => (
                    <div key={label}>
                        <div className={color ? 'rmt-tone' : undefined} style={{ fontSize: 21, fontWeight: 700, ...tone(color ?? 'inherit') }}>{hosts ? value : '–'}</div>
                        <div className="rmt-muted" style={{ fontSize: 11 }}>{label}</div>
                    </div>
                ))}
            </div>
            {hosts && top.length === 0 ? <p className="rmt-muted" style={{ margin: 0, fontSize: 13 }}>No hosts yet — <a href={PAGE_HREF}>add one</a>.</p> : null}
            {top.length > 0 && <p className="rmt-h">{top.every(h => h.pinned) ? 'Pinned hosts' : top[0]?.pinned ? 'Pinned & recent' : 'Recent hosts'}</p>}
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {top.map(host => (
                    <li key={host.id} className="rmt-mini">
                        <StatusDot host={host} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                            <div title={host.name} style={{ fontWeight: 600, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{host.pinned ? '★ ' : ''}{host.name}</div>
                            <div className="rmt-muted rmt-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{host.protocol.toUpperCase()} · {statusOf(host).label}</div>
                        </div>
                        <button type="button" className="app-secondary-button" style={{ padding: '3px 8px', fontSize: 12 }} disabled={busy !== null} onClick={() => void probe(host)}>Probe</button>
                        {host.protocol === 'rdp'
                            ? <a className="app-primary-button" style={{ padding: '3px 8px', fontSize: 12 }} href={PAGE_HREF}>Open</a>
                            : <button type="button" className="app-primary-button" style={{ padding: '3px 8px', fontSize: 12 }} disabled={busy !== null} onClick={() => void connect(host)}>Connect</button>}
                    </li>
                ))}
            </ul>
        </section>
    );
}

/* -------------------------------------------------------------------------- */
/* Bundle shape                                                               */
/* -------------------------------------------------------------------------- */

/** `export default { extensions: { <kind>: [{ id, component }] } }` — ids match `sidecar.plugin.json`. */
export const extensions = {
    pages: [{ id: 'remote-home', component: RemotePage }],
    dashboardWidgets: [{ id: 'remote-summary', component: RemoteSummaryWidget }],
};

export default { extensions };
