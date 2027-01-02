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
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { ClipboardEvent as ReactClipboardEvent, CSSProperties, DragEvent, FormEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';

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
    id: string; name: string; hostname: string; port: number; protocol: Protocol; username: string; icon?: string;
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
    environment: Environment; tags: string; icon: string; webUrl: string; contactId: string; ticketId: string; notes: string; pinned: boolean;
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

/** Set around an OS protocol hand-off, which can fire `beforeunload` without leaving the page. */
let leaveBypassUntil = 0;

/** Opens a launch result: RDP downloads its .rdp, web consoles open a tab, everything else hands the URI to the OS. */
const openLaunch = async (base: string, launch: Launch) => {
    const { host } = launch;
    if (host.protocol === 'rdp') return download(base, `hosts/${host.id}/download/rdp`, 'host.rdp');
    if (host.protocol === 'https') { window.open(launch.uri, '_blank', 'noopener,noreferrer'); return; }
    leaveBypassUntil = Date.now() + 1500;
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
.app-page[data-plugin-page-host="plugin.remote"]{max-width:none}
.rmt{--rmt-line:#94a3b838;--rmt-soft:#94a3b815;--rmt-muted:#526277;--rmt-accent:#1d4ed8;--rmt-danger:#b91c1c;--rmt-surface:#fff;min-width:0;max-width:100%;font-size:14px;line-height:1.5;overflow-wrap:anywhere;container:remote / inline-size}
.dark .rmt{--rmt-muted:#a2b1c7;--rmt-accent:#93c5fd;--rmt-danger:#fda4af;--rmt-surface:#131820}
.rmt *{box-sizing:border-box;min-width:0}
.rmt :is(button,a,input,select,textarea){max-width:100%}
.rmt :is(button,a){cursor:pointer;white-space:normal}
.rmt button:disabled{cursor:not-allowed;opacity:.55}
.rmt :focus-visible{outline:2px solid #60a5fa;outline-offset:2px}
.rmt-shell{display:grid;grid-template-columns:var(--rmt-side-w,260px) minmax(0,1fr);gap:12px;align-items:start}
.rmt-shell[data-side=closed]{grid-template-columns:0 minmax(0,1fr);column-gap:0}
.rmt-shell[data-side=closed]>.rmt-sidewrap{visibility:hidden;opacity:0;pointer-events:none}
@media(prefers-reduced-motion:no-preference){
 .rmt-shell{transition:grid-template-columns .18s ease,column-gap .18s ease}
 .rmt-sidewrap{transition:opacity .14s,visibility .14s}
}
.rmt-side,.rmt-main,.rmt-card,.rmt-body,.rmt-field{display:flex;flex-direction:column;gap:14px}
.rmt-shell[data-resizing=true]{transition:none;user-select:none;cursor:col-resize}
.rmt-sidewrap{position:sticky;top:8px;height:var(--rmt-side-h,max(350px,calc(100dvh - 100px)))}
.rmt-side{padding:10px;gap:8px;height:100%;overflow:auto;scrollbar-width:thin}
.rmt-resize{position:absolute;top:10px;bottom:10px;right:-10px;width:8px;cursor:col-resize;touch-action:none;z-index:2}
.rmt-resize::after{content:"";position:absolute;left:3px;top:0;bottom:0;width:2px;border-radius:2px;background:transparent;transition:background .12s}
.rmt-resize:hover::after,.rmt-resize:focus-visible::after,.rmt-shell[data-resizing=true] .rmt-resize::after{background:#3b82f6}
.rmt[data-view=workspace] .rmt-main{gap:8px}
.rmt[data-fit=true]{display:flex;flex-direction:column;height:var(--rmt-h);min-height:0;overflow:hidden}
.rmt[data-fit=true]>*{flex:none}
.rmt[data-fit=true]>.rmt-shell{flex:1 1 0;min-height:0;grid-template-rows:minmax(0,1fr);align-items:stretch}
.rmt[data-fit=true] .rmt-sidewrap{position:relative;top:0;height:auto;min-height:0}
.rmt[data-fit=true] .rmt-main{min-height:0;overflow:hidden}
.rmt[data-fit=true] .rmt-main>*{flex:none}
.rmt[data-fit=true] .rmt-main>.rmt-welcome,.rmt[data-fit=true] .rmt-pane>.rmt-fm{flex:1 1 0;min-height:0;overflow:auto}
.rmt[data-fit=true] .rmt-main>.rmt-panes{flex:1 1 0;min-height:0;grid-template-rows:minmax(0,1fr)}
.rmt[data-fit=true] .rmt-welcome{justify-content:safe center}
.rmt[data-fit=true] .rmt-fm>*{flex:none}
.rmt[data-fit=true] .rmt-fm>.rmt-fm-list{flex:1 1 0;min-height:160px;display:flex;flex-direction:column}
.rmt[data-fit=true] .rmt-fm-list>.rmt-fm-scroll{flex:1 1 0;min-height:0;max-height:none}
.rmt-sbar{display:flex;align-items:center;gap:6px;flex:none}
.rmt-sbar .app-input{flex:1 1 0;min-width:0;min-height:32px;padding:4px 8px;font-size:13px}
.rmt-sbar button{flex:none;min-height:32px;padding:4px 9px;font-size:12px;border-radius:8px;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;gap:4px}
.rmt .rmt-sbar .rmt-filter{position:relative;min-width:32px}
.rmt-filter[data-on=true]{color:var(--rmt-accent);border-color:#3b82f677}
.rmt-filter[data-on=true]::after{content:"";position:absolute;top:-3px;right:-3px;width:8px;height:8px;border-radius:50%;background:#3b82f6}
.rmt-tree{flex:1 1 auto;min-height:84px;scrollbar-gutter:stable;overflow-y:auto;overscroll-behavior:contain;display:flex;flex-direction:column;gap:1px;scrollbar-width:thin;margin:0 -4px;padding:0 4px}
.rmt-frow,.rmt-hrow{display:flex;align-items:center;gap:2px;border-radius:7px;position:relative}
.rmt-frow:hover,.rmt-hrow:hover,.rmt-hrow[aria-current=true]{background:var(--rmt-soft)}
.rmt-hrow[aria-current=true]{background:#3b82f61c}
.rmt-count{flex:none;min-width:18px;padding:0 5px;border-radius:9px;background:#3b82f626;color:var(--rmt-accent);font-size:10px;font-weight:700;line-height:16px;text-align:center;font-variant-numeric:tabular-nums}
.rmt-fmain,.rmt-hmain{flex:1;display:flex;align-items:center;gap:6px;background:transparent;border:0;color:inherit;text-align:left;padding:5px 4px;border-radius:7px;font-size:13px;white-space:nowrap;overflow:hidden}
.rmt-tree>div{flex:none}
.rmt-fmain{font-weight:650;font-size:12px;min-height:32px}
.rmt-hmain{gap:9px;padding-block:6px}
.rmt-hname>span:first-child{font-weight:550}
.rmt-hline{display:flex;align-items:center;gap:6px}
.rmt-hicon{display:inline-flex;flex:none;vertical-align:-2px}
.rmt-hicon[data-default=true]{opacity:.5}
.rmt-icopick{display:flex;flex-wrap:wrap;gap:5px}
.rmt .rmt-icopick button{display:inline-flex;align-items:center;justify-content:center;min-width:32px;height:32px;padding:0 7px;font-size:12px;background:transparent;color:inherit;border:1px solid var(--rmt-line);border-radius:8px}
.rmt .rmt-icopick button[aria-pressed=true]{color:var(--rmt-accent);border-color:#3b82f6;background:#3b82f61c}
.rmt-hsub{display:flex;white-space:nowrap}
.rmt-hsub>:first-child{flex:0 1 auto}
.rmt-hsub>.rmt-haddr{flex:0 0 auto;max-width:100%}
.rmt-hrow:focus-within,.rmt-frow:focus-within,.rmt-hrow[data-menu=true]{background:var(--rmt-soft)}
.rmt-tree button:focus-visible,.rmt-sess button:focus-visible,.rmt-ftable button:focus-visible{outline-offset:-2px}
.rmt-fmain b{margin-left:auto;font-size:11px;font-weight:600;color:var(--rmt-muted);font-variant-numeric:tabular-nums;padding-right:4px}
.rmt-caret{width:10px;flex:none;color:var(--rmt-muted);font-size:10px}
.rmt-hname{display:flex;flex-direction:column;min-width:0;flex:1;line-height:1.25}
.rmt-hname>span:first-child{font-size:13px}
.rmt-hsub{color:var(--rmt-muted);font-size:11px}
.rmt-ptag{font-size:9px;font-weight:700;padding:1px 5px;border-radius:5px;flex:none;border:1px solid color-mix(in srgb,currentColor 35%,transparent)}
.rmt-hact{display:flex;align-items:center;flex:none;gap:1px;padding-right:2px}
@media(hover:hover) and (pointer:fine){
 .rmt-hact{position:absolute;right:2px;top:50%;transform:translateY(-50%);padding:1px 2px;border-radius:7px;background:var(--rmt-surface);box-shadow:-8px 0 10px var(--rmt-surface);opacity:0;pointer-events:none;transition:opacity .12s}
 :is(.rmt-frow,.rmt-hrow):is(:hover,:focus-within,[data-menu=true]) .rmt-hact{opacity:1;pointer-events:auto}
}
.rmt-hact .rmt-icon{width:27px;height:28px;font-size:13px;padding:0;line-height:1}
.rmt-hact .rmt-icon:hover{color:var(--rmt-accent);background:var(--rmt-line)}
.rmt-hmenu{position:fixed;inset:auto;margin:0;width:min(200px,100vw - 16px);max-height:calc(100dvh - 16px);overflow:auto;padding:5px;background:var(--rmt-surface);color:inherit;border:1px solid var(--rmt-line);border-radius:11px;box-shadow:0 10px 32px #02061738}
.rmt-hmenu:popover-open{display:grid;gap:2px}
.rmt-hmenu button{justify-content:flex-start;min-height:32px;font-size:12px;padding:5px 10px;border-radius:6px;border:0;text-align:left;background:transparent}
.rmt-hmenu button:hover{background:var(--rmt-soft)}
.rmt-hmenu button.rmt-danger{border-top:1px solid var(--rmt-line);color:var(--rmt-danger)}
.rmt-hmenu button{display:flex;align-items:center;gap:8px}
.rmt-hmenu button[aria-pressed=true],.rmt-hmenu button[aria-current=true]{color:var(--rmt-accent);background:#3b82f61c;font-weight:650}
.rmt-hmenu .app-input{width:100%;min-height:32px;padding:4px 8px;font-size:12px;margin-top:4px}
.rmt-hmenu.rmt-tabmenu{width:min(300px,100vw - 16px)}
.rmt-sfoot{display:flex;gap:6px;flex:none;padding-top:8px;border-top:1px solid var(--rmt-line)}
.rmt-sfoot button{min-height:30px;font-size:12px;padding:4px 8px;border-radius:8px}
.rmt-sfoot button:first-child{flex:1}
.rmt-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.rmt-wsbar{display:flex;flex-direction:column;gap:6px;border-bottom:1px solid var(--rmt-line);padding-bottom:6px;flex:none}
.rmt-navrow,.rmt-tabrow{display:flex;align-items:center;gap:6px;min-width:0}
.rmt .rmt-navrow>.rmt-pill,.rmt .rmt-tabrow>.rmt-pill{flex:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;min-height:30px;white-space:nowrap}
.rmt-views{display:flex;gap:3px;overflow-x:auto;scrollbar-width:none;padding:2px;border:1px solid var(--rmt-line);background:var(--rmt-soft);border-radius:10px}
.rmt-views::-webkit-scrollbar{display:none}
.rmt .rmt-views .rmt-pill{flex:none;padding:3px 9px;border-color:transparent;font-weight:550;white-space:nowrap}
.rmt .rmt-views .rmt-pill[aria-pressed=true]{border-color:#3b82f677}
.rmt-hostcount{margin-left:auto;flex:none;font-size:12px;white-space:nowrap}
@container remote (max-width:510px){
 .rmt .rmt-views .rmt-pill{padding:3px 6px;font-size:11px}
 .rmt-hostcount{display:none}
 .rmt-hact .rmt-icon{width:26px;height:32px}
}
.rmt-selected{border-color:#3b82f6;box-shadow:0 0 0 2px #3b82f633}
.rmt-fm{container:files / inline-size;display:flex;flex-direction:column;gap:10px}
.rmt-fm-path{display:grid;grid-template-columns:auto minmax(0,1fr) auto minmax(140px,22%);align-items:center;gap:7px}
.rmt-fm-path .app-input{height:36px;padding:5px 10px;font-size:12px;width:100%}
.rmt .rmt-fm-path>.rmt-up{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;min-height:36px;padding:0;border-radius:8px}
.rmt-path-edit{display:flex;align-items:center;gap:5px}
.rmt-path-edit button{flex:none;font-size:12px;min-height:34px;padding:4px 10px}
@container files (max-width:560px){
 .rmt-fm-path{grid-template-columns:auto minmax(0,1fr) auto}
 .rmt-fm-path>input{grid-column:1/-1}
}
.rmt-path-actions{display:flex;align-items:center;gap:5px;min-width:0}
.rmt-path-actions>.app-secondary-button{min-height:33px;font-size:12px;padding:5px 10px;border-radius:8px;display:inline-flex;align-items:center;gap:5px}
.rmt-path-actions>.app-secondary-button[aria-pressed=true]{color:var(--rmt-accent);border-color:color-mix(in srgb,var(--rmt-accent) 45%,transparent)}
.rmt-fm-bulk{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:7px 10px;border:1px solid var(--rmt-line);border-radius:9px;background:var(--rmt-soft);font-size:12px}
.rmt-fm-bulk>span{margin-right:auto;font-weight:650}
.rmt-fm-bulk button{min-height:30px;font-size:12px;padding:4px 9px;border-radius:8px}
.rmt-fm-footer{height:44px;flex:0 0 44px;display:flex;align-items:center;min-width:0}
.rmt-fm-footer .rmt-fm-bulk{width:100%;box-sizing:border-box;flex-wrap:nowrap;min-width:0;overflow-x:auto;scrollbar-width:thin}
.rmt-crumbs{display:flex;align-items:center;overflow-x:auto;scrollbar-width:thin;gap:1px;height:36px;border:1px solid var(--rmt-line);border-radius:8px;padding:2px 6px;min-height:33px}
.rmt-crumbs>span{flex:none;max-width:100%}
.rmt .rmt-crumbs button{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;background:transparent;border:0;color:inherit;padding:2px 5px;border-radius:5px;font-size:12px}
.rmt-crumbs button:hover{background:var(--rmt-soft);color:var(--rmt-accent)}
.rmt-crumbs button[aria-current=page]{color:var(--rmt-accent);background:#3b82f613;font-weight:700}
.rmt-fm-list{position:relative;padding:0;overflow:hidden;min-height:220px}
.rmt-marquee{position:absolute;pointer-events:none;z-index:1;box-sizing:border-box;border:1px solid var(--rmt-accent);background:#3b82f624;border-radius:2px}
.rmt-fm-scroll{min-height:220px;overflow:auto;max-height:max(220px,calc(100dvh - 330px));scrollbar-width:thin}
.rmt-fm-scroll[data-marquee=true]{user-select:none}
.rmt-fm-scroll[data-view=list]{padding-inline:10px}
.rmt-fm-list.rmt-drop-active{border-color:#3b82f6;background:#3b82f60f}
.rmt-fm-drop{position:absolute;inset:4px;z-index:2;display:flex;align-items:center;justify-content:center;text-align:center;padding:16px;background:color-mix(in srgb,var(--rmt-surface) 90%,transparent);backdrop-filter:blur(3px);color:var(--rmt-accent);font-weight:650;pointer-events:none;border:2px dashed #3b82f6;border-radius:9px}
.rmt-ftable{width:100%;border-collapse:collapse;font-size:13px;table-layout:fixed;text-align:left}
.rmt-ftable th,.rmt-ftable td{padding:6px 9px;border-bottom:1px solid var(--rmt-line);vertical-align:middle;overflow:hidden}
.rmt-ftable th{position:sticky;top:0;z-index:1;background:var(--rmt-surface);font-size:11px;font-weight:650;letter-spacing:.08em;text-transform:uppercase;color:var(--rmt-muted)}
.rmt-ftable tbody tr:hover{background:var(--rmt-soft)}
.rmt-ftable .rmt-fc-size{width:92px;text-align:right}
.rmt-ftable .rmt-fc-perm{width:110px;text-align:center}
.rmt-ftable .rmt-fc-time{width:200px}
.rmt-ftable .rmt-fc-check{width:38px;text-align:center}
.rmt-ftable .rmt-fc-act{width:86px;text-align:right;white-space:nowrap}
.rmt-ftable.rmt-docker-table{min-width:760px}
.rmt-docker-table .rmt-dc-name{width:20%}
.rmt-docker-table .rmt-dc-image{width:18%}
.rmt-docker-table .rmt-dc-state{width:96px}
.rmt-docker-table .rmt-dc-status{width:140px}
.rmt-docker-table .rmt-dc-ports{width:140px}
.rmt-docker-table .rmt-dc-act{width:90px;text-align:right;white-space:nowrap;padding-left:4px;padding-right:6px}
.rmt-docker-table td.rmt-dc-act{white-space:normal}
.rmt-ftable.rmt-docker-table tbody tr{cursor:default;user-select:text}
.rmt-docker-table .rmt-dc-act button{min-height:24px;font-size:11px;padding:2px 5px;border-radius:6px;display:inline-flex;align-items:center;gap:3px;margin:1px 0 1px 3px}
.rmt-docker-filter .app-input{min-height:33px;font-size:12px;padding:5px 10px}
.rmt-ftable th button{display:inline-flex;align-items:center;gap:4px;background:none;border:0;padding:4px 0;font:inherit;color:inherit;text-transform:inherit;letter-spacing:inherit}
.rmt-ftable th button:hover,.rmt-ftable th:not([aria-sort=none]) button{color:var(--rmt-accent)}
.rmt-fm .rmt-sort{width:auto;padding:5px 8px;font-size:12px;min-height:33px}
.rmt-media-stage{display:flex;overflow:auto;height:clamp(160px,calc(85dvh - 210px),72vh);border-radius:9px;background:#141820;color:#e2e8f0}
.rmt-media-stage[data-image=true]{background:repeating-conic-gradient(#242935 0 25%,#1c202b 0 50%) 0 0/24px 24px}
.rmt-media-stage>*{margin:auto;flex:none;max-width:100%;max-height:100%}
.rmt-media-stage img[data-zoom=true]{max-width:none;max-height:none;width:auto;height:auto}
.rmt-media-stage video{height:100%;object-fit:contain}
.rmt-media-stage p{padding:16px;text-align:center}
.rmt-ftable td.rmt-mono{font-size:12px;font-variant-numeric:tabular-nums;color:var(--rmt-muted)}
@container files (max-width:690px){.rmt-fc-time{display:none}}
@container files (max-width:490px){.rmt-fc-perm{display:none}}
@container files (max-width:290px){.rmt-fc-size{display:none}}
.rmt-svg{display:inline-block;flex:none;vertical-align:middle;pointer-events:none}
.rmt-fm .rmt-ttool button,.rmt-file-menu button{display:inline-flex;gap:6px;align-items:center}
.rmt-view{display:flex;gap:2px;border:1px solid var(--rmt-line);border-radius:9px;background:var(--rmt-soft);padding:2px}
.rmt-view button{background:none;color:var(--rmt-muted);border:0;font-weight:600}
.rmt-ttool .rmt-view button{min-height:28px;border-radius:6px;padding:4px 9px}
.rmt-view button:hover,.rmt-view button[aria-pressed=true]{color:var(--rmt-accent);background:var(--rmt-surface);box-shadow:0 1px 3px #0206171a}
.rmt-file-menu{z-index:1000;max-height:calc(100dvh - 16px)}
.rmt-file-menu button{width:100%;gap:10px;color:inherit}
.rmt-bookmarks-menu{width:min(320px,calc(100vw - 16px));max-width:320px;max-height:280px;overflow-y:auto;z-index:1000}
.rmt-bookmarks-menu:not(.rmt-file-menu) button:last-child{border-top:0;color:inherit}
.rmt-bm-head{padding:4px 8px;font-size:11px;font-weight:650;color:var(--rmt-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rmt-bm-item{display:flex;align-items:center;gap:2px;min-width:0}
.rmt-bookmarks-menu .rmt-bm-main{flex:1;min-width:0;display:flex;align-items:center;gap:8px;padding:5px 8px;border:0;background:transparent;text-align:left}
.rmt-bm-text{display:flex;flex-direction:column;min-width:0;gap:1px}
.rmt-bm-name{font-size:12px;font-weight:600;color:inherit;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rmt-bm-path{font-size:11px;color:var(--rmt-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rmt-bookmarks-menu .rmt-bm-remove{flex:none;min-height:28px;min-width:28px;padding:2px 6px;border:0;background:transparent;color:var(--rmt-muted)}
.rmt-bookmarks-menu .rmt-bm-remove:hover{color:var(--rmt-danger);background:var(--rmt-soft)}
.rmt-bm-empty{margin:0;padding:10px 8px;font-size:12px}
.rmt-fname{display:flex;align-items:center;gap:8px;width:100%;background:transparent;border:0;color:inherit;font-size:13px;text-align:left;padding:2px 0}
.rmt-entry-icon{display:inline-flex;flex:none;color:var(--rmt-muted)}
.rmt-entry-icon[data-type=folder]{color:#d99a24;fill:#eab30824}
.rmt-entry-icon[data-type=folder] svg{fill:inherit}
.rmt-entry-icon[data-type=link]{color:#a879dc}
.rmt-entry-icon[data-type=code]{color:#0da58c}
.rmt-entry-icon[data-type=text]{color:#508deb}
.rmt-entry-icon[data-type=image]{color:#d5659d}
.rmt-entry-icon[data-type=video]{color:#9675ee}
.rmt-entry-icon[data-type=archive]{color:#d47b41}
.rmt-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(144px,1fr));gap:10px;padding:12px}
@container files (max-width:174px){.rmt-grid{grid-template-columns:minmax(0,1fr)}}
.rmt-tile{position:relative;border-radius:10px;border:1px solid var(--rmt-line)}
.rmt-tile .rmt-fname{flex-direction:column;padding:20px 10px 12px;text-align:center;gap:9px}
.rmt-tile-name{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;line-height:18px;height:36px;width:100%;overflow-wrap:anywhere}
.rmt-tile .rmt-muted{font-size:12px}
.rmt-fm .rmt-more{width:32px;height:32px;display:inline-grid;place-items:center}
.rmt-tile .rmt-more{position:absolute;top:3px;right:3px}
.rmt-tile,.rmt-ftable tbody tr{cursor:pointer;user-select:none}
.rmt-tile:hover{background:var(--rmt-soft)}
.rmt-fm [data-selected=true]{background:#3b82f619;outline:2px solid var(--rmt-accent);outline-offset:-2px}
.rmt-fm .rmt-drop-target{background:#3b82f626;outline:2px dashed var(--rmt-accent);outline-offset:-3px}
.rmt-fm [data-dragging=true]{opacity:.55}
.rmt-fm input[type=checkbox].rmt-check{width:16px;height:16px;margin:0;accent-color:var(--rmt-accent);cursor:pointer;vertical-align:middle}
.rmt-tile .rmt-tile-check{position:absolute;top:8px;left:8px;z-index:1;opacity:0;pointer-events:none;transition:opacity .12s}
.rmt-tile:is(:hover,:focus-within,[data-selected=true]) .rmt-tile-check{opacity:1;pointer-events:auto}
@media(hover:none),(pointer:coarse){.rmt-tile .rmt-tile-check{opacity:1;pointer-events:auto}}
.rmt .rmt-editor{width:100%;height:clamp(180px,85dvh - 205px,680px);font-size:13px;color-scheme:dark;caret-color:#93c5fd;background:#090f1b;color:#dce9ff;border:1px solid #334155;border-radius:9px;resize:none;white-space:pre;overflow:auto;tab-size:4;line-height:1.65;padding:14px 16px}
.rmt-editor-foot{border-top:1px solid var(--rmt-line);padding-top:10px}
.rmt-editor-foot>div{margin-left:auto}
.rmt-editor-foot button{min-width:80px}
.rmt-edit-state{flex:none;font-size:12px;font-weight:650;border-radius:6px;padding:3px 8px;background:var(--rmt-soft);color:var(--rmt-muted)}
.rmt-edit-state[data-dirty=true]{background:#f59e0b24;color:#92400e}
.dark .rmt-edit-state[data-dirty=true]{color:#fcd34d}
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
@container remote (max-width:860px){
 .rmt-shell[data-side]{grid-template-columns:minmax(0,1fr);transition:none}
 .rmt-shell[data-side=closed]>.rmt-sidewrap{display:none}
 .rmt-sidewrap{position:relative;top:0;height:clamp(350px,58dvh,510px)}
 .rmt-resize{display:none}
 .rmt-sbar button{padding-inline:7px}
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
.rmt-termbox{--t-bg:#080e19;--t-fg:#e1ebfa;--t-cur:#99f6e4;display:flex;flex-direction:column;gap:8px;height:clamp(360px,70dvh,900px)}
.rmt-termbox-exp,.rmt-termbox:fullscreen{height:100dvh;padding:10px;background:var(--rmt-surface)}
.rmt-termbox-exp{position:fixed;inset:0;z-index:100}
.rmt[data-fit=true] .rmt-pane>.rmt-termbox{flex:1 1 0;height:auto;min-height:0}
.rmt .rmt-pane>.rmt-termbox:is(.rmt-termbox-exp,:fullscreen){flex:none;height:100dvh}
.rmt-panes{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;min-width:0}
.rmt-panes[data-split=true]{grid-template-columns:repeat(2,minmax(0,1fr))}
.rmt-pane{display:flex;flex-direction:column;min-width:0;min-height:0}
.rmt-panes[data-split=true]>.rmt-pane{container:pane / inline-size;padding:3px;border:1px solid var(--rmt-line);border-radius:13px}
.rmt-panes[data-split=true]>.rmt-pane[data-focus=true]{border-color:#3b82f6}
.rmt .rmt-panes>.rmt-pane:has(>.rmt-termbox-exp){container-type:normal}
@container pane (max-width:700px){.rmt-tbar .rmt-tlabel{display:none}.rmt-tbar select.app-input{width:96px}}
@container pane (max-width:470px){.rmt-tbar{flex-wrap:wrap}.rmt-tbar-id{flex-basis:100%}.rmt-tbar-acts{flex-wrap:wrap}}
.rmt-sess{display:flex;flex:1 1 0;align-items:center;gap:4px;overflow-x:auto;min-width:0;padding:2px;scroll-padding:4px;scrollbar-width:none}
.rmt-sess::-webkit-scrollbar{display:none}
.rmt-stab{position:relative;display:flex;align-items:center;flex:none;max-width:min(100%,240px);padding:2px 3px 2px 8px;border:1px solid var(--rmt-line);border-radius:8px;color:var(--rmt-muted)}
.rmt-stab:hover{background:var(--rmt-soft)}
.rmt-stab[data-paned=true]{border-color:#3b82f699;border-style:dashed}
.rmt-stab[aria-selected=true]{border-color:#3b82f699;background:#3b82f61c;color:var(--rmt-accent);box-shadow:inset 0 -2px #3b82f6}
.rmt-stab .rmt-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:22px;min-width:22px;height:22px;padding:0;margin-left:3px;opacity:0}
.rmt-stab:is(:hover,:focus-within,[aria-selected=true]) .rmt-icon{opacity:.75}
.rmt-stab .rmt-icon:is(:hover,:focus-visible){opacity:1;color:var(--rmt-accent)}
@media(hover:none){.rmt-stab .rmt-icon{opacity:.75}}
.rmt-stab .rmt-dot{width:7px;height:7px}
.rmt .rmt-stab .rmt-stab-main{display:flex;align-items:center;gap:6px;min-width:0;background:transparent;border:0;color:inherit;font-size:13px;padding:2px 0;white-space:nowrap}
.rmt-stab-name{overflow:hidden;text-overflow:ellipsis;font-weight:600}
.rmt-stab-ord{flex:none;font-weight:600;white-space:nowrap}
.rmt-pulse{animation:rmt-pulse 1s ease-in-out infinite}
@keyframes rmt-pulse{50%{opacity:.35}}
.rmt-ttool,.rmt-toolgroup{display:flex;flex-wrap:wrap;align-items:center;gap:7px}
.rmt-ttool{justify-content:space-between;flex:none}
.rmt-tbar{display:flex;align-items:center;gap:8px;flex:none;min-width:0;padding:3px 6px;border:1px solid var(--rmt-line);border-radius:10px}
.rmt-tbar[data-env=prod]{background:#ef444414;border-color:#ef444466}
.rmt-tbar-id{display:flex;flex:1 1 0;align-items:center;gap:8px;min-width:0;overflow:hidden}
.rmt-tbar-id .rmt-target{font-weight:600}
.rmt-tbar-id .rmt-badge{flex:none}
.rmt-tbar-acts{display:flex;flex:none;align-items:center;gap:5px}
.rmt .rmt-tbar :is(button,select){display:inline-flex;align-items:center;justify-content:center;gap:5px;min-height:30px;font-size:12px;padding:4px 9px;border-radius:8px;white-space:nowrap}
.rmt .rmt-tbar .rmt-ibtn{width:30px;padding:0}
.rmt .rmt-tbar .rmt-hmenu>button{justify-content:flex-start}
.rmt-tbar select.app-input{width:140px;text-overflow:ellipsis}
.rmt-dims{flex:none;font-size:11px;white-space:nowrap;opacity:0;transition:opacity .4s}
.rmt-dims[data-on=true]{opacity:1;transition:none}
@container remote (max-width:900px){.rmt-tbar .rmt-tlabel{display:none}.rmt-tbar select.app-input{width:104px}}
@container remote (max-width:480px){.rmt-tbar{flex-wrap:wrap}.rmt-tbar-id{flex-basis:100%}}
.rmt-toolgroup:first-child{flex:1 1 310px}
.rmt-toolgroup:first-child>.rmt-truncate{flex:1 1 120px}
.rmt-ttool :is(button,select){min-height:33px;font-size:12px;padding:5px 10px;border-radius:8px;width:auto;white-space:nowrap}
.rmt-ttool select.app-input{width:155px;text-overflow:ellipsis}
.rmt-term{position:relative;flex:1 1 0;min-height:160px;background:var(--t-bg);border:1px solid #334155;border-radius:11px;overflow:hidden;color-scheme:dark}
.rmt-term:focus-within{border-color:#3b82f6}
.rmt-term-scroll{position:absolute;right:1px;top:10px;bottom:10px;width:14px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#526682 transparent}
.rmt-term-scroll:hover{scrollbar-color:#849aba transparent}
.rmt-term-scr{position:absolute;inset:12px 18px 12px 14px;overflow:hidden;outline:none;cursor:text;color:var(--t-fg);font-family:ui-monospace,SFMono-Regular,"Cascadia Mono",Menlo,Consolas,"Liberation Mono",monospace;font-size:var(--t-fs,13px);line-height:var(--t-lh,17px);font-variant-ligatures:none;overflow-wrap:normal;word-break:normal}
.rmt .rmt-term-scr:focus-visible{outline:none}
.rmt-term-rows ::selection{background:#315887;color:white}
.rmt-term-rows{white-space:pre;user-select:text;-webkit-user-select:text}
.rmt-term-row{height:var(--t-lh,17px);white-space:pre;overflow:hidden}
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
.rmt-term-rows .rmt-hit{background:#a16207;color:#fff}
.rmt-term-rows .rmt-hit-on{background:#fbbf24;color:#111827}
.rmt-term-rows .rmt-hit>span{background:transparent!important;color:inherit!important}
.rmt-find{position:absolute;top:6px;right:18px;z-index:3;display:flex;align-items:center;gap:4px;width:min(330px,calc(100% - 26px));padding:4px;border:1px solid #334155;border-radius:9px;background:#111a2ef7;color:#e2e8f0;box-shadow:0 6px 18px #0206174d}
.rmt .rmt-find input{flex:1 1 0;width:0;min-height:28px;padding:2px 8px;font-size:12px}
.rmt-find>span{flex:none;min-width:46px;text-align:center;font-size:11px;font-variant-numeric:tabular-nums}
.rmt .rmt-find button{flex:none;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:inherit}
.rmt .rmt-find button:hover{background:#334155}
.rmt-hmenu .rmt-seg{display:flex;align-items:center;gap:3px;font-size:12px;padding:2px 4px}
.rmt-hmenu .rmt-seg>span{margin-right:auto;padding-left:6px;font-variant-numeric:tabular-nums}
.rmt-hmenu .rmt-seg button{justify-content:center;min-width:34px;padding:3px 6px}
.rmt-paste-preview{max-height:min(320px,40dvh);overflow:auto;white-space:pre;overflow-wrap:normal;line-height:1.55}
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
            onCancel={e => { e.preventDefault(); onClose(); }} onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
            <div className="rmt-between rmt-modal-head">
                <h2 style={{ margin: 0, fontSize: 17 }} title={title}>{title}</h2>
                <button type="button" className="rmt-icon" onClick={onClose} aria-label="Close"><Icon name="close" /></button>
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

function FolderModal({ folders, folder, parentId: initialParent, onClose, onSave }: {
    folders: Folder[]; folder: Folder | null; parentId?: string | undefined; onClose: () => void;
    onSave: (value: { name: string; parentId: string | null; color: string }) => Promise<void>;
}) {
    const [name, setName] = useState(folder?.name ?? '');
    const [parentId, setParentId] = useState(folder?.parentId ?? initialParent ?? '');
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
    tags: '', icon: '', webUrl: '', contactId: '', ticketId: '', notes: '', pinned: false,
});
const draftFromHost = (host: Host): HostDraft => ({
    name: host.name, hostname: host.hostname, port: host.port, protocol: host.protocol, username: host.username,
    folderId: host.folderId ?? '', credentialId: host.credentialId ?? '', environment: (ENVIRONMENTS as readonly string[]).includes(host.environment) ? host.environment as Environment : 'prod',
    tags: host.tags.join(', '), icon: host.icon ?? '', webUrl: host.webUrl, contactId: host.contactId ?? '', ticketId: host.ticketId ?? '', notes: host.notes, pinned: host.pinned,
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
                <div className="rmt-field"><span className="rmt-muted">Icon</span>
                    <div className="rmt-icopick" role="group" aria-label="Host icon">
                        <button type="button" aria-pressed={!draft.icon} title="Default (server)" onClick={() => set('icon', '')}>Default</button>
                        {HOST_ICONS.map(([id, label]) => (
                            <button key={id} type="button" aria-pressed={draft.icon === id} aria-label={label} title={label} onClick={() => set('icon', id)}><Icon name={id} size={18} /></button>
                        ))}
                    </div>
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
                    <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={draft.pinned} onChange={e => set('pinned', e.target.checked)} /> Pin <Icon name="pin" /></label>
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

function HostCard({ host, selected, folder, contactName, ticketLabel, busy, onConnect, onOsLaunch, onCopy, onProbe, onPin, onEdit, onDelete, onDownloadVnc }: {
    host: Host; selected?: boolean; folder: Folder | null; contactName: string | null; ticketLabel: string | null; busy: boolean;
    onConnect: () => void; onOsLaunch: () => void; onCopy: () => void; onProbe: () => void; onPin: () => void; onEdit: () => void; onDelete: () => void; onDownloadVnc: () => void;
}) {
    const status = statusOf(host);
    const tip = `${status.label}${host.lastBanner ? `\nBanner: ${host.lastBanner}` : ''}\nChecked: ${ago(host.lastCheckedAt)}`;
    return (
        <article className={`rmt-card${selected ? ' rmt-selected' : ''}`} id={`rmt-card-${host.id}`} aria-label={host.name}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span title={tip} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'help' }}><StatusDot host={host} /><span className="rmt-tone" style={{ ...tone(status.color), fontSize: 12, fontWeight: 600 }}>{status.label}</span></span>
                <span style={{ flex: 1 }} />
                <span className="rmt-badge rmt-tone" style={tone(PROTOCOL_COLOR[host.protocol])}>{host.protocol.toUpperCase()}</span>
                <span className="rmt-badge rmt-tone" style={{ ...tone(ENV_COLOR[host.environment] ?? '#94a3b8'), borderRadius: 20 }}>{host.environment}</span>
            </div>
            <div>
                <div style={{ fontWeight: 600, fontSize: 15, overflowWrap: 'anywhere' }}><HostIcon host={host} /> {host.pinned && <Icon name="pin" size={14} />} {host.name}</div>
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
                <button type="button" className="app-secondary-button" aria-pressed={host.pinned} onClick={onPin}><Icon name="pin" /> {host.pinned ? 'Unpin' : 'Pin'}</button>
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
const SCROLLBACK_DEFAULT = 5000;
const SCROLLBACK_CHOICES = [5000, 10000, 20000] as const;
const FONT_KEY = 'rmt_term_font', SCROLLBACK_KEY = 'rmt_term_scrollback';
const FONT_MIN = 10, FONT_MAX = 20, FONT_DEFAULT = 13;
const storedNumber = (key: string, fallback: number, lo: number, hi: number) => {
    try { const value = Number(window.localStorage.getItem(key)); return value ? Math.round(Math.min(hi, Math.max(lo, value))) : fallback; } catch { return fallback; }
};
const storeNumber = (key: string, value: number) => {
    try { window.localStorage.setItem(key, String(value)); } catch { /* storage blocked: the value lasts for this visit */ }
};
/** Terminal preferences shared by every session and split pane. */
const termPrefs = { font: storedNumber(FONT_KEY, FONT_DEFAULT, FONT_MIN, FONT_MAX), scrollback: storedNumber(SCROLLBACK_KEY, SCROLLBACK_DEFAULT, 500, 50000) };
const prefListeners = new Set<() => void>();
const rowHeight = () => Math.round(termPrefs.font * 1.32);
const setFontSize = (size: number) => {
    const next = Math.min(FONT_MAX, Math.max(FONT_MIN, size));
    if (next === termPrefs.font) return;
    termPrefs.font = next; storeNumber(FONT_KEY, next);
    prefListeners.forEach(f => f());
};
function useTermPrefs() {
    const [, bump] = useReducer((n: number) => n + 1, 0);
    useEffect(() => { prefListeners.add(bump); return () => { prefListeners.delete(bump); }; }, []);
    return termPrefs;
}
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
    sbMax = termPrefs.scrollback;
    /** Total lines ever moved into scrollback; unlike `sb.length` it keeps growing once the buffer is full. */
    pushed = 0;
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
        const lines = [...this.sb, ...(this.mainGrid ?? []), ...this.grid].map(r => r.map(c => c.c).join('').replace(/\s+$/, ''));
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
                    if (usesSb) this.pushSb(r);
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
    /** Trims in batches: shifting a 20k-line array once per output line is too slow. */
    private pushSb(row: Cell[]) {
        this.sb.push(row); this.pushed++;
        if (this.sb.length > this.sbMax + 256) this.sb.splice(0, this.sb.length - this.sbMax);
    }
    setScrollback(max: number) {
        this.sbMax = max;
        if (this.sb.length > max) this.sb.splice(0, this.sb.length - max);
    }
    private scrollUp(n: number) {
        n = Math.min(n, this.bot - this.top + 1);
        for (let i = 0; i < n; i++) {
            const [r] = this.grid.splice(this.top, 1);
            if (!this.alt && this.top === 0 && r) this.pushSb(r);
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
type Mark = { col: number; len: number; on: boolean };
const markClass = (marks: Mark[] | undefined, x: number): string => {
    const hit = marks?.find(m => x >= m.col && x < m.col + m.len);
    return hit ? (hit.on ? 'rmt-hit rmt-hit-on' : 'rmt-hit') : '';
};
const rowHtml = (line: Cell[] | undefined, cols: number, cur: number, marks?: Mark[]): string => {
    const cells = line ?? [];
    let last = Math.min(cols, Math.max(cells.length, cur + 1)) - 1;
    while (last >= 0 && last !== cur && isBlankCell(cells[last] ?? BLANK)) last--;
    let out = ''; let text = ''; let pf = -1; let pb = -1; let pa = 0; let pm = '';
    const flush = () => {
        if (!text) return;
        const attrs = cellAttrs(pf, pb, pa);
        const html = attrs ? `<span ${attrs}>${esc(text)}</span>` : esc(text);
        out += pm ? `<span class="${pm}">${html}</span>` : html;
        text = '';
    };
    for (let x = 0; x <= last; x++) {
        const cell = cells[x] ?? BLANK;
        if (x === cur) { flush(); out += `<span class="rmt-cur">${esc(cell.c)}</span>`; continue; }
        const mark = marks ? markClass(marks, x) : '';
        if (cell.fg !== pf || cell.bg !== pb || cell.a !== pa || mark !== pm) { flush(); pf = cell.fg; pb = cell.bg; pa = cell.a; pm = mark; }
        text += cell.c;
    }
    flush();
    return out;
};

type SearchRow = { len: number; text: string; cols: number[] };
type Hit = { row: Cell[]; line: number; col: number; len: number };
/** Lower-cased row text plus the cell column of every UTF-16 unit (a cell may hold several). */
const searchRow = (row: Cell[]): SearchRow => {
    let text = ''; const cols: number[] = [];
    for (let x = 0; x < row.length; x++) {
        const part = row[x]!.c.toLowerCase();
        for (let i = 0; i < part.length; i++) cols.push(x);
        text += part;
    }
    return { len: row.length, text: text.replace(/\s+$/, ''), cols };
};
const findHits = (t: Term, query: string, cache: WeakMap<Cell[], SearchRow>): Hit[] => {
    const needle = query.toLowerCase(); const hits: Hit[] = [];
    if (!needle) return hits;
    const scan = (row: Cell[], line: number, stable: boolean) => {
        let entry = stable ? cache.get(row) : undefined;
        if (!entry || entry.len !== row.length) { entry = searchRow(row); if (stable) cache.set(row, entry); }
        for (let at = entry.text.indexOf(needle); at >= 0; at = entry.text.indexOf(needle, at + needle.length)) {
            const col = entry.cols[at]!;
            hits.push({ row, line, col, len: entry.cols[at + needle.length - 1]! - col + 1 });
        }
    };
    if (!t.alt) t.sb.forEach((row, i) => scan(row, i, true));
    t.grid.forEach((row, i) => scan(row, t.sb.length + i, false));
    return hits;
};

/** Terminal-toolbar shortcuts: find, and font size up / down. */
const termShortcut = (e: { code: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }): 'find' | 'bigger' | 'smaller' | null => {
    if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return null;
    if (e.code === 'KeyF') return 'find';
    if (e.code === 'Equal' || e.code === 'NumpadAdd') return 'bigger';
    if (e.code === 'Minus' || e.code === 'NumpadSubtract') return 'smaller';
    return null;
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
type TermHandle = { paint: () => void; fit: () => void; focus: () => void; selection: () => string; openFind: () => void };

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
/** Terminal and File Manager tabs can share one remote session id: DELETE it only when the last claimant lets go. */
const sidClaims = new Map<string, Set<string>>();
const claimSid = (sid: string, key: string) => { const set = sidClaims.get(sid) ?? new Set<string>(); set.add(key); sidClaims.set(sid, set); };
const unclaimSid = (sid: string, key: string) => {
    const set = sidClaims.get(sid);
    if (set) { set.delete(key); if (set.size > 0) return; sidClaims.delete(sid); }
    deleteRemote(sid);
};
const cleanLine = (t: string) => t.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 200);

const liveSessions = new Set<TermSession>();

class TermSession {
    readonly key: string;
    readonly ordinal: number;
    readonly term: Term;
    /** File Manager state that survives view switches. */
    fmPath = ''; fmHome = '';
    status: TermStatus = 'connecting';
    message = ''; fallback = false; auth: SshAuthHint | null = null;
    hostKey: HostKeyPrompt | null = null; notice = '';
    private pending: SshCreds | null = null; private noticeTimer = 0;
    title = ''; target: string; typedUser = '';
    sessionId: string | null = null;
    scrollOff = 0;
    /** Multi-line clipboard text waiting for the user's confirmation. */
    pendingPaste: string | null = null;
    sentCols = 0; sentRows = 0;
    handle: TermHandle | null = null;
    private es: EventSource | null = null;
    private decoder = new TextDecoder('utf-8', { fatal: false });
    private queue = ''; private flushTimer = 0; private resizeTimer = 0; private raf = 0;
    private chain: Promise<void> = Promise.resolve();
    private gen = 0;

    constructor(readonly host: Host, readonly notify: () => void, readonly mode: 'ssh' | 'sftp' | 'docker' = 'ssh') {
        this.key = `${mode}-${++sessionSeq}`;
        this.ordinal = 1 + [...liveSessions].reduce((max, s) => (s.host.id === host.id && s.mode === mode ? Math.max(max, s.ordinal) : max), 0);
        liveSessions.add(this);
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
    private drop() { const sid = this.sessionId; this.sessionId = null; if (sid) unclaimSid(sid, this.key); }
    private stopStream() { if (this.es) { this.es.close(); this.es = null; } }
    private clearTimers() {
        window.clearTimeout(this.flushTimer); window.clearTimeout(this.resizeTimer); this.flushTimer = 0; this.resizeTimer = 0; this.queue = '';
    }
    private release() {
        this.stopStream(); this.clearTimers(); this.pendingPaste = null;
        const sid = this.sessionId; this.sessionId = null;
        if (sid) unclaimSid(sid, this.key);
    }
    /** Shares an already-connected session (e.g. a live Terminal tab's) without re-authenticating. */
    adopt(sid: string, target: string) {
        this.release(); this.gen++;
        this.sessionId = sid; claimSid(sid, this.key);
        this.target = target; this.status = 'connected'; this.message = ''; this.auth = null; this.hostKey = null; this.pending = null; this.fallback = false;
        this.notify();
    }
    /** The server no longer knows this session (expired / closed). */
    expire() { if (this.sessionId) this.gone(false); }
    private fail(message: string, fallback = false) {
        this.status = 'error'; this.message = message; this.fallback = fallback; this.auth = null; this.hostKey = null; this.pending = null;
        this.notify(); this.schedulePaint();
    }
    /** Non-fatal inline status (e.g. input back-pressure); never closes the terminal. */
    flash(text: string) {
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
        const payload: Record<string, unknown> = this.mode === 'sftp' || this.mode === 'docker' ? { hostId: this.host.id, mode: 'sftp' } : { hostId: this.host.id, cols: this.term.cols, rows: this.term.rows };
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
            this.sessionId = data.sessionId; claimSid(data.sessionId, this.key);
            if (typeof data.username === 'string' && typeof data.hostname === 'string') this.target = `${data.username}@${bare(data.hostname)}:${typeof data.port === 'number' ? data.port : this.host.port}`;
            this.sentCols = typeof data.cols === 'number' ? data.cols : this.term.cols;
            this.sentRows = typeof data.rows === 'number' ? data.rows : this.term.rows;
            if (this.mode === 'sftp' || this.mode === 'docker') { this.status = 'connected'; this.schedulePaint(); } else this.open(data.sessionId, gen);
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
            this.fail('Too many active sessions. Close an open tab and try again.');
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
                const before = this.term.pushed;
                this.term.feed(text);
                if (this.scrollOff > 0) this.scrollOff += this.term.pushed - before;
                this.schedulePaint();
            } catch { /* malformed chunk */ }
        });
        es.addEventListener('exit', ev => {
            if (!live()) return;
            let d: { code?: unknown; signal?: unknown; reason?: unknown } = {};
            try { d = JSON.parse((ev as MessageEvent<string>).data) as typeof d; } catch { /* ignore */ }
            const reason = typeof d.reason === 'string' && d.reason ? d.reason : typeof d.code === 'number' ? `exit code ${d.code}` : typeof d.signal === 'string' && d.signal ? `signal ${d.signal}` : 'session closed';
            this.stopStream(); this.clearTimers(); this.drop();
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
        liveSessions.delete(this);
        this.gen++; this.release(); this.handle = null; this.pending = null; window.clearTimeout(this.noticeTimer);
        if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    }
    private gone(closed = false) {
        this.stopStream(); this.clearTimers(); this.drop();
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
    /** Single lines go straight through; anything with a line break is confirmed first. */
    requestPaste(text: string) {
        if (!this.live || !text) return;
        if (/[\r\n]/.test(text)) { this.pendingPaste = text; this.notify(); }
        else this.paste(text);
    }
    async pasteClipboard() {
        try { this.requestPaste(await navigator.clipboard.readText()); this.handle?.focus(); }
        catch { this.flash('Clipboard blocked — press Ctrl+Shift+V in the terminal'); }
    }
    saveOutput() {
        const now = new Date(); const two = (n: number) => String(n).padStart(2, '0');
        const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
        const name = this.host.name.replace(/[^\p{L}\p{N}._-]+/gu, '_') || 'terminal';
        saveBlob(new Blob([`${this.term.dump()}\n`], { type: 'text/plain;charset=utf-8' }), `${name}-${stamp}.log`);
    }
    setScrollback(max: number) {
        termPrefs.scrollback = max; storeNumber(SCROLLBACK_KEY, max);
        liveSessions.forEach(x => { x.term.setScrollback(max); x.schedulePaint(); });
        this.notify();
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
    async copy(selected = this.handle?.selection() ?? ''): Promise<void> {
        if (!selected) { this.flash('Nothing selected'); return; }
        this.flash((await copyText(selected)) ? 'Copied' : 'Copy failed');
    }
    async copyAll(): Promise<void> { this.flash((await copyText(this.term.dump())) ? 'Copied all output' : 'Copy failed'); }
}

/* -------------------------------------------------------------------------- */
/* In-browser SSH terminal: views                                             */
/* -------------------------------------------------------------------------- */

const PROBE_LEN = 50;

function TermView({ s, autoFocus, onOs, onCopyCli, onReconnect }: { s: TermSession; autoFocus: boolean; onOs: () => void; onCopyCli: () => void; onReconnect: () => void }) {
    const screenRef = useRef<HTMLDivElement>(null);
    const railRef = useRef<HTMLDivElement>(null);
    const rowsRef = useRef<HTMLDivElement>(null);
    const probeRef = useRef<HTMLSpanElement>(null);
    const [scrolled, setScrolled] = useState(false);
    const autoFocusRef = useRef(autoFocus);
    const [find, setFind] = useState<string | null>(null);
    const [found, setFound] = useState({ at: -1, total: 0 });
    const findRef = useRef<{ query: string; row: Cell[] | null; col: number; step: number; jump: boolean } | null>(null);
    const findInput = useRef<HTMLInputElement>(null);
    const [menu, setMenu] = useState<{ x: number; y: number; selected: string } | null>(null);
    const { font } = useTermPrefs();
    useLayoutEffect(() => { s.handle?.fit(); s.handle?.paint(); }, [s, font]);
    const search = (query: string) => {
        setFind(query);
        findRef.current = { query, row: null, col: 0, step: 0, jump: true };
        if (!query) setFound({ at: -1, total: 0 });
        s.handle?.paint();
    };
    const step = (by: number) => {
        const f = findRef.current;
        if (!f) return;
        f.step = by; f.jump = true; s.handle?.paint();
    };
    const closeFind = () => { findRef.current = null; setFind(null); setFound({ at: -1, total: 0 }); s.handle?.paint(); s.handle?.focus(); };

    useEffect(() => {
        const screen = screenRef.current; const rowsEl = rowsRef.current; const probe = probeRef.current;
        const rail = railRef.current;
        if (!screen || !rowsEl || !probe || !rail) return undefined;
        const t = s.term; const cache: string[] = []; let liveBtn = false;
        const searchCache = new WeakMap<Cell[], SearchRow>();
        /** Re-runs the search (output may have moved things) and returns the highlights per absolute line. */
        const findMarks = (): Map<number, Mark[]> | null => {
            const f = findRef.current;
            if (!f?.query) return null;
            const hits = findHits(t, f.query, searchCache);
            let at = f.row ? hits.findIndex(h => h.row === f.row && h.col === f.col) : -1;
            if (at < 0 && hits.length) { at = hits.findIndex(h => h.line >= t.sb.length - s.scrollOff); if (at < 0) at = hits.length - 1; }
            if (f.step && hits.length) at = (at + f.step + hits.length) % hits.length;
            const hit = hits[at];
            if (hit) {
                f.row = hit.row; f.col = hit.col;
                const first = t.sb.length - s.scrollOff;
                if (f.jump && !t.alt && (hit.line < first || hit.line >= first + t.rows)) s.scrollOff = clampInt(t.sb.length - hit.line + Math.floor(t.rows / 2), 0, t.sb.length);
            }
            f.step = 0; f.jump = false;
            setFound(current => (current.at === at && current.total === hits.length ? current : { at, total: hits.length }));
            const marks = new Map<number, Mark[]>();
            hits.forEach((h, i) => { const list = marks.get(h.line) ?? []; list.push({ col: h.col, len: h.len, on: i === at }); marks.set(h.line, list); });
            return marks;
        };
        const paint = () => {
            const sbLen = t.sb.length;
            if (t.alt) s.scrollOff = 0;
            s.scrollOff = clampInt(s.scrollOff, 0, sbLen);
            const marks = findMarks();
            const off = s.scrollOff;
            const lh = rowHeight();
            while (rowsEl.childElementCount > t.rows) { rowsEl.lastElementChild?.remove(); cache.pop(); }
            while (rowsEl.childElementCount < t.rows) { const d = document.createElement('div'); d.className = 'rmt-term-row'; rowsEl.appendChild(d); cache.push(''); }
            for (let r = 0; r < t.rows; r++) {
                const idx = sbLen - off + r;
                const line = idx < sbLen ? t.sb[idx] : t.grid[idx - sbLen];
                const cur = off === 0 && t.showCursor && r === t.cy ? t.cx : -1;
                const html = rowHtml(line, t.cols, cur, marks?.get(idx));
                if (html !== cache[r]) { cache[r] = html; const el = rowsEl.children[r]; if (el) el.innerHTML = html; }
            }
            // Keep native dragging and touch scrolling without mounting every history row.
            const history = t.alt ? 0 : sbLen;
            const spacer = rail.firstElementChild as HTMLElement;
            const height = `calc(100% + ${history * lh}px)`;
            if (spacer.style.height !== height) spacer.style.height = height;
            const top = (history - off) * lh;
            if (Math.abs(rail.scrollTop - top) > lh / 2) rail.scrollTop = top;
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
        let dragSelection: { anchor: { line: number; col: number }; focus: { line: number; col: number } } | null = null;
        const rangeText = (anchor: { line: number; col: number }, focus: { line: number; col: number }): string => {
            const fullLine = (line: number): Cell[] | undefined => line < t.sb.length ? t.sb[line] : t.grid[line - t.sb.length];
            let a = anchor; let b = focus;
            if (a.line > b.line || (a.line === b.line && a.col > b.col)) { const tmp = a; a = b; b = tmp; }
            const text = (line: number, from: number, to: number) => {
                const row = fullLine(line); if (!row) return '';
                const lo = clampInt(from, 0, row.length); const hi = clampInt(to, lo, row.length);
                return row.slice(lo, hi).map(c => c.c).join('').replace(/\s+$/, '');
            };
            if (a.line === b.line) return text(a.line, a.col, b.col);
            const out = [text(a.line, a.col, t.cols)];
            for (let line = a.line + 1; line < b.line; line++) out.push(text(line, 0, t.cols));
            out.push(text(b.line, 0, b.col));
            return out.join('\n');
        };
        const handle: TermHandle = {
            paint, fit,
            focus: () => screen.focus({ preventScroll: true }),
            selection: () => {
                if (dragSelection) {
                    const selected = rangeText(dragSelection.anchor, dragSelection.focus);
                    if (selected) return selected;
                }
                const sel = window.getSelection(); return sel && sel.rangeCount > 0 && screen.contains(sel.anchorNode) ? sel.toString() : '';
            },
            openFind: () => {
                setFind(current => current ?? '');
                findRef.current ??= { query: '', row: null, col: 0, step: 0, jump: false };
                requestAnimationFrame(() => { findInput.current?.focus(); findInput.current?.select(); });
            },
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

        /* Drag-selection auto-scroll: scrolls history while the pointer is near/above the top or near/below the bottom edge. */
        let dragging = false;
        let dragAnchor: { line: number; col: number } | null = null;
        let programmatic = false;
        let pointerX = 0; let pointerY = 0;
        let scrollRaf = 0; let selRaf = 0;
        let scrollDir = 0; let scrollSpeed = 0; let lastTs = 0; let acc = 0;
        const charWidth = () => { const w = probe.getBoundingClientRect().width / PROBE_LEN; return w > 1 ? w : 8; };
        const pointAt = (clientX: number, clientY: number) => {
            const rect = rowsEl.getBoundingClientRect();
            const lh = rowsEl.clientHeight / Math.max(1, rowsEl.childElementCount) || rowHeight();
            const row = clampInt(Math.floor((clientY - rect.top) / lh), 0, Math.max(0, t.rows - 1));
            const col = clampInt(Math.floor((clientX - rect.left) / charWidth()), 0, t.cols);
            return { line: t.sb.length - s.scrollOff + row, col };
        };
        const pointNode = (row: number, col: number): { node: Node; offset: number } | null => {
            const el = rowsEl.children[row];
            if (!el) return null;
            let rem = Math.max(0, col);
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            let last: Text | null = null;
            while (walker.nextNode()) {
                const tn = walker.currentNode as Text;
                last = tn;
                if (rem <= tn.data.length) return { node: tn, offset: rem };
                rem -= tn.data.length;
            }
            return last ? { node: last, offset: last.data.length } : { node: el, offset: 0 };
        };
        const updateDragSelection = () => {
            if (programmatic && dragAnchor) dragSelection = { anchor: dragAnchor, focus: pointAt(pointerX, pointerY) };
        };
        const applySelection = () => {
            if (!programmatic || !dragAnchor) return;
            const sel = window.getSelection(); if (!sel) return;
            const startLine = t.sb.length - s.scrollOff;
            const lastLine = startLine + t.rows - 1;
            const focus = pointAt(pointerX, pointerY);
            dragSelection = { anchor: dragAnchor, focus };
            const clampPt = (p: { line: number; col: number }) =>
                p.line < startLine ? { line: startLine, col: 0 }
                    : p.line > lastLine ? { line: lastLine, col: t.cols } : p;
            let a = clampPt(dragAnchor); let b = clampPt(focus);
            if (a.line > b.line || (a.line === b.line && a.col > b.col)) { const tmp = a; a = b; b = tmp; }
            const start = pointNode(a.line - startLine, a.col); const end = pointNode(b.line - startLine, b.col);
            if (!start || !end) return;
            const range = document.createRange();
            range.setStart(start.node, start.offset); range.setEnd(end.node, end.offset);
            sel.removeAllRanges(); sel.addRange(range);
        };
        const scheduleSelection = () => {
            if (selRaf) return;
            s.schedulePaint();
            selRaf = requestAnimationFrame(() => { selRaf = 0; applySelection(); });
        };
        const stopScroll = () => {
            if (scrollRaf) cancelAnimationFrame(scrollRaf);
            scrollRaf = 0; scrollDir = 0; lastTs = 0; acc = 0;
        };
        const scrollTick = (ts: number) => {
            scrollRaf = 0;
            if (!dragging || !scrollDir) return;
            const dt = lastTs ? Math.min(0.05, Math.max(0, (ts - lastTs) / 1000)) : 0.016;
            lastTs = ts;
            acc += scrollSpeed * dt;
            const lines = Math.floor(acc);
            if (lines > 0) {
                acc -= lines;
                s.scrollBy(scrollDir * lines);
                if (programmatic) { updateDragSelection(); scheduleSelection(); }
            }
            scrollRaf = requestAnimationFrame(scrollTick);
        };
        const finishDrag = () => {
            if (!dragging) return;
            dragging = false; programmatic = false; dragAnchor = null;
            stopScroll();
        };
        const onDown = (e: MouseEvent) => {
            if (e.button !== 0 || !screen.contains(e.target as Node)) return;
            dragging = true; programmatic = false; dragSelection = null;
            dragAnchor = pointAt(e.clientX, e.clientY);
            pointerX = e.clientX; pointerY = e.clientY;
        };
        const onMove = (e: MouseEvent) => {
            if (!dragging) return;
            if ((e.buttons & 1) === 0) { finishDrag(); return; }
            pointerX = e.clientX; pointerY = e.clientY;
            const rect = screen.getBoundingClientRect();
            const EDGE = 24;
            let dir = 0; let over = 0;
            if (e.clientY < rect.top + EDGE) { dir = 1; over = rect.top + EDGE - e.clientY; }
            else if (e.clientY > rect.bottom - EDGE) { dir = -1; over = e.clientY - (rect.bottom - EDGE); }
            if (dir !== 0) {
                programmatic = true;
                scrollDir = dir;
                scrollSpeed = clampInt(Math.round(over * 1.5), 3, 30);
                updateDragSelection();
                if (!scrollRaf) { lastTs = 0; acc = 0; scrollRaf = requestAnimationFrame(scrollTick); }
                scheduleSelection();
            } else {
                if (scrollRaf) stopScroll();
                if (programmatic) { updateDragSelection(); scheduleSelection(); }
            }
        };
        screen.addEventListener('mousedown', onDown);
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', finishDrag);
        window.addEventListener('blur', finishDrag);

        void document.fonts?.ready.then(fit).catch(() => undefined);
        fit(); paint();
        if (autoFocusRef.current) screen.focus({ preventScroll: true });
        return () => {
            ro.disconnect(); screen.removeEventListener('wheel', wheel);
            screen.removeEventListener('mousedown', onDown); window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', finishDrag); window.removeEventListener('blur', finishDrag);
            if (selRaf) cancelAnimationFrame(selRaf);
            stopScroll();
            if (s.handle === handle) s.handle = null;
        };
    }, [s]);

    const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
        if (e.nativeEvent.isComposing) return;
        const altGr = e.getModifierState('AltGraph');
        const { key } = e;
        /* Find / font size bubble up to the workspace instead of reaching the shell. */
        if (!altGr && termShortcut(e)) return;
        /* Smart Ctrl+C / Cmd+C: copy an active selection instead of sending ^C. With no selection, Ctrl+C falls through to SIGINT. */
        if (key.toLowerCase() === 'c' && (e.ctrlKey || e.metaKey) && !e.altKey && !altGr && !e.shiftKey && !(e.ctrlKey && e.metaKey)) {
            const selected = s.handle?.selection() ?? '';
            if (selected) { e.preventDefault(); e.stopPropagation(); void copyText(selected); return; }
        }
        if (e.metaKey) return;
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
        s.requestPaste(e.clipboardData.getData('text'));
    };
    const onContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
        if (e.shiftKey) return; /* Shift+right-click keeps the browser menu */
        e.preventDefault();
        const rect = e.currentTarget.getBoundingClientRect();
        /* The keyboard Menu key reports no pointer position. */
        setMenu({ x: e.clientX || rect.left + 20, y: e.clientY || rect.top + 20, selected: s.handle?.selection() ?? '' });
    };
    const pick = (action: () => void) => () => { setMenu(null); s.handle?.focus(); action(); };

    return (
        <div className="rmt-term" style={{ '--t-fs': `${font}px`, '--t-lh': `${rowHeight()}px` } as CSSProperties}>
            <div ref={screenRef} className="rmt-term-scr" tabIndex={0} role="textbox" aria-multiline="true" aria-label={`SSH terminal for ${s.host.name}`}
                onKeyDown={onKeyDown} onPaste={onPaste} onContextMenu={onContextMenu}>
                <div ref={rowsRef} className="rmt-term-rows" />
                <span ref={probeRef} className="rmt-term-probe" aria-hidden="true">{'M'.repeat(PROBE_LEN)}</span>
            </div>
            <div ref={railRef} className="rmt-term-scroll" tabIndex={-1} aria-hidden="true"
                onScroll={e => {
                    const rail = e.currentTarget;
                    const offset = Math.round((rail.scrollHeight - rail.clientHeight - rail.scrollTop) / rowHeight());
                    if (offset !== s.scrollOff) s.scrollBy(offset - s.scrollOff);
                }}><div /></div>
            {find !== null ? (
                <div className="rmt-find" role="search">
                    <input ref={findInput} className="app-input" aria-label="Find in terminal" placeholder="Find" value={find} spellCheck={false} onChange={e => search(e.target.value)}
                        onKeyDown={e => {
                            if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
                            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFind(); }
                        }} />
                    <span role="status">{found.total ? `${found.at + 1} / ${found.total}` : find ? '0 / 0' : ''}</span>
                    <button type="button" aria-label="Previous match" title="Previous (Shift+Enter)" disabled={!found.total} onClick={() => step(-1)}><Icon name="arrowUp" size={13} /></button>
                    <button type="button" aria-label="Next match" title="Next (Enter)" disabled={!found.total} onClick={() => step(1)}><Icon name="arrowDown" size={13} /></button>
                    <button type="button" aria-label="Close find" title="Close (Escape)" onClick={closeFind}><Icon name="close" size={13} /></button>
                </div>
            ) : null}
            {menu && screenRef.current ? (
                <Popover key={`${menu.x},${menu.y}`} anchor={screenRef.current} point={menu} label="Terminal menu" onClose={() => setMenu(null)}>
                    {menu.selected ? <button type="button" onClick={pick(() => void s.copy(menu.selected))}><Icon name="copy" /> Copy selection</button> : null}
                    <button type="button" disabled={!s.live} onClick={pick(() => void s.pasteClipboard())}><Icon name="paste" /> Paste</button>
                    <button type="button" onClick={pick(() => void s.copyAll())}><Icon name="text" /> Copy all output</button>
                    <button type="button" onClick={pick(() => s.clear())}><Icon name="trash" /> Clear</button>
                </Popover>
            ) : null}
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
                    <button type="button" className="app-primary-button" style={{ padding: '3px 10px', fontSize: 12 }} onClick={onReconnect}><Icon name="refresh" /> Reconnect</button>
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
            <div className="rmt-command"><div className="rmt-h rmt-mono"><Icon name="terminal" /> Command preview</div><pre className="rmt-pre rmt-mono" aria-label="Command preview">{text}</pre></div>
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

type ReconnectFn = (s: TermSession, creds?: SshCreds) => void;

/** Auth + TOFU host-key prompts shared by Terminal and File Manager tabs. */
function SessionModals({ s, onReconnect }: { s: TermSession; onReconnect: ReconnectFn }) {
    return (
        <>
            {s.status === 'auth' && s.hostKey ? (
                <HostKeyModal key={`${s.key}-${s.hostKey.kind}-${s.hostKey.fingerprint}`} s={s} onCancel={() => s.cancelAuth()} onTrust={() => s.trustHostKey()} />
            ) : null}
            {s.status === 'auth' && s.auth ? (
                <SshAuthModal key={`${s.key}-${s.auth.kind}-${s.message}`} s={s} onCancel={() => s.cancelAuth()} onSubmit={creds => onReconnect(s, creds)} />
            ) : null}
        </>
    );
}

type PopoverState = { key: string; anchor: HTMLButtonElement } | null;

/** Anchored top-layer menu: closes on outside press / focus, Escape, resize, or a scroll that would move its anchor. */
function Popover({ anchor, point, label, className, onClose, children }: { anchor: HTMLElement; point?: { x: number; y: number }; label: string; className?: string; onClose: () => void; children: ReactNode }) {
    const ref = useRef<HTMLDivElement>(null);
    const closeRef = useRef(onClose);
    closeRef.current = onClose;
    useLayoutEffect(() => {
        const panel = ref.current;
        if (!panel) return undefined;
        // The browser top layer escapes both the tree scrollport and the sticky panel.
        const at = anchor.getBoundingClientRect();
        panel.showPopover();
        const left = Math.max(8, Math.min(point ? point.x : at.right - panel.offsetWidth, window.innerWidth - panel.offsetWidth - 8));
        const below = point ? point.y : at.bottom + 5;
        const top = below + panel.offsetHeight <= window.innerHeight - 8 ? below : (point ? point.y : at.top - 5) - panel.offsetHeight;
        panel.style.left = left + 'px';
        panel.style.top = Math.max(8, top) + 'px';
        panel.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
        const dismiss = (event: Event) => {
            const target = event.target;
            if (target instanceof Node && (panel.contains(target) || (!point && anchor.contains(target)))) return;
            // Terminal output scrolls its own rail constantly; only a scroll that moves the anchor matters.
            if (event.type === 'scroll' && target instanceof Node && !target.contains(anchor)) return;
            closeRef.current();
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault(); event.stopPropagation();
            anchor.focus({ preventScroll: true });
            closeRef.current();
        };
        const listeners = new AbortController();
        const options = { capture: true, signal: listeners.signal };
        window.addEventListener('pointerdown', dismiss, options);
        window.addEventListener('focusin', dismiss, options);
        window.addEventListener('scroll', dismiss, options);
        window.addEventListener('resize', dismiss, options);
        window.addEventListener('keydown', escape, options);
        return () => {
            listeners.abort();
            if (panel.matches(':popover-open')) panel.hidePopover();
        };
    }, [anchor]);
    return <div ref={ref} popover="manual" className={`rmt-hmenu${className ? ` ${className}` : ''}`} role="group" aria-label={label}>{children}</div>;
}

function WorkspaceWelcome({ hosts, restoreCount, onRestore, onDismissRestore, onQuick, onBrowse, onOpenHost, onOpenFiles }: {
    hosts: Host[]; restoreCount: number; onRestore: () => void; onDismissRestore: () => void;
    onQuick: () => void; onBrowse: () => void; onOpenHost: (host: Host) => void; onOpenFiles: (host: Host) => void;
}) {
    const recent = useMemo(() => hosts.filter(h => h.protocol === 'ssh')
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || (Date.parse(b.lastConnectedAt ?? '') || 0) - (Date.parse(a.lastConnectedAt ?? '') || 0)).slice(0, 8), [hosts]);
    return (
        <div className="app-panel rmt-welcome">
            {restoreCount > 0 ? (
                <div className="rmt-pills" role="group" aria-label="Previous sessions" style={{ alignItems: 'center' }}>
                    <span>Restore {restoreCount} previous session{restoreCount === 1 ? '' : 's'}</span>
                    <button type="button" className="app-primary-button" onClick={onRestore}><Icon name="refresh" /> Restore</button>
                    <button type="button" className="app-secondary-button" onClick={onDismissRestore}>Dismiss</button>
                </div>
            ) : null}
            <span className="rmt-pre rmt-mono" style={{ color: '#99f6e4', fontSize: 18, lineHeight: 1 }} aria-hidden="true"><Icon name="terminal" /></span>
            <h2 style={{ margin: 0, fontSize: 19 }}>Start an SSH or SFTP session</h2>
            <p className="rmt-muted">Pick a host in the sidebar: <span className="rmt-mono"><Icon name="terminal" /></span> opens a terminal, <span aria-hidden="true"><Icon name="folder" /></span> opens the file manager. Sessions stay open while you switch views.</p>
            <div className="rmt-pills">
                <button type="button" className="app-primary-button" onClick={onQuick}><Icon name="bolt" /> Quick Connect</button>
                <button type="button" className="app-secondary-button" onClick={onBrowse}>All Hosts</button>
            </div>
            {recent.length > 0 ? (
                <>
                    <p className="rmt-h" style={{ marginTop: 12 }}>Saved SSH hosts</p>
                    <div className="rmt-pills">
                        {recent.map(h => (
                            <span key={h.id} className="rmt-pill rmt-launch" style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                                <button type="button" style={{ background: 'transparent', border: 0, color: 'inherit', padding: 0 }} title={h.hostname} onClick={() => onOpenHost(h)}>{h.icon ? <HostIcon host={h} /> : <Icon name={h.pinned ? 'pin' : 'terminal'} />} {h.name}</button>
                                <button type="button" className="rmt-icon" aria-label={`Files on ${h.name}`} title="Files" onClick={() => onOpenFiles(h)}><Icon name="folder" /></button>
                            </span>
                        ))}
                    </div>
                </>
            ) : null}
        </div>
    );
}

function PasteModal({ text, prod, live, onCancel, onPaste }: { text: string; prod: boolean; live: boolean; onCancel: () => void; onPaste: () => void }) {
    const clean = text.replace(/\x1b/g, '');
    const lines = clean.replace(/(\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/).length;
    const noun = `${lines} line${lines === 1 ? '' : 's'}`;
    const PREVIEW = 20000;
    return (
        <Modal title={`Paste ${noun} into the terminal?`} onClose={onCancel} width={560}>
            {prod ? <Note kind="error"><strong>PRODUCTION host.</strong> Check every line — line breaks can run commands immediately.</Note> : null}
            <pre className="rmt-pre rmt-mono rmt-paste-preview" tabIndex={0} aria-label="Text to be pasted">{clean.slice(0, PREVIEW)}</pre>
            {clean.length > PREVIEW ? <span className="rmt-muted" style={{ fontSize: 12 }}>Preview shows the first {PREVIEW} of {clean.length} characters; all of them will be pasted.</span> : null}
            {/(\r|\n)$/.test(clean) ? <span className="rmt-muted" style={{ fontSize: 12 }}>The text ends with a line break, so the last line may run too.</span> : null}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="app-secondary-button" data-cancel onClick={onCancel}>Cancel</button>
                <button type="button" className="app-primary-button" disabled={!live} onClick={onPaste}>Paste {noun}</button>
            </div>
        </Modal>
    );
}

function TerminalWorkspace({ s, focused, split, onSplit, snippets, onReconnect, onFiles, onDocker, onDuplicate, onAddSnippet, onOsLaunch, onCopyCli }: {
    s: TermSession; focused: boolean; split: boolean; onSplit?: () => void; snippets: Snippet[]; onReconnect: ReconnectFn; onFiles: (s: TermSession) => void; onDocker: (s: TermSession) => void;
    onDuplicate: (host: Host) => void; onAddSnippet: () => void; onOsLaunch: (host: Host) => void; onCopyCli: (host: Host) => void;
}) {
    const active = s;
    const boxRef = useRef<HTMLDivElement>(null);
    const [fs, setFs] = useState(false);
    const [expanded, setExpanded] = useState(false);
    const [runSnippet, setRunSnippet] = useState<Snippet | null>(null);
    const [hasSelection, setHasSelection] = useState(false);
    const prefs = useTermPrefs();
    const sshSnippets = useMemo(() => snippets.filter(sn => sn.protocols.length === 0 || sn.protocols.includes('ssh')), [snippets]);

    useEffect(() => {
        const on = () => setFs(document.fullscreenElement !== null && document.fullscreenElement === boxRef.current);
        document.addEventListener('fullscreenchange', on);
        return () => document.removeEventListener('fullscreenchange', on);
    }, []);
    useEffect(() => {
        const on = () => setHasSelection(!!active.handle?.selection());
        document.addEventListener('selectionchange', on);
        window.addEventListener('mouseup', on);
        return () => { document.removeEventListener('selectionchange', on); window.removeEventListener('mouseup', on); };
    }, [active]);

    const [more, setMore] = useState<HTMLButtonElement | null>(null);
    const [showDims, setShowDims] = useState(false);
    const dims = `${active.term.cols}×${active.term.rows}`;
    const lastDims = useRef(dims);
    useEffect(() => {
        if (lastDims.current === dims) return undefined;
        lastDims.current = dims;
        setShowDims(true);
        const timer = setTimeout(() => setShowDims(false), 1500);
        return () => clearTimeout(timer);
    }, [dims]);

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
    const onShortcut = (e: ReactKeyboardEvent<HTMLDivElement>) => {
        const action = e.getModifierState('AltGraph') ? null : termShortcut(e);
        if (!action) return;
        e.preventDefault(); e.stopPropagation();
        if (action === 'find') active.handle?.openFind(); else setFontSize(prefs.font + (action === 'bigger' ? 1 : -1));
    };
    /* The dialog restores focus as it closes, so hand it back to the terminal on the next frame. */
    const endPaste = (send: boolean) => {
        const text = active.pendingPaste;
        active.pendingPaste = null;
        if (send && text !== null) active.paste(text);
        active.notify();
        requestAnimationFrame(() => active.handle?.focus());
    };
    const ended = active.status === 'exited' || active.status === 'error';

    return (
        <div ref={boxRef} className={`rmt-termbox${expanded ? ' rmt-termbox-exp' : ''}`} onKeyDown={onShortcut}>
            <div className="rmt-tbar" role="toolbar" aria-label="Terminal actions" data-env={active.host.environment === 'prod' ? 'prod' : undefined}>
                <div className="rmt-tbar-id">
                    <span className={`rmt-dot${active.status === 'connecting' || active.status === 'auth' ? ' rmt-pulse' : ''}`} style={{ background: STATUS_COLOR[active.status] }} title={STATUS_LABEL[active.status]} />
                    <span className="rmt-target rmt-mono rmt-truncate" title={`${active.target} · ${STATUS_LABEL[active.status]}`}>{active.target}</span>
                    <span className="rmt-sr">{STATUS_LABEL[active.status]}</span>
                    {active.host.environment === 'prod' ? <span className="rmt-badge rmt-tone" style={tone(ENV_COLOR.prod!)}>PROD</span> : null}
                    <span className="rmt-dims rmt-muted rmt-mono" data-on={showDims} aria-hidden="true">{dims}</span>
                    {active.notice ? <span className="rmt-muted rmt-truncate" role="status" style={{ fontSize: 12 }}>{active.notice}</span> : null}
                </div>
                <div className="rmt-tbar-acts">
                    {ended ? <button type="button" className="app-primary-button" onClick={() => onReconnect(active)}><Icon name="refresh" /> Reconnect</button> : null}
                    <button type="button" className="app-secondary-button" aria-label="Files" title="Open the SFTP file manager (reuses this connection when it is live)" onClick={() => onFiles(active)}><Icon name="folder" /> <span className="rmt-tlabel">Files</span></button>
                    <button type="button" className="app-secondary-button" aria-label="Docker" title="Open Docker containers for this host" onClick={() => onDocker(active)}><Icon name="docker" /> <span className="rmt-tlabel">Docker</span></button>
                    {sshSnippets.length > 0 ? (
                        <select className="app-input" aria-label="Send snippet" value="" disabled={!active.live}
                            onChange={e => {
                                const sn = sshSnippets.find(x => x.id === e.target.value);
                                if (!sn) return;
                                if (sn.variables.length > 0) setRunSnippet(sn); else sendText(sn.command, true);
                            }}>
                            <option value="">Snippet…</option>
                            {sshSnippets.map(sn => <option key={sn.id} value={sn.id}>{sn.category} · {sn.name}{sn.variables.length ? ' …' : ''}</option>)}
                        </select>
                    ) : null}
                    <button type="button" className="app-secondary-button rmt-ibtn" aria-label="Copy selection" title={hasSelection ? 'Copy selection' : 'Copy selection — nothing selected (Copy all output is in More)'} disabled={!hasSelection} onMouseDown={e => e.preventDefault()} onClick={() => void active.copy()}><Icon name="copy" /></button>
                    <button type="button" className="app-secondary-button rmt-ibtn" aria-label="Paste" title="Paste. Ctrl+Shift+V" disabled={!active.live} onClick={() => void active.pasteClipboard()}><Icon name="paste" /></button>
                    <button type="button" className="app-secondary-button rmt-ibtn" aria-label={fs || expanded ? 'Exit fullscreen' : 'Fullscreen'} title={fs || expanded ? 'Exit fullscreen' : 'Fullscreen'} onClick={toggleFs}><Icon name={fs || expanded ? 'shrink' : 'expand'} /></button>
                    <button type="button" className="app-secondary-button rmt-ibtn" aria-label="More terminal actions" title="More" aria-expanded={more !== null} onClick={e => setMore(more ? null : e.currentTarget)}><Icon name="more" /></button>
                </div>
                {more ? (
                    <Popover anchor={more} label="More terminal actions" onClose={() => setMore(null)}>
                        <button type="button" title="Ctrl+Shift+F" onClick={() => { setMore(null); active.handle?.openFind(); }}><Icon name="preview" /> Find</button>
                        <button type="button" onClick={() => { setMore(null); void active.copyAll(); }}><Icon name="copy" /> Copy all</button>
                        <button type="button" onClick={() => { setMore(null); active.saveOutput(); active.handle?.focus(); }}><Icon name="download" /> Save output</button>
                        <div className="rmt-seg" role="group" aria-label="Font size">
                            <span>Font</span>
                            <button type="button" aria-label="Smaller font" title="Ctrl+Shift+-" disabled={prefs.font <= FONT_MIN} onClick={() => setFontSize(prefs.font - 1)}>A−</button>
                            <span aria-live="polite">{prefs.font}px</span>
                            <button type="button" aria-label="Larger font" title="Ctrl+Shift+=" disabled={prefs.font >= FONT_MAX} onClick={() => setFontSize(prefs.font + 1)}>A+</button>
                        </div>
                        <div className="rmt-seg" role="group" aria-label="Scrollback lines">
                            <span>History</span>
                            {SCROLLBACK_CHOICES.map(n => <button key={n} type="button" aria-pressed={prefs.scrollback === n} title={`${n} lines of scrollback`} onClick={() => active.setScrollback(n)}>{n / 1000}k</button>)}
                        </div>
                        {onSplit ? <button type="button" onClick={() => { setMore(null); onSplit(); }}><Icon name="split" /> {split ? 'Close split' : 'Split view'}</button> : null}
                        <button type="button" onClick={() => { setMore(null); onDuplicate(active.host); }}><Icon name="plus" /> Duplicate</button>
                        <button type="button" onClick={() => { setMore(null); active.clear(); active.handle?.focus(); }}><Icon name="trash" /> Clear</button>
                        <button type="button" onClick={() => { setMore(null); onAddSnippet(); }}><Icon name="code" /> Add snippet</button>
                        <button type="button" disabled={active.status === 'connecting'} onClick={() => { setMore(null); onReconnect(active); }}><Icon name="refresh" /> Reconnect</button>
                        <button type="button" className="rmt-danger" disabled={ended} onClick={() => { setMore(null); active.disconnect(); }}><Icon name="close" /> Disconnect</button>
                    </Popover>
                ) : null}
            </div>

            <TermView key={active.key} s={active} autoFocus={focused} onOs={() => onOsLaunch(active.host)} onCopyCli={() => onCopyCli(active.host)} onReconnect={() => onReconnect(active)} />

            {active.pendingPaste !== null ? <PasteModal text={active.pendingPaste} prod={active.host.environment === 'prod'} live={active.live} onCancel={() => endPaste(false)} onPaste={() => endPaste(true)} /> : null}
            {runSnippet ? <SnippetRunModal snippet={runSnippet} onClose={() => setRunSnippet(null)} onSend={(text, enter) => { setRunSnippet(null); sendText(text, enter); }} /> : null}
        </div>
    );
}

/* -------------------------------------------------------------------------- */
/* In-browser SFTP file manager                                               */
/* -------------------------------------------------------------------------- */

type FsEntry = { name: string; path: string; kind: 'dir' | 'file' | 'symlink' | 'other'; size: number; mtime?: number | string | null; mode?: number; permissions?: string };
type FsList = { path: string; parentPath: string | null; entries: FsEntry[]; truncated?: boolean };
type FmDialog = { kind: 'mkdir' } | { kind: 'rename'; entry: FsEntry } | { kind: 'delete'; entry: FsEntry } | { kind: 'extract'; entry: FsEntry } | { kind: 'delete-selected' };

type SortBy = 'name' | 'mtime' | 'size' | 'type';
type SortDir = 'asc' | 'desc';
const extension = (name: string) => name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
const fileType = (entry: FsEntry) => entry.kind === 'file' ? extension(entry.name) || 'file' : entry.kind;
const naturalCompare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
function compareEntries(a: FsEntry, b: FsEntry, by: SortBy, dir: SortDir) {
    const folders = Number(b.kind === 'dir') - Number(a.kind === 'dir');
    if (folders) return folders;
    const difference = by === 'mtime' ? (modifiedMs(a.mtime) || 0) - (modifiedMs(b.mtime) || 0)
        : by === 'size' ? a.size - b.size
        : by === 'type' ? naturalCompare(fileType(a), fileType(b)) : 0;
    return (dir === 'asc' ? 1 : -1) * (difference || naturalCompare(a.name, b.name));
}

const mediaTypes = new Map(Object.entries({
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
    mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', ogg: 'video/ogg', mov: 'video/quicktime',
}));
function mediaPreviewKind(name: string): { kind: 'image' | 'video'; mime: string } | null {
    const mime = mediaTypes.get(extension(name));
    return mime ? { kind: mime.startsWith('image/') ? 'image' : 'video', mime } : null;
}
const canPreview = (entry: FsEntry) => entry.kind === 'file' && !!mediaPreviewKind(entry.name);
const isArchive = (entry: FsEntry) =>
    entry.kind === 'file' &&
    /\.(zip|tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz|7z)$/i.test(entry.name);
const archiveBaseName = (name: string) => name.replace(/\.(tar\.gz|tar\.bz2|tar\.xz|tgz|tbz2|txz|zip|tar|7z)$/i, '') || name;
const PREVIEW_MAX = 50 * 1024 * 1024;
const previewErrors: Record<number, string> = {
    413: 'This file exceeds the 50 MiB transfer limit and cannot be previewed.',
    410: 'The SFTP session has expired. Close the preview and reconnect.',
    404: 'The file was not found. Refresh the folder and try again.',
    429: 'Too many active transfers. Try again shortly.',
};

const EDIT_MAX = 512 * 1024;
const UPLOAD_MAX = 25 * 1024 * 1024;
const ENTRY_MIME = 'application/x-rmt-entries';

class SftpError extends Error {
    constructor(readonly status: number, readonly code: string) { super(code); }
}
const SFTP_ERROR: Record<string, string> = {
    binary_file: 'This is a binary file. Use Download to save a copy.',
    not_a_file: 'This path does not point to a file.', transfer_limit: 'Too many active transfers. Try again shortly.',
    unsupported_archive: 'This archive format cannot be extracted on the remote server.',
    extractor_missing: 'The remote server has no extractor available for this archive format.',
    extract_failed: 'The archive could not be extracted on the remote server.',
    destination_not_directory: 'The extraction destination is not a folder.',
    exec_unsupported: 'The remote server does not allow running extractors over SSH.',
    invalid_move: 'That move is not allowed — the destination is inside the item or is the item itself.',
    sftp_unsupported: 'This host does not support SFTP.', sftp_unavailable: 'SFTP is unavailable. Try reconnecting.',
    sftp_timeout: 'The file operation timed out.', sftp_failed: 'The server could not complete the file operation.',
    not_found: 'That path was not found on the server.', no_such_file: 'That path was not found on the server.',
    permission_denied: 'Permission denied on the remote server.', file_too_large: 'That file is too large for this operation.',
    payload_too_large: 'That file is larger than the 25 MB upload limit.', not_text: 'That file does not look like text and cannot be edited here.',
    already_exists: 'An item with that name already exists.', not_a_directory: 'That path is not a folder.', is_a_directory: 'That path is a folder.',
    directory_not_empty: 'The folder is not empty.', invalid_path: 'That path is not valid.',
};
const isGone = (e: unknown) => e instanceof SftpError && (e.status === 410 || /^session/.test(e.code));
/** The server answers 404 not_found for both an unknown session and a missing path. */
const isMissing = (e: unknown) => e instanceof SftpError && e.status === 404 && e.code === 'not_found';
const describeFs = (e: unknown): string => {
    if (!(e instanceof SftpError)) return 'Could not reach the server. Check your connection and try again.';
    if (e.status === 404 && (e.code === 'unavailable' || e.code === '')) return 'The SFTP file manager is not available on this server yet.';
    if (e.status === 403 && e.code === 'forbidden') return 'Technician or Administrator permission is required for file transfers.';
    return SFTP_ERROR[e.code] ?? ERROR_TEXT[e.code] ?? `Operation failed (${e.code || `HTTP ${e.status}`}).`;
};

const sftpCall = async (sid: string, op: string, query: Record<string, string>, init?: RequestInit): Promise<Response> => {
    const qs = new URLSearchParams(query).toString();
    const res = await fetch(`${SSH_API}/${encodeURIComponent(sid)}/sftp/${op}${qs ? `?${qs}` : ''}`, {
        credentials: 'same-origin', cache: 'no-store', ...init, headers: { accept: 'application/json', ...init?.headers },
    });
    if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: unknown } | null;
        throw new SftpError(res.status, typeof body?.error === 'string' ? body.error : '');
    }
    return res;
};
const sftpPost = (sid: string, op: string, body: unknown) =>
    sftpCall(sid, op, {}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const fmtSize = (n: number): string => {
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
    return `${(n / 1073741824).toFixed(1)} GB`;
};
const modifiedMs = (m: FsEntry['mtime']) => typeof m === 'number' ? (m < 1e11 ? m * 1000 : m) : Date.parse(m ?? '');
const fmtTime = (m: FsEntry['mtime']): string => {
    const ms = modifiedMs(m);
    return Number.isFinite(ms) ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';
};
const permsOf = (e: FsEntry): string => {
    if (typeof e.permissions === 'string' && e.permissions) return e.permissions;
    if (typeof e.mode === 'number') { const m = e.mode & 0o777; return [...'rwxrwxrwx'].map((c, i) => (m & (1 << (8 - i)) ? c : '-')).join(''); }
    return '—';
};
const joinPath = (dir: string, name: string) => `${dir.replace(/\/+$/, '')}/${name}`;
const parentOf = (path: string) => { const i = path.replace(/\/+$/, '').lastIndexOf('/'); return i <= 0 ? '/' : path.slice(0, i); };
const crumbsOf = (path: string) => {
    const out = [{ label: '/', path: '/' }];
    let acc = '';
    for (const part of path.split('/').filter(Boolean)) { acc += `/${part}`; out.push({ label: part, path: acc }); }
    return out;
};
const bookmarkKey = (hostId: string) => `rmt_fm_bookmarks_v1:${hostId}`;
const canonicalBookmarkPath = (value: string) => {
    const parts: string[] = [];
    for (const part of value.trim().split('/')) {
        if (!part || part === '.') continue;
        if (part === '..') parts.pop(); else parts.push(part);
    }
    return `/${parts.join('/')}`;
};
const readBookmarks = (hostId: string): string[] => {
    try {
        const raw = localStorage.getItem(bookmarkKey(hostId));
        if (!raw) return [];
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const seen = new Set<string>();
        const out: string[] = [];
        for (const item of parsed) {
            if (typeof item !== 'string' || !item.trim()) continue;
            const path = canonicalBookmarkPath(item);
            if (!seen.has(path)) { seen.add(path); out.push(path); }
        }
        return out;
    } catch { return []; }
};
const writeBookmarks = (hostId: string, paths: string[]) => {
    const unique = [...new Set(paths.filter(path => path.trim()).map(canonicalBookmarkPath))];
    try { localStorage.setItem(bookmarkKey(hostId), JSON.stringify(unique)); } catch { /* Storage is optional. */ }
    try { window.dispatchEvent(new CustomEvent('rmt-bookmarks-changed', { detail: { hostId } })); } catch { /* Event is optional. */ }
};
const iconPaths = {
    arrowUp: 'M12 20V4m-7 7 7-7 7 7',
    arrowDown: 'M12 4v16m-7-7 7 7 7-7',
    video: 'M4 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z M16 10l6-4v12l-6-4',
    preview: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    folder: 'M3 5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z M3 10h18',
    newFolder: 'M3 5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v11H3Z M12 11v5m-2.5-2.5h5',
    link: 'M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2 M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2',
    file: 'M5 2h9l5 5v15H5Z M14 2v6h5',
    code: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
    text: 'M5 2h9l5 5v15H5Z M14 2v6h5M9 12h6m-6 4h5',
    image: 'M3 3h18v18H3Z M3 18l5-5 4 4 5-6 4 4 M10 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
    archive: 'M3 4h18v5H3Z M5 9v11h14V9 M10 13h4',
    extract: 'M3 4h18v5H3Z M5 9v11h14V9 M12 11v6m-2.5-2.5L12 17l2.5-2.5',
    terminal: 'm4 6 6 6-6 6m9 0h7',
    pin: 'M8 3h8l-1 8 4 4H5l4-4Z M12 15v7',
    bolt: 'M14 2 4 14h7l-1 8 10-12h-7Z',
    up: 'M12 20V4m-7 7 7-7 7 7',
    home: 'M3 10 12 3l9 7v11h-6v-7H9v7H3Z',
    refresh: 'M21 4v6h-6M3 20v-6h6M21 10a9 9 0 0 0-17-2m-1 6a9 9 0 0 0 17 2',
    upload: 'M12 16V3m-5 5 5-5 5 5M3 15v6h18v-6',
    download: 'M12 3v13m-5-5 5 5 5-5M3 15v6h18v-6',
    edit: 'm4 16 13-13 4 4-13 13-5 1Z M14 6l4 4',
    close: 'M6 6l12 12M6 18 18 6',
    copy: 'M9 9h12v12H9Z M5 15H3V3h12v2',
    trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
    more: 'M5 12h.4M12 12h.4M19 12h.4',
    grid: 'M3 3h7v7H3ZM14 3h7v7h-7ZM3 14h7v7H3ZM14 14h7v7h-7Z',
    list: 'M4 5h.5M4 12h.5M4 19h.5M9 5h12M9 12h12M9 19h12',
    sidebar: 'M3 4h18v16H3ZM9 4v16',
    split: 'M3 4h18v16H3ZM12 4v16',
    paste: 'M9 4H5v17h14V4h-4 M9 2h6v4H9Z M9 12h6m-6 4h6',
    expand: 'M8 3H3v5m13-5h5v5M8 21H3v-5m13 5h5v-5',
    shrink: 'M3 8h5V3m13 5h-5V3M3 16h5v5m13-5h-5v5',
    filter: 'M3 5h18l-7 8v6l-4 2v-8Z',
    right: 'm9 6 6 6-6 6', down: 'm6 9 6 6 6-6', chevronDown: 'm6 9 6 6 6-6',
    star: 'M12 3l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 3.8 1-6.1L3.2 9.4l6.1-.9Z',
    starFilled: 'M12 3l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 3.8 1-6.1L3.2 9.4l6.1-.9Z',
    plus: 'M12 5v14M5 12h14',
    docker: 'M3 5h18v14H3Z M7 8v8 M12 8v8 M17 8v8',
    server: 'M3 4h18v7H3Z M3 13h18v7H3Z M7 7.5h.5M7 16.5h.5M12 7.5h5M12 16.5h5',
    database: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3Z M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6 M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
    cloud: 'M7 19h10a4.5 4.5 0 0 0 .5-9 6 6 0 0 0-11.5-1.5A5.3 5.3 0 0 0 7 19Z',
    desktop: 'M3 4h18v12H3Z M9 21h6 M12 16v5',
    cpu: 'M6 6h12v12H6Z M10 10h4v4h-4Z M9 2v4m6-4v4M9 18v4m6-4v4M2 9h4m-4 6h4m12-6h4m-4 6h4',
    network: 'M9 3h6v5H9Z M3 16h6v5H3Z M15 16h6v5h-6Z M12 8v4 M6 16v-4h12v4',
    shield: 'M12 3 4 6v5c0 5 3.4 8.5 8 10 4.6-1.5 8-5 8-10V6Z',
    globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z M3 12h18 M12 3c2.5 2.5 3.8 5.5 3.8 9s-1.3 6.5-3.8 9c-2.5-2.5-3.8-5.5-3.8-9S9.5 5.5 12 3Z',
    box: 'M12 3 3 7.5v9L12 21l9-4.5v-9Z M3 7.5l9 4.5 9-4.5 M12 12v9',
    play: 'M7 4l13 8-13 8Z',
    stop: 'M5 5h14v14H5Z',
    restart: 'M3 12a9 9 0 1 1 3 6.7 M3 5v7h7',
};
type IconName = keyof typeof iconPaths;
function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
    return <svg className="rmt-svg" aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d={iconPaths[name]} fill={name === 'starFilled' ? 'currentColor' : undefined} />
    </svg>;
}

const HOST_ICONS: readonly (readonly [IconName, string])[] = [
    ['server', 'Server'], ['terminal', 'Linux / shell'], ['docker', 'Containers'], ['database', 'Database'], ['cloud', 'Cloud / VPS'], ['desktop', 'Workstation / RDP'],
    ['cpu', 'GPU / compute / AI'], ['network', 'Router / switch / network'], ['shield', 'Firewall / security'], ['globe', 'Web / public'], ['home', 'Homelab / NAS'], ['box', 'VM / Proxmox'],
];
/** The host's chosen icon; unset or unknown values fall back to a subdued server. */
function HostIcon({ host, size = 16 }: { host: Host; size?: number }) {
    const chosen = HOST_ICONS.find(([id]) => id === host.icon);
    return <span className="rmt-hicon" data-default={!chosen} title={chosen?.[1]}><Icon name={chosen?.[0] ?? 'server'} size={size} /></span>;
}

function EntryIcon({ entry, size }: { entry: FsEntry; size: number }) {
    let name: IconName = 'file';
    if (entry.kind === 'dir') name = 'folder';
    else if (entry.kind === 'symlink') name = 'link';
    else if (/\.(js|jsx|ts|tsx|py|rb|go|rs|sh|ps1|php|java|c|cpp|css|html|xml|sql|json|ya?ml|toml|ini|env|conf|config)$/i.test(entry.name)) name = 'code';
    else if (/\.(txt|log|md|csv|pdf|docx?|rtf)$/i.test(entry.name)) name = 'text';
    else if (/\.svg$/i.test(entry.name)) name = 'code';
    else if (/\.(zip|tar|gz|tgz|xz|bz2|7z|rar|zst)$/i.test(entry.name)) name = 'archive';
    else name = mediaPreviewKind(entry.name)?.kind ?? 'file';
    return <span className="rmt-entry-icon" data-type={name}><Icon name={name} size={size} /></span>;
}

function NamePrompt({ title, label, initial, confirm, onSubmit, onClose }: {
    title: string; label: string; initial: string; confirm: string; onSubmit: (name: string) => Promise<void>; onClose: () => void;
}) {
    const [value, setValue] = useState(initial);
    const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
    const name = value.trim();
    const valid = name !== '' && name !== '.' && name !== '..' && !name.includes('/');
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (!valid || busy) return;
        setBusy(true); setError('');
        try { await onSubmit(name); } catch (e) { setError(describeFs(e)); setBusy(false); }
    };
    return (
        <Modal title={title} onClose={() => { if (!busy) onClose(); }} width={420}>
            <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {error ? <Note kind="error">{error}</Note> : null}
                <Field label={label}>
                    <input className="app-input rmt-mono" disabled={busy} value={value} maxLength={255} spellCheck={false} autoComplete="off" onFocus={e => e.currentTarget.select()} onChange={e => setValue(e.target.value)} />
                </Field>
                {value && !valid ? <span className="rmt-muted" style={{ fontSize: 12 }}>Names cannot be empty, “.”, “..”, or contain “/”.</span> : null}
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" className="app-secondary-button" disabled={busy} onClick={onClose}>Cancel</button>
                    <button type="submit" className="app-primary-button" disabled={!valid || busy}>{busy ? 'Working…' : confirm}</button>
                </div>
            </form>
        </Modal>
    );
}

function EditorModal({ file, onSave, onClose }: {
    file: { path: string; name: string; content: string }; onSave: (content: string) => Promise<void>; onClose: () => void;
}) {
    const [content, setContent] = useState(file.content);
    const [saved, setSaved] = useState(file.content);
    const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [confirmClose, setConfirmClose] = useState(false);
    const dirty = content !== saved;
    // Textareas normalize newlines. Preserve CRLF when editing a Windows text file.
    const output = file.content.includes('\r\n') ? content.replace(/\r?\n/g, '\r\n') : content;
    const bytes = new TextEncoder().encode(output).length;
    const save = async () => {
        if (busy || !dirty || bytes > EDIT_MAX) return;
        setBusy(true); setError('');
        try { await onSave(output); setSaved(content); setConfirmClose(false); } catch (e) { setError(describeFs(e)); } finally { setBusy(false); }
    };
    const requestClose = () => { if (busy) return; if (dirty) { setConfirmClose(true); return; } onClose(); };
    return (
        <Modal title={`Edit ${file.name}`} onClose={requestClose} width={920}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
                onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void save(); } }}>
                <div className="rmt-between">
                    <span className="rmt-mono rmt-muted rmt-truncate" style={{ flex: '1 1 200px' }} title={file.path}>{file.path}</span>
                    <span className="rmt-mono rmt-muted">{fmtSize(bytes)} · {bytes} bytes</span>
                    <span className="rmt-edit-state" data-dirty={dirty} role="status">{dirty ? '● Unsaved changes' : 'Saved'}</span>
                </div>
                {error ? <Note kind="error">{error}</Note> : null}
                {confirmClose && dirty ? (
                    <Note kind="error">
                        <div className="rmt-between">
                            <span>Discard your unsaved changes?</span>
                            <span style={{ display: 'flex', gap: 6 }}>
                                <button type="button" className="app-secondary-button" onClick={() => setConfirmClose(false)}>Keep editing</button>
                                <button type="button" className="app-secondary-button rmt-danger" onClick={onClose}>Discard</button>
                            </span>
                        </div>
                    </Note>
                ) : null}
                <textarea className="app-input rmt-mono rmt-editor" readOnly={busy} aria-label={`Contents of ${file.name}`} value={content} spellCheck={false} wrap="off"
                    onChange={e => { setContent(e.target.value); setConfirmClose(false); }} />
                <div className="rmt-between rmt-editor-foot">
                    <span className="rmt-muted" style={{ fontSize: 12 }}>{bytes > EDIT_MAX ? 'Over the 512 KiB edit limit' : 'Ctrl / ⌘ + S to save'}</span>
                    <div style={{ display: 'flex', gap: 8 }}>
                        <button type="button" className="app-secondary-button" disabled={busy} onClick={requestClose}>Close</button>
                        <button type="button" className="app-primary-button" disabled={busy || !dirty || bytes > EDIT_MAX} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</button>
                    </div>
                </div>
            </div>
        </Modal>
    );
}

type FileMenu = { entry: FsEntry | null; x: number; y: number; anchor: HTMLElement };
type FileAction = { icon: IconName; label: string; run: () => void; disabled?: boolean };

function FileActions({ menu, actions, close }: { menu: FileMenu; actions: FileAction[]; close: () => void }) {
    const ref = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const panel = ref.current!;
        panel.showPopover?.();
        const place = () => {
            panel.style.left = Math.max(8, Math.min(menu.x, window.innerWidth - panel.offsetWidth - 8)) + 'px';
            panel.style.top = Math.max(8, Math.min(menu.y, window.innerHeight - panel.offsetHeight - 8)) + 'px';
        };
        place();
        panel.querySelector('button')?.focus({ preventScroll: true });
        const outside = (e: Event) => { if (!(e.target instanceof Node && panel.contains(e.target))) close(); };
        const escape = (e: KeyboardEvent) => {
            if (e.key === 'Escape') { e.preventDefault(); close(); menu.anchor.focus({ preventScroll: true }); }
        };
        window.addEventListener('pointerdown', outside, true);
        window.addEventListener('focusin', outside);
        window.addEventListener('scroll', outside, true);
        window.addEventListener('keydown', escape);
        window.addEventListener('blur', close);
        window.addEventListener('resize', place);
        return () => {
            window.removeEventListener('pointerdown', outside, true);
            window.removeEventListener('focusin', outside);
            window.removeEventListener('scroll', outside, true);
            window.removeEventListener('keydown', escape);
            window.removeEventListener('blur', close);
            window.removeEventListener('resize', place);
            panel.hidePopover?.();
        };
    }, [menu, close]);
    return (
        <div ref={ref} popover="manual" className="rmt-hmenu rmt-file-menu" role="group" aria-label={menu.entry?.name ?? 'Folder actions'}
            onContextMenu={e => e.preventDefault()} onKeyDown={e => {
                if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
                e.preventDefault();
                const buttons = Array.from(e.currentTarget.querySelectorAll('button'));
                const index = buttons.indexOf(e.target as HTMLButtonElement);
                buttons[(index + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
            }}>
            {actions.map(action => <button type="button" key={action.label} className={action.icon === 'trash' ? 'rmt-danger' : ''}
                disabled={action.disabled}
                onClick={() => { close(); menu.anchor.focus({ preventScroll: true }); action.run(); }}>
                <Icon name={action.icon} /> {action.label}
            </button>)}
        </div>
    );
}

function MediaPreviewModal({ sid, gallery, index, onNavigate, onClose, onDownload }: {
    sid: string; gallery: FsEntry[]; index: number; onNavigate: (path: string) => void;
    onClose: () => void; onDownload: (entry: FsEntry) => void;
}) {
    const entry = gallery[index];
    const move = useCallback((delta: number) => {
        onNavigate(gallery[(index + delta + gallery.length) % gallery.length].path);
    }, [gallery, index, onNavigate]);
    useEffect(() => {
        if (gallery.length < 2) return;
        const navigate = (e: KeyboardEvent) => {
            if (e.altKey || e.ctrlKey || e.metaKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
            e.preventDefault();
            move(e.key === 'ArrowLeft' ? -1 : 1);
        };
        window.addEventListener('keydown', navigate, true);
        return () => window.removeEventListener('keydown', navigate, true);
    }, [gallery.length, move]);

    return <Modal title={entry.name} width={1080} onClose={onClose}>
        <MediaPreview key={entry.path} sid={sid} entry={entry} onDownload={onDownload} />
        <div className="rmt-between">
            <button type="button" className="app-secondary-button" disabled={gallery.length < 2} onClick={() => move(-1)}>Previous</button>
            <span className="rmt-muted" aria-live="polite">{index + 1} / {gallery.length}</span>
            <button type="button" className="app-secondary-button" disabled={gallery.length < 2} onClick={() => move(1)}>Next</button>
        </div>
    </Modal>;
}

// A keyed child owns one transfer and its object URL, leaving gallery controls focused across switches.
function MediaPreview({ sid, entry, onDownload }: { sid: string; entry: FsEntry; onDownload: (entry: FsEntry) => void }) {
    const { kind, mime } = mediaPreviewKind(entry.name)!;
    const [url, setUrl] = useState('');
    const [error, setError] = useState('');
    const [dimensions, setDimensions] = useState('');
    const [zoom, setZoom] = useState(false);
    useEffect(() => {
        if (entry.size > PREVIEW_MAX) { setError(previewErrors[413]); return; }
        const controller = new AbortController();
        let objectUrl: string | undefined;
        const load = async () => {
            try {
                const res = await sftpCall(sid, 'download', { path: entry.path }, {
                    signal: controller.signal, headers: { accept: '*/*' },
                });
                const blob = new Blob([await res.arrayBuffer()], { type: mime });
                if (controller.signal.aborted) return;
                if (blob.size > PREVIEW_MAX) { setError(previewErrors[413]); return; }
                objectUrl = URL.createObjectURL(blob);
                setUrl(objectUrl);
            } catch (e) {
                if (!controller.signal.aborted) setError(e instanceof SftpError ? previewErrors[e.status] ?? describeFs(e) : describeFs(e));
            }
        };
        void load();
        return () => {
            controller.abort();
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [sid, entry.path, entry.size, mime]);

    return <>
        <div className="rmt-between">
            <div style={{ flex: '1 1 220px', minWidth: 0 }}>
                <div className="rmt-mono rmt-truncate" title={entry.path}>{entry.path}</div>
                <span className="rmt-muted">{fmtSize(entry.size)} {kind === 'video' ? <span className="rmt-badge">Video</span> : dimensions}</span>
            </div>
            {kind === 'image' && !error && <div className="rmt-view" role="group" aria-label="Image zoom">
                <button type="button" aria-pressed={!zoom} onClick={() => setZoom(false)}>Fit</button>
                <button type="button" aria-pressed={zoom} onClick={() => setZoom(true)}>100%</button>
            </div>}
            {url ? <a className="app-secondary-button" href={url} download={entry.name}><Icon name="download" /> Download</a>
                : <button type="button" className="app-secondary-button" disabled={entry.size > PREVIEW_MAX}
                    onClick={() => onDownload(entry)}><Icon name="download" /> Download</button>}
        </div>
        <div className="rmt-media-stage" data-image={kind === 'image'}>
            {error ? <p role="alert">{error}</p> : !url ? <p role="status">Loading preview…</p>
                : kind === 'image' ? <img src={url} alt={entry.name} data-zoom={zoom}
                    onLoad={e => setDimensions(`· ${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`)}
                    onError={() => setError('This image could not be displayed. Download it to open locally.')} />
                : <video src={url} controls playsInline preload="metadata" style={{ maxWidth: '100%', maxHeight: '72vh' }}
                    onError={() => setError('This browser could not play the video. The codec may be unsupported. Download it to play locally.')} />}
        </div>
    </>;
}

type MarqueeDrag = {
    pointerId: number; originX: number; originY: number; lastX: number; lastY: number;
    additive: boolean; initial: Set<string>; active: boolean; raf: number;
    scrollEl: HTMLElement; cleanup: () => void;
};

function FileManagerView({ s, focused, onTerminal, onDocker, onReconnect }: { s: TermSession; focused: boolean; onTerminal: (host: Host) => void; onDocker: (host: Host) => void; onReconnect: ReconnectFn }) {
    const sid = s.sessionId;
    const ready = s.status === 'connected' && sid !== null;
    const [data, setData] = useState<FsList | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(''); const [notice, setNotice] = useState('');
    const [filter, setFilter] = useState('');
    const [pathText, setPathText] = useState<string | null>(null);
    const [dialog, setDialog] = useState<FmDialog | null>(null);
    const [editor, setEditor] = useState<{ path: string; name: string; content: string } | null>(null);
    const [dragging, setDragging] = useState(false);
    const [busy, setBusy] = useState('');
    const fileRef = useRef<HTMLInputElement>(null);
    const reqRef = useRef(0);
    const [view, setView] = useState<'list' | 'grid'>(() => {
        try { return localStorage.getItem('rmt_fm_view') === 'grid' ? 'grid' : 'list'; } catch { return 'list'; }
    });
    const changeView = (next: 'list' | 'grid') => {
        setView(next);
        try { localStorage.setItem('rmt_fm_view', next); } catch { /* Storage is optional. */ }
    };
    const [selected, setSelected] = useState<Set<string>>(() => new Set());
    const anchorRef = useRef<string | null>(null);
    const selectAllRef = useRef<HTMLInputElement>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const marqueeRef = useRef<MarqueeDrag | null>(null);
    const suppressNextClearClickRef = useRef(false);
    const suppressTimerRef = useRef(0);
    const [marqueeRect, setMarqueeRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
    const [bookmarks, setBookmarks] = useState<string[]>(() => readBookmarks(s.host.id));
    const [bookmarksOpen, setBookmarksOpen] = useState(false);
    const bookmarksBtnRef = useRef<HTMLButtonElement>(null);
    const bookmarksMenuRef = useRef<HTMLDivElement>(null);
    const dragEntriesRef = useRef<FsEntry[]>([]);
    const dragBlockRef = useRef(false);
    const [dragPaths, setDragPaths] = useState<Set<string>>(() => new Set());
    const [dropTarget, setDropTarget] = useState<string | null>(null);
    const [busyNote, setBusyNote] = useState('');
    const [previewPath, setPreviewPath] = useState<string | null>(null);
    const [sortBy, setSortBy] = useState<SortBy>(() => {
        try {
            const key = localStorage.getItem('rmt_fm_sortBy');
            return key === 'mtime' || key === 'size' || key === 'type' ? key : 'name';
        } catch { return 'name'; }
    });
    const [sortDir, setSortDir] = useState<SortDir>(() => {
        try { return localStorage.getItem('rmt_fm_sortDir') === 'desc' ? 'desc' : 'asc'; } catch { return 'asc'; }
    });
    const changeSort = (key: SortBy) => {
        const dir = key === sortBy ? (sortDir === 'asc' ? 'desc' : 'asc')
            : key === 'mtime' || key === 'size' ? 'desc' : 'asc';
        setSortBy(key);
        setSortDir(dir);
        try {
            localStorage.setItem('rmt_fm_sortBy', key);
            localStorage.setItem('rmt_fm_sortDir', dir);
        } catch { /* Storage is optional. */ }
    };
    const sortArrow = <Icon name={sortDir === 'asc' ? 'arrowUp' : 'arrowDown'} size={14} />;
    const sortHeader = (key: SortBy, label: string, className?: string) => (
        <th className={className} aria-sort={sortBy !== key ? 'none' : sortDir === 'asc' ? 'ascending' : 'descending'}>
            <button type="button" onClick={e => { e.stopPropagation(); changeSort(key); }}>{label}{sortBy === key && sortArrow}</button>
        </th>
    );
    const [menu, setMenu] = useState<FileMenu | null>(null);
    const closeMenu = useCallback(() => setMenu(null), []);
    const locked = !ready || loading || !!busy;
    const clearSelection = useCallback(() => {
        setSelected(prev => prev.size ? new Set() : prev);
        anchorRef.current = null;
    }, []);
    const endMarquee = useCallback((options?: { restore?: boolean; suppressClick?: boolean }) => {
        const drag = marqueeRef.current;
        if (!drag) return;
        marqueeRef.current = null;
        drag.cleanup();
        if (drag.raf) { cancelAnimationFrame(drag.raf); drag.raf = 0; }
        try { if (drag.scrollEl.hasPointerCapture(drag.pointerId)) drag.scrollEl.releasePointerCapture(drag.pointerId); } catch { /* ignore */ }
        setMarqueeRect(null);
        if (options?.restore) setSelected(new Set(drag.initial));
        if (options?.suppressClick && drag.active) {
            suppressNextClearClickRef.current = true;
            window.clearTimeout(suppressTimerRef.current);
            suppressTimerRef.current = window.setTimeout(() => { suppressNextClearClickRef.current = false; }, 150);
        }
    }, []);

    // The parent passes a new callback every render; a ref keeps `load` stable.
    const reconnectRef = useRef(onReconnect);
    reconnectRef.current = onReconnect;
    /** One automatic reconnect until a listing succeeds again, so a failing server cannot cause a loop. */
    const autoReconnectedRef = useRef(false);
    /** True if the failure means the session is dead, in which case it is expired and reconnected. */
    const expired = useCallback(async (e: unknown): Promise<boolean> => {
        let dead = isGone(e);
        if (!dead && sid && isMissing(e)) {
            // Listing the default folder tells a dead session apart from a missing path.
            try { await sftpCall(sid, 'list', {}); } catch (probe) { dead = isGone(probe) || isMissing(probe); }
        }
        if (dead && sid === s.sessionId) {
            s.expire();
            if (!autoReconnectedRef.current) { autoReconnectedRef.current = true; reconnectRef.current(s); }
        }
        return dead;
    }, [s, sid]);
    const guard = useCallback(async <T,>(work: () => Promise<T>): Promise<T> => {
        try { return await work(); } catch (e) { if (sid === s.sessionId) await expired(e); throw e; }
    }, [s, sid, expired]);
    const fail = useCallback((e: unknown) => {
        if (sid !== s.sessionId) return;
        void expired(e).then(dead => { if (!dead && sid === s.sessionId) setError(describeFs(e)); });
    }, [s, sid, expired]);

    const load = useCallback(async (path?: string, options?: { clearSelection?: boolean }) => {
        if (!sid || sid !== s.sessionId) return;
        const id = ++reqRef.current;
        setLoading(true); setError(''); setMenu(null); setDragging(false);
        try {
            const res = await sftpCall(sid, 'list', path ? { path } : {});
            const list = await res.json() as FsList;
            if (id !== reqRef.current) return;
            const entriesList = Array.isArray(list.entries) ? list.entries : [];
            setData({ ...list, entries: entriesList });
            if (s.fmPath !== list.path) {
                setFilter('');
                setSelected(new Set()); anchorRef.current = null;
            } else if (options?.clearSelection) {
                setSelected(new Set()); anchorRef.current = null;
            } else {
                const present = new Set(entriesList.map(entry => entry.path));
                if (anchorRef.current && !present.has(anchorRef.current)) anchorRef.current = null;
                setSelected(old => {
                    if (!old.size) return old;
                    const next = new Set([...old].filter(p => present.has(p)));
                    return next.size === old.size ? old : next;
                });
            }
            s.fmPath = list.path;
            if (!path && !s.fmHome) s.fmHome = list.path;
            setPathText(null);
            autoReconnectedRef.current = false;
        } catch (e) {
            if (id !== reqRef.current || await expired(e) || id !== reqRef.current || sid !== s.sessionId) return;
            if (path && path === s.fmPath && isMissing(e)) {
                s.fmPath = '';
                setNotice(`${path} no longer exists. Opened the home folder.`);
                void load();
                return;
            }
            setError(describeFs(e));
        } finally { if (id === reqRef.current) setLoading(false); }
    }, [sid, s, expired]);

    useEffect(() => {
        setPreviewPath(null);
        setSelected(new Set()); anchorRef.current = null;
        dragEntriesRef.current = []; setDragPaths(new Set()); setDropTarget(null); setBusyNote('');
        if (ready) void load(s.fmPath || undefined, { clearSelection: true }); else { setData(null); setMenu(null); setDialog(null); setLoading(false); setDragging(false); }
        return () => { reqRef.current++; };
    }, [ready, sid, load, s]);
    useEffect(() => { if (!notice) return undefined; const t = setTimeout(() => setNotice(''), 3500); return () => clearTimeout(t); }, [notice]);
    useEffect(() => {
        const sync = () => setBookmarks(readBookmarks(s.host.id));
        sync();
        const onStorage = (event: StorageEvent) => { if (event.key === bookmarkKey(s.host.id)) sync(); };
        window.addEventListener('rmt-bookmarks-changed', sync);
        window.addEventListener('storage', onStorage);
        return () => {
            window.removeEventListener('rmt-bookmarks-changed', sync);
            window.removeEventListener('storage', onStorage);
        };
    }, [s.host.id]);
    useLayoutEffect(() => {
        const panel = bookmarksMenuRef.current;
        const anchor = bookmarksBtnRef.current;
        if (!bookmarksOpen || !panel || !anchor) return undefined;
        panel.showPopover();
        const place = () => {
            const rect = anchor.getBoundingClientRect();
            const left = Math.max(8, Math.min(rect.right - panel.offsetWidth, window.innerWidth - panel.offsetWidth - 8));
            const below = rect.bottom + 5;
            const top = below + panel.offsetHeight <= window.innerHeight - 8 ? below : rect.top - panel.offsetHeight - 5;
            panel.style.left = left + 'px';
            panel.style.top = Math.max(8, top) + 'px';
        };
        place();
        panel.querySelector('button')?.focus({ preventScroll: true });
        const dismiss = (event: Event) => {
            if (event.target instanceof Node && (panel.contains(event.target) || anchor.contains(event.target))) return;
            setBookmarksOpen(false);
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            anchor.focus({ preventScroll: true });
            setBookmarksOpen(false);
        };
        const listeners = new AbortController();
        const options = { capture: true, signal: listeners.signal };
        window.addEventListener('pointerdown', dismiss, options);
        window.addEventListener('focusin', dismiss, options);
        window.addEventListener('scroll', dismiss, options);
        window.addEventListener('resize', place, options);
        window.addEventListener('keydown', escape, options);
        return () => {
            listeners.abort();
            if (panel.matches(':popover-open')) panel.hidePopover();
        };
    }, [bookmarksOpen]);

    const entries = useMemo(() => {
        const needle = filter.trim().toLowerCase();
        return (data?.entries ?? [])
            .filter(e => !needle || e.name.toLowerCase().includes(needle))
            .sort((a, b) => compareEntries(a, b, sortBy, sortDir));
    }, [data, filter, sortBy, sortDir]);
    const selectedEntries = useMemo(() => entries.filter(e => selected.has(e.path)), [entries, selected]);
    const allSelected = entries.length > 0 && entries.every(e => selected.has(e.path));
    const someSelected = entries.some(e => selected.has(e.path));
    const regularFileCount = selectedEntries.filter(e => e.kind === 'file').length;
    useEffect(() => { if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected && !allSelected; }, [someSelected, allSelected]);
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.defaultPrevented || !focused) return;
            const overlay = !!dialog || !!editor || previewPath !== null || !!menu || !!document.querySelector('dialog[open], .rmt-hmenu:popover-open');
            if (overlay) return;
            const target = e.target as HTMLElement | null;
            const isTextInput = target?.tagName === 'INPUT' && (target as HTMLInputElement).type !== 'checkbox';
            const typing = !!target && (isTextInput || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
            if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'a') {
                if (typing) return;
                e.preventDefault();
                if (locked) return;
                setSelected(new Set(entries.map(x => x.path)));
                anchorRef.current = entries[0]?.path ?? null;
                return;
            }
            if (e.key === 'Escape') {
                if (selected.size === 0 && anchorRef.current === null) return;
                e.preventDefault();
                clearSelection();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [focused, dialog, editor, previewPath, menu, locked, entries, selected.size, clearSelection]);
    const gallery = useMemo(() => entries.filter(canPreview), [entries]);
    const previewIndex = previewPath === null ? -1 : gallery.findIndex(entry => entry.path === previewPath);

    const cwd = data?.path ?? '';
    const cwdBookmark = cwd ? canonicalBookmarkPath(cwd) : '';
    const isBookmarked = !!cwdBookmark && bookmarks.includes(cwdBookmark);
    const toggleBookmark = () => {
        if (!cwdBookmark || locked) return;
        const next = isBookmarked ? bookmarks.filter(path => path !== cwdBookmark) : [...bookmarks, cwdBookmark];
        setBookmarks(next);
        writeBookmarks(s.host.id, next);
    };
    const removeBookmark = (path: string) => {
        const next = bookmarks.filter(item => item !== path);
        setBookmarks(next);
        writeBookmarks(s.host.id, next);
    };
    const crumbsRef = useRef<HTMLElement>(null);
    const editingPath = pathText !== null;
    useLayoutEffect(() => {
        const nav = crumbsRef.current;
        if (nav) nav.scrollLeft = nav.scrollWidth;
    }, [cwd, editingPath]);
    useEffect(() => () => { endMarquee(); }, [cwd, view, endMarquee]);
    useEffect(() => () => { window.clearTimeout(suppressTimerRef.current); }, []);
    const reload = () => void load(cwd || undefined, { clearSelection: true });
    const refresh = () => {
        if (s.status !== 'connected' || error) { setError(''); onReconnect(s); return; }
        reload();
    };

    const upload = async (files: File[]) => {
        if (locked || !sid || !data || files.length === 0) return;
        setBusy('upload'); setError('');
        let done = 0;
        const failures: string[] = [];
        for (const file of files) {
            if (file.size > UPLOAD_MAX) { failures.push(`${file.name} exceeds 25 MB.`); continue; }
            try {
                setNotice(`Uploading ${file.name}…`);
                await sftpCall(sid, 'upload', { path: joinPath(data.path, file.name) }, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file });
                done++;
            } catch (e) {
                if (await expired(e) || sid !== s.sessionId) break;
                failures.push(`${file.name}: ${describeFs(e)}`);
            }
        }
        setBusy('');
        setNotice(done ? `Uploaded ${done} of ${files.length} file${files.length === 1 ? '' : 's'}.` : '');
        if (done) await load(data.path);
        if (failures.length) setError(previous => [previous, failures[0], failures.length > 1 ? `Plus ${failures.length - 1} more failures.` : ''].filter(Boolean).join(' '));
    };
    const downloadEntry = async (entry: FsEntry) => {
        if (!sid) return;
        setBusy(`dl:${entry.path}`); setError('');
        try {
            const res = await sftpCall(sid, 'download', { path: entry.path }, { headers: { accept: '*/*' } });
            saveBlob(await res.blob(), entry.name);
            setNotice(`Downloaded ${entry.name}.`);
        } catch (e) { fail(e); } finally { setBusy(''); }
    };
    const downloadSelected = async () => {
        if (!sid || locked) return;
        const files = selectedEntries.filter(e => e.kind === 'file');
        if (!files.length) return;
        setBusy('download'); setError('');
        let done = 0;
        const failures: string[] = [];
        for (const entry of files) {
            try {
                const res = await sftpCall(sid, 'download', { path: entry.path }, { headers: { accept: '*/*' } });
                saveBlob(await res.blob(), entry.name);
                done++;
            } catch (e) {
                if (await expired(e) || sid !== s.sessionId) break;
                failures.push(`${entry.name}: ${describeFs(e)}`);
            }
        }
        setBusy('');
        if (done) setNotice(`Downloaded ${done} of ${files.length} file${files.length === 1 ? '' : 's'}.`);
        if (failures.length) setError(failures.length > 1 ? `${failures[0]} Plus ${failures.length - 1} more failures.` : failures[0]!);
    };
    const deleteSelected = async () => {
        if (!sid || !data || locked) return;
        const items = selectedEntries;
        if (!items.length) return;
        const dir = data.path;
        setDialog(null); setBusy('delete'); setError('');
        const failed = new Set<string>();
        const failures: string[] = [];
        let done = 0; let gone = false;
        for (let i = 0; i < items.length; i++) {
            const entry = items[i]!;
            try {
                await guard(() => sftpPost(sid, 'delete', { path: entry.path, kind: entry.kind === 'dir' ? 'dir' : 'file' }));
                done++;
            } catch (e) {
                if (isGone(e) || sid !== s.sessionId) {
                    gone = true; fail(e);
                    for (let j = i; j < items.length; j++) failed.add(items[j]!.path);
                    break;
                }
                failed.add(entry.path);
                failures.push(`${entry.name}: ${describeFs(e)}`);
            }
        }
        setBusy('');
        setSelected(failed);
        anchorRef.current = failed.size ? [...failed][0]! : null;
        if (done === items.length) setNotice(`Deleted ${done} item${done === 1 ? '' : 's'}.`);
        else setNotice(`Deleted ${done} of ${items.length} items.${failed.size ? ` ${failed.size} failed.` : ''}`);
        if (!gone) await load(dir);
        if (failures.length) setError(failures.length > 1 ? `${failures[0]} Plus ${failures.length - 1} more failures.` : failures[0]!);
    };
    const extractArchive = async (entry: FsEntry, folderName?: string) => {
        if (!sid || locked) return;
        const destination = folderName !== undefined ? joinPath(cwd, folderName) : undefined;
        setBusy('extract'); setBusyNote(`Extracting ${entry.name}…`); setError('');
        try {
            const body = destination ? { path: entry.path, destination } : { path: entry.path };
            const res = await guard(() => sftpPost(sid, 'extract', body));
            const payload = await res.json().catch(() => null) as { warnings?: unknown; warning?: unknown; destination?: unknown } | null;
            const rawWarnings = payload?.warnings;
            const warnings = Array.isArray(rawWarnings)
                ? rawWarnings.filter(w => w != null).map(w => String(w))
                : typeof rawWarnings === 'string' ? [rawWarnings]
                    : typeof payload?.warning === 'string' ? [payload.warning] : [];
            const destLabel = typeof payload?.destination === 'string' && payload.destination
                ? payload.destination : destination ?? parentOf(entry.path);
            setNotice(`Extracted ${entry.name} to ${destLabel}.${warnings.length ? ` Warnings: ${warnings.join('; ')}` : ''}`);
            await load(cwd || undefined);
        } catch (e) { fail(e); } finally { setBusy(''); setBusyNote(''); }
    };
    const targetIsDirectory = (dest: string): boolean => {
        if (!data) return false;
        const entry = data.entries.find(x => x.path === dest);
        if (entry) return entry.kind === 'dir';
        return dest === data.parentPath || crumbsOf(cwd).some(c => c.path === dest && c.path !== cwd);
    };
    const validMoveItems = (dest: string, items: FsEntry[]): boolean => {
        if (locked || !data || !dest || dest === cwd || items.length === 0) return false;
        if (!targetIsDirectory(dest)) return false;
        return items.every(item => dest !== item.path && !(item.kind === 'dir' && dest.startsWith(item.path + '/')));
    };
    const moveEntries = async (dest: string, items: FsEntry[]) => {
        if (!sid || !data || locked || !validMoveItems(dest, items)) return;
        const dir = data.path;
        setBusy('move'); setError('');
        const failed = new Set<string>();
        const failures: string[] = [];
        let done = 0; let gone = false;
        for (let i = 0; i < items.length; i++) {
            const item = items[i]!;
            try {
                await guard(() => sftpPost(sid, 'rename', { from: item.path, to: joinPath(dest, item.name) }));
                done++;
            } catch (e) {
                if (isGone(e) || sid !== s.sessionId) {
                    gone = true; fail(e);
                    for (let j = i; j < items.length; j++) failed.add(items[j]!.path);
                    break;
                }
                failed.add(item.path);
                failures.push(`${item.name}: ${describeFs(e)}`);
            }
        }
        setBusy('');
        const destName = dest === '/' ? '/' : dest.slice(dest.lastIndexOf('/') + 1) || dest;
        if (done === items.length) setNotice(`Moved ${done} item${done === 1 ? '' : 's'} to ${destName}.`);
        else setNotice(`Moved ${done} of ${items.length} items to ${destName}.${failed.size ? ` ${failed.size} failed.` : ''}`);
        setSelected(failed);
        anchorRef.current = failed.size ? [...failed][0]! : null;
        if (!gone) await load(dir);
        if (failures.length) setError(failures.length > 1 ? `${failures[0]} Plus ${failures.length - 1} more failures.` : failures[0]!);
    };
    const dropTargetProps = (dest: string) => ({
        onDragOver: (e: DragEvent<HTMLElement>) => {
            if (!Array.from(e.dataTransfer.types).includes(ENTRY_MIME) && dragEntriesRef.current.length === 0) return;
            if (!validMoveItems(dest, dragEntriesRef.current)) {
                setDropTarget(prev => prev === dest ? null : prev);
                return;
            }
            e.preventDefault(); e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            setDropTarget(prev => prev === dest ? prev : dest);
        },
        onDragLeave: (e: DragEvent<HTMLElement>) => {
            if (!Array.from(e.dataTransfer.types).includes(ENTRY_MIME) && dragEntriesRef.current.length === 0) return;
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            setDropTarget(prev => prev === dest ? null : prev);
        },
        onDrop: (e: DragEvent<HTMLElement>) => {
            if (!Array.from(e.dataTransfer.types).includes(ENTRY_MIME) && dragEntriesRef.current.length === 0) return;
            e.preventDefault(); e.stopPropagation();
            setDropTarget(prev => prev === dest ? null : prev);
            const items = dragEntriesRef.current;
            dragEntriesRef.current = [];
            setDragPaths(new Set());
            if (!validMoveItems(dest, items)) return;
            void moveEntries(dest, items);
        },
    });
    const startEntryDrag = (entry: FsEntry, e: DragEvent<HTMLElement>) => {
        if (locked) { dragBlockRef.current = false; e.preventDefault(); return; }
        const target = e.target instanceof Element ? e.target : null;
        if (dragBlockRef.current || target?.closest('input, .rmt-more, [data-no-drag]')) {
            dragBlockRef.current = false; e.preventDefault(); return;
        }
        let items: FsEntry[];
        if (selected.has(entry.path)) {
            items = selectedEntries.length ? selectedEntries : [entry];
        } else {
            setSelected(new Set([entry.path]));
            anchorRef.current = entry.path;
            items = [entry];
        }
        dragEntriesRef.current = items;
        setDragPaths(new Set(items.map(x => x.path)));
        setMenu(null);
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData(ENTRY_MIME, JSON.stringify(items.map(x => x.path)));
    };
    const endEntryDrag = () => {
        dragBlockRef.current = false;
        dragEntriesRef.current = [];
        setDragPaths(new Set());
        setDropTarget(null);
    };
    const toggleEntry = (entry: FsEntry) => {
        if (locked) return;
        setSelected(prev => { const next = new Set(prev); if (next.has(entry.path)) next.delete(entry.path); else next.add(entry.path); return next; });
        anchorRef.current = entry.path;
    };
    const toggleAll = () => {
        if (locked) return;
        const wasAll = entries.length > 0 && entries.every(e => selected.has(e.path));
        setSelected(prev => {
            const all = entries.length > 0 && entries.every(e => prev.has(e.path));
            const next = new Set(prev);
            for (const entry of entries) { if (all) next.delete(entry.path); else next.add(entry.path); }
            return next;
        });
        anchorRef.current = wasAll ? null : (entries[0]?.path ?? null);
    };
    const openEditor = async (entry: FsEntry) => {
        if (!sid) return;
        if (entry.size > EDIT_MAX) { setNotice(`${entry.name} is larger than 512 KiB — use Download instead.`); return; }
        setBusy(`ed:${entry.path}`);
        try {
            const res = await sftpCall(sid, 'download', { path: entry.path, inline: '1' });
            const r = await res.json() as { path?: string; name?: string; content?: unknown };
            if (sid !== s.sessionId) return;
            if (typeof r.content !== 'string') throw new SftpError(415, 'not_text');
            setEditor({ path: r.path || entry.path, name: r.name || entry.name, content: r.content });
        } catch (e) { fail(e); } finally { setBusy(''); }
    };
    const openEntry = (entry: FsEntry) => {
        if (locked) return;
        setSelected(new Set([entry.path]));
        anchorRef.current = entry.path;
        setError('');
        if (entry.kind === 'dir' || entry.kind === 'symlink') void load(entry.path);
        else if (canPreview(entry)) setPreviewPath(entry.path);
        else if (entry.kind === 'file') void openEditor(entry);
    };

    const onDrop = (event: DragEvent<HTMLDivElement>) => {
        if (Array.from(event.dataTransfer.types).includes(ENTRY_MIME)) { event.preventDefault(); setDragging(false); setDropTarget(null); return; }
        event.preventDefault(); setDragging(false);
        if (locked || !data) return;
        if (Array.from(event.dataTransfer.items ?? []).some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
            setError('Drop individual files. Folder uploads are not supported.'); return;
        }
        void upload([...event.dataTransfer.files]);
    };

    const sessionMsg = s.status === 'connecting' ? `Connecting to ${s.target}…`
        : s.status === 'auth' ? (s.hostKey ? 'Waiting for host key confirmation…' : 'Waiting for sign-in…') : '';
    const ended = s.status === 'exited' || s.status === 'error';
    const showMenu = (entry: FsEntry | null, x: number, y: number, anchor: HTMLElement) => {
        if (locked || !data) return;
        if (entry) {
            if (!selected.has(entry.path)) {
                setSelected(new Set([entry.path]));
                anchorRef.current = entry.path;
            }
        } else {
            clearSelection();
        }
        setMenu({ entry, x, y, anchor });
    };
    const actions: FileAction[] = [];
    const bulkContext = !!menu?.entry && selected.size > 1 && selected.has(menu.entry.path);
    if (bulkContext && menu) {
        actions.push(
            { icon: 'download', label: 'Download files', disabled: regularFileCount === 0, run: () => void downloadSelected() },
            { icon: 'trash', label: 'Delete selected', run: () => setDialog({ kind: 'delete-selected' }) },
            { icon: 'close', label: 'Clear selection', run: clearSelection },
        );
    } else if (menu?.entry) {
        const entry = menu.entry;
        if (entry.kind === 'dir' || entry.kind === 'symlink') actions.push({ icon: 'folder', label: 'Open', run: () => openEntry(entry) });
        if (canPreview(entry)) actions.push({ icon: 'preview', label: 'Preview', run: () => openEntry(entry) });
        else if (entry.kind === 'file' && entry.size <= EDIT_MAX && !isArchive(entry)) actions.push({ icon: 'edit', label: 'Edit', run: () => openEntry(entry) });
        if (entry.kind === 'file' || entry.kind === 'symlink') actions.push({ icon: 'download', label: 'Download', run: () => void downloadEntry(entry) });
        if (isArchive(entry)) {
            actions.push(
                { icon: 'extract', label: 'Extract here', run: () => void extractArchive(entry) },
                { icon: 'extract', label: 'Extract to…', run: () => setDialog({ kind: 'extract', entry }) },
            );
        }
        actions.push(
            { icon: 'copy', label: 'Copy path', run: () => void copyText(entry.path).then(ok => ok ? setNotice('Path copied.') : setError('Could not copy the path.')) },
            { icon: 'edit', label: 'Rename', run: () => setDialog({ kind: 'rename', entry }) },
            { icon: 'trash', label: 'Delete', run: () => setDialog({ kind: 'delete', entry }) },
        );
    } else if (menu) {
        const next = view === 'grid' ? 'list' : 'grid';
        actions.push(
            { icon: 'newFolder', label: 'New folder', run: () => setDialog({ kind: 'mkdir' }) },
            { icon: 'upload', label: 'Upload file', run: () => fileRef.current?.click() },
            { icon: 'refresh', label: 'Refresh', run: refresh },
            { icon: next, label: next === 'grid' ? 'Grid view' : 'List view', run: () => changeView(next) },
        );
    }
    const itemProps = (entry: FsEntry) => ({
        draggable: !locked,
        'data-entry-path': entry.path,
        'data-selected': selected.has(entry.path),
        'data-dragging': dragPaths.has(entry.path),
        onClick: (e: ReactMouseEvent<HTMLElement>) => {
            e.stopPropagation();
            if (locked) return;
            const multi = e.ctrlKey || e.metaKey;
            if (e.shiftKey) {
                e.preventDefault();
                const to = entries.findIndex(x => x.path === entry.path);
                const from = anchorRef.current === null ? -1 : entries.findIndex(x => x.path === anchorRef.current);
                if (from === -1 || to === -1) {
                    setSelected(new Set([entry.path]));
                    anchorRef.current = entry.path;
                } else {
                    const paths = entries.slice(Math.min(from, to), Math.max(from, to) + 1).map(x => x.path);
                    setSelected(prev => {
                        if (!multi) return new Set(paths);
                        const next = new Set(prev);
                        for (const path of paths) next.add(path);
                        return next;
                    });
                }
            } else if (multi) {
                setSelected(prev => { const next = new Set(prev); if (next.has(entry.path)) next.delete(entry.path); else next.add(entry.path); return next; });
                anchorRef.current = entry.path;
            } else {
                setSelected(new Set([entry.path]));
                anchorRef.current = entry.path;
            }
            e.currentTarget.querySelector('button')?.focus({ preventScroll: true });
        },
        onDoubleClick: () => openEntry(entry),
        onMouseDown: (e: ReactMouseEvent<HTMLElement>) => {
            const target = e.target instanceof Element ? e.target : null;
            dragBlockRef.current = !!target?.closest('input, .rmt-more, [data-no-drag]');
        },
        onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
            e.preventDefault(); e.stopPropagation();
            showMenu(entry, e.clientX, e.clientY, e.currentTarget.querySelector('button')!);
        },
        onDragStart: (e: DragEvent<HTMLElement>) => startEntryDrag(entry, e),
        onDragEnd: endEntryDrag,
    });
    const itemName = (entry: FsEntry) => (
        <button type="button" className="rmt-fname" disabled={locked} title={entry.name} aria-pressed={selected.has(entry.path)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); if (!e.repeat) openEntry(entry); } }}>
            <EntryIcon entry={entry} size={view === 'grid' ? 40 : 19} />
            <span className={view === 'grid' ? 'rmt-tile-name' : 'rmt-truncate'} style={{ fontWeight: entry.kind === 'dir' ? 600 : 400 }}>{entry.name}</span>
            {view === 'grid' && <span className="rmt-muted">{entry.kind === 'dir' ? 'Folder' : entry.kind === 'symlink' ? 'Symlink' : fmtSize(entry.size)}</span>}
        </button>
    );
    const checkbox = (entry: FsEntry, tile = false) => (
        <input type="checkbox" className={`rmt-check${tile ? ' rmt-tile-check' : ''}`} checked={selected.has(entry.path)} disabled={locked}
            aria-label={`Select ${entry.name}`} onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}
            onDragStart={e => e.preventDefault()} onChange={() => toggleEntry(entry)} />
    );
    const more = (entry: FsEntry) => (
        <button type="button" className="rmt-icon rmt-more" disabled={locked} aria-label={`Actions for ${entry.name}`} aria-expanded={menu?.entry === entry}
            onDoubleClick={e => e.stopPropagation()} onClick={e => {
                e.stopPropagation();
                const rect = e.currentTarget.getBoundingClientRect();
                showMenu(entry, rect.left, rect.bottom, e.currentTarget);
            }}><Icon name="more" size={19} /></button>
    );
    const onScrollPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (locked || e.button !== 0 || (e.pointerType !== 'mouse' && e.pointerType !== 'pen')) return;
        const scrollEl = scrollRef.current;
        if (!scrollEl) return;
        const target = e.target instanceof Element ? e.target : null;
        if (target?.closest('[data-entry-path], thead, th, button, input, a, select, textarea, [contenteditable]')) return;
        const bounds = scrollEl.getBoundingClientRect();
        if (e.clientX >= bounds.left + scrollEl.clientWidth || e.clientY >= bounds.top + scrollEl.clientHeight) return;
        endMarquee();
        const initial = new Set(selected);
        const drag: MarqueeDrag = {
            pointerId: e.pointerId, originX: e.clientX, originY: e.clientY, lastX: e.clientX, lastY: e.clientY,
            additive: e.shiftKey || e.ctrlKey || e.metaKey, initial, active: false, raf: 0, scrollEl, cleanup: () => undefined,
        };
        const compute = () => {
            drag.raf = 0;
            if (marqueeRef.current !== drag) return;
            const scrollRect = drag.scrollEl.getBoundingClientRect();
            const left = Math.max(scrollRect.left, Math.min(drag.originX, drag.lastX));
            const right = Math.min(scrollRect.left + drag.scrollEl.clientWidth, Math.max(drag.originX, drag.lastX));
            const top = Math.max(scrollRect.top, Math.min(drag.originY, drag.lastY));
            const bottom = Math.min(scrollRect.top + drag.scrollEl.clientHeight, Math.max(drag.originY, drag.lastY));
            const width = Math.max(0, right - left);
            const height = Math.max(0, bottom - top);
            const listEl = listRef.current;
            if (listEl) {
                const listRect = listEl.getBoundingClientRect();
                setMarqueeRect({ left: left - listRect.left, top: top - listRect.top, width, height });
            }
            const hits = new Set<string>();
            if (width > 0 && height > 0) {
                drag.scrollEl.querySelectorAll<HTMLElement>('[data-entry-path]').forEach(el => {
                    const rect = el.getBoundingClientRect();
                    if (rect.right > left && rect.left < right && rect.bottom > top && rect.top < bottom) {
                        const path = el.dataset.entryPath;
                        if (path) hits.add(path);
                    }
                });
            }
            setSelected(drag.additive ? new Set([...drag.initial, ...hits]) : hits);
        };
        const schedule = () => { if (!drag.raf) drag.raf = requestAnimationFrame(compute); };
        const onMove = (ev: PointerEvent) => {
            if (ev.pointerId !== drag.pointerId) return;
            drag.lastX = ev.clientX; drag.lastY = ev.clientY;
            if (!drag.active) {
                if (Math.hypot(ev.clientX - drag.originX, ev.clientY - drag.originY) < 5) return;
                drag.active = true;
                try { drag.scrollEl.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
            }
            ev.preventDefault();
            schedule();
        };
        const finish = (ev: PointerEvent) => {
            if (ev.pointerId !== drag.pointerId) return;
            endMarquee({ suppressClick: true });
        };
        const onKey = (ev: KeyboardEvent) => {
            if (ev.key !== 'Escape' || !drag.active) return;
            ev.preventDefault();
            endMarquee({ restore: true, suppressClick: true });
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
        window.addEventListener('keydown', onKey, true);
        drag.cleanup = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', finish);
            window.removeEventListener('pointercancel', finish);
            window.removeEventListener('keydown', onKey, true);
        };
        marqueeRef.current = drag;
    };

    return (
        <div className="rmt-fm">
            <div className="rmt-ttool">
                <div className="rmt-toolgroup">
                    <span className="rmt-mono rmt-truncate" style={{ maxWidth: 'min(100%,320px)', fontWeight: 600 }} title={s.target}><span aria-hidden="true"><Icon name="folder" /> </span>{s.target}</span>
                    <span className="rmt-badge rmt-tone" style={tone(STATUS_COLOR[s.status])}>{STATUS_LABEL[s.status]}</span>
                </div>
                <div className="rmt-toolgroup">
                    <button type="button" className="app-secondary-button" disabled={locked} title="Home folder" onClick={() => void load(s.fmHome || undefined, { clearSelection: true })}><Icon name="home" /> Home</button>
                    <button type="button" className="app-secondary-button" disabled={s.status === 'connecting' || (ready && (loading || !!busy))} onClick={refresh}><Icon name="refresh" /> Refresh</button>
                    <button type="button" className="app-secondary-button" disabled={locked || !data} onClick={() => setDialog({ kind: 'mkdir' })}><Icon name="newFolder" /> New folder</button>
                    <button type="button" className="app-secondary-button" disabled={locked || !data} onClick={() => fileRef.current?.click()}><Icon name="upload" /> {busy === 'upload' ? 'Uploading…' : 'Upload file'}</button>
                    <select className="app-input rmt-sort" aria-label="Sort by" value={sortBy} onChange={e => changeSort(e.target.value as SortBy)}>
                        <option value="name">Name</option><option value="mtime">Modified</option>
                        <option value="size">Size</option><option value="type">Type</option>
                    </select>
                    <button type="button" className="app-secondary-button" title="Reverse sort order" onClick={() => changeSort(sortBy)}>
                        {sortArrow} {sortDir === 'asc' ? 'Asc' : 'Desc'}
                    </button>
                    <div className="rmt-view" role="group" aria-label="File view">
                        {(['list', 'grid'] as const).map(mode => (
                            <button type="button" key={mode} aria-pressed={view === mode} onClick={() => changeView(mode)}>
                                <Icon name={mode} /> {mode === 'list' ? 'List' : 'Grid'}
                            </button>
                        ))}
                    </div>
                    <input ref={fileRef} type="file" multiple hidden onChange={e => { const list = [...(e.target.files ?? [])]; e.target.value = ''; void upload(list); }} />
                    {s.host.protocol === 'ssh' ? (
                        <>
                            <button type="button" className="app-secondary-button" onClick={() => onTerminal(s.host)}><span className="rmt-mono" aria-hidden="true"><Icon name="terminal" /></span> Terminal</button>
                            <button type="button" className="app-secondary-button" title="Open Docker containers for this host" onClick={() => onDocker(s.host)}><span aria-hidden="true"><Icon name="docker" /></span> Docker</button>
                        </>
                    ) : null}
                </div>
            </div>

            <div className="rmt-fm-path">
                <button type="button" className={`app-secondary-button rmt-up${data?.parentPath && dropTarget === data.parentPath ? ' rmt-drop-target' : ''}`} disabled={locked || !data?.parentPath} title="Parent folder" aria-label="Up to parent folder" {...(data?.parentPath ? dropTargetProps(data.parentPath) : {})} onClick={() => data?.parentPath && void load(data.parentPath, { clearSelection: true })}><Icon name="up" /></button>
                {pathText === null ? (
                    <nav ref={crumbsRef} className="rmt-crumbs" aria-label="Path">
                        {cwd ? crumbsOf(cwd).map((c, i) => (
                            <span key={c.path} className={c.path !== cwd && dropTarget === c.path ? 'rmt-drop-target' : ''} style={{ display: 'inline-flex', alignItems: 'center', borderRadius: 5 }} {...(c.path !== cwd && ready ? dropTargetProps(c.path) : {})}>
                                {i > 1 ? <span className="rmt-muted" aria-hidden="true">/</span> : null}
                                <button type="button" className="rmt-mono" disabled={locked} title={c.path} onClick={() => void load(c.path, { clearSelection: true })} aria-current={c.path === cwd ? 'page' : undefined}>{c.label}</button>
                            </span>
                        )) : <span className="rmt-muted rmt-mono" style={{ fontSize: 12 }}>{!ready ? 'Not connected' : loading ? 'Loading…' : 'No folder loaded'}</span>}
                    </nav>
                ) : (
                    <form className="rmt-path-edit" onSubmit={e => {
                        e.preventDefault();
                        const path = pathText.trim();
                        if (!locked && path) void load(path); else setPathText(null);
                    }}>
                        <input className="app-input rmt-mono" aria-label="Path" spellCheck={false} autoFocus value={pathText}
                            onChange={e => setPathText(e.target.value)} onFocus={e => e.currentTarget.select()}
                            onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); setPathText(null); } }} />
                        <button className="app-secondary-button" type="submit" disabled={locked}>Go</button>
                    </form>
                )}
                <div className="rmt-path-actions">
                    <button type="button" className="app-secondary-button" disabled={!ready} aria-pressed={pathText !== null} title="Type a path" onClick={() => setPathText(pathText === null ? cwd : null)}><Icon name={editingPath ? 'close' : 'edit'} /> {editingPath ? 'Cancel' : 'Path'}</button>
                    <button type="button" className="app-secondary-button" disabled={!cwd || locked} aria-pressed={isBookmarked}
                        aria-label={isBookmarked ? 'Remove bookmark for current folder' : 'Bookmark current folder'}
                        title={isBookmarked ? 'Remove bookmark' : 'Bookmark this folder'}
                        onClick={toggleBookmark}><Icon name={isBookmarked ? 'starFilled' : 'star'} /></button>
                    <button ref={bookmarksBtnRef} type="button" className="app-secondary-button" disabled={locked} aria-haspopup="true" aria-expanded={bookmarksOpen}
                        aria-label={`Bookmarks for ${s.host.name}`} title="Bookmarks" onClick={() => setBookmarksOpen(open => !open)}><Icon name="chevronDown" /></button>
                </div>
                <input className="app-input" type="search" placeholder="Filter files…" aria-label="Filter current folder" value={filter} onChange={e => { clearSelection(); setFilter(e.target.value); }} />
            </div>

            {error ? <Note kind="error">{error}</Note> : null}
            {notice ? <Note kind="info">{notice}</Note> : null}
            {busy && busy !== 'upload' && <span className="rmt-muted" role="status">{busyNote || (busy.startsWith('dl:') || busy === 'download' ? 'Downloading…' : busy === 'delete' ? 'Deleting…' : busy === 'move' ? 'Moving…' : busy === 'extract' ? 'Extracting…' : 'Opening file…')}</span>}
            {data?.truncated ? <Note kind="info">This folder is large — only the first entries are listed. Use the filter or open a sub-folder.</Note> : null}

            <div ref={listRef} className={`app-panel rmt-fm-list${dragging ? ' rmt-drop-active' : ''}`}
                onDragOver={e => {
                    if (Array.from(e.dataTransfer.types).includes(ENTRY_MIME)) return;
                    if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); setDragging(!locked && !!data); }
                }}
                onDragLeave={e => {
                    if (Array.from(e.dataTransfer.types).includes(ENTRY_MIME)) return;
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
                }}
                onClick={() => {
                    if (suppressNextClearClickRef.current) {
                        suppressNextClearClickRef.current = false;
                        window.clearTimeout(suppressTimerRef.current);
                        return;
                    }
                    clearSelection();
                }}
                onContextMenu={e => { e.preventDefault(); showMenu(null, e.clientX, e.clientY, e.currentTarget); }}
                onDrop={onDrop} tabIndex={-1} aria-busy={loading || !!busy}>
                <div ref={scrollRef} className="rmt-fm-scroll" data-view={view} data-marquee={marqueeRect ? 'true' : undefined} key={cwd} onPointerDown={onScrollPointerDown}>
                    {!ready ? (
                        <div className="rmt-empty" role={ended ? 'alert' : 'status'}>
                            {sessionMsg ? <strong>{sessionMsg}</strong> : null}
                            {ended ? (
                                <>
                                    <p style={{ margin: '0 0 10px' }}>{s.message || 'The file session is not connected.'}</p>
                                    <button type="button" className="app-primary-button" onClick={() => onReconnect(s)}><Icon name="refresh" /> Reconnect</button>
                                </>
                            ) : null}
                        </div>
                    ) : loading ? (
                        <p className="rmt-empty" role="status">Loading folder…</p>
                    ) : !data ? (
                        <div className="rmt-empty"><button type="button" className="app-secondary-button" onClick={refresh}>Retry</button></div>
                    ) : entries.length === 0 ? (
                        <p className="rmt-empty" role="status">{data.entries.length ? 'No entries match the filter.' : 'This folder is empty. Drop files here to upload.'}</p>
                    ) : view === 'grid' ? (
                        <div className="rmt-grid">
                            {entries.map(entry => (
                                <div key={entry.path} className={`rmt-tile${entry.kind === 'dir' && dropTarget === entry.path ? ' rmt-drop-target' : ''}`}
                                    {...itemProps(entry)} {...(entry.kind === 'dir' ? dropTargetProps(entry.path) : {})}>
                                    {checkbox(entry, true)}{itemName(entry)}{more(entry)}
                                </div>
                            ))}
                        </div>
                    ) : (
                        <table className="rmt-ftable">
                            <thead>
                                <tr>
                                    <th className="rmt-fc-check"><input ref={selectAllRef} type="checkbox" className="rmt-check" checked={allSelected}
                                        disabled={locked || entries.length === 0} aria-label="Select all visible entries"
                                        onClick={e => e.stopPropagation()} onChange={toggleAll} /></th>
                                    {sortHeader('name', 'Name')}{sortHeader('size', 'Size', 'rmt-fc-size')}
                                    <th className="rmt-fc-perm">Permissions</th>
                                    {sortHeader('mtime', 'Modified', 'rmt-fc-time')}
                                    <th className="rmt-fc-act"><span className="rmt-sr">Actions</span></th>
                                </tr>
                            </thead>
                            <tbody>
                                {entries.map(entry => (
                                    <tr key={entry.path} className={entry.kind === 'dir' && dropTarget === entry.path ? 'rmt-drop-target' : ''}
                                        {...itemProps(entry)} {...(entry.kind === 'dir' ? dropTargetProps(entry.path) : {})}>
                                        <td className="rmt-fc-check">{checkbox(entry)}</td>
                                        <td>{itemName(entry)}</td>
                                        <td className="rmt-fc-size rmt-mono">{entry.kind === 'dir' ? '—' : fmtSize(entry.size)}</td>
                                        <td className="rmt-fc-perm rmt-mono">{permsOf(entry)}</td>
                                        <td className="rmt-fc-time rmt-mono">{fmtTime(entry.mtime)}</td>
                                        <td className="rmt-fc-act">
                                            {canPreview(entry) && <button type="button" className="rmt-icon rmt-more" disabled={locked}
                                                aria-label={`Preview ${entry.name}`} title="Preview" onDoubleClick={e => e.stopPropagation()}
                                                onClick={e => { e.stopPropagation(); openEntry(entry); }}><Icon name="preview" size={18} /></button>}
                                            {more(entry)}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    )}
                </div>
                {marqueeRect ? <div className="rmt-marquee" aria-hidden="true" style={{ left: marqueeRect.left, top: marqueeRect.top, width: marqueeRect.width, height: marqueeRect.height }} /> : null}
                {dragging ? <div className="rmt-fm-drop" aria-hidden="true">Drop to upload to {cwd}</div> : null}
            </div>
            <div className="rmt-fm-footer">
                {selected.size > 0 ? (
                    <div className="rmt-fm-bulk" role="toolbar" aria-label="Selection actions">
                        <span>{selected.size} selected</span>
                        <button type="button" className="app-secondary-button" disabled={locked || regularFileCount === 0} onClick={() => void downloadSelected()}><Icon name="download" /> Download files ({regularFileCount})</button>
                        <button type="button" className="app-secondary-button rmt-danger" disabled={locked} onClick={() => setDialog({ kind: 'delete-selected' })}><Icon name="trash" /> Delete selected</button>
                        <button type="button" className="app-secondary-button" onClick={clearSelection}><Icon name="close" /> Clear</button>
                    </div>
                ) : (
                    <div className="rmt-muted" style={{ fontSize: 12 }}>{data ? `${data.entries.length} item${data.entries.length === 1 ? '' : 's'}` : ''}{data ? ' · ' : ''}Upload limit 25 MB · Edit limit 512 KiB</div>
                )}
            </div>

            {bookmarksOpen ? (
                <div ref={bookmarksMenuRef} popover="manual" className="rmt-hmenu rmt-bookmarks-menu" role="group" aria-label={`Bookmarks · ${s.host.name}`}>
                    <div className="rmt-bm-head" title={`Bookmarks · ${s.host.name}`}>Bookmarks · {s.host.name}</div>
                    {bookmarks.length === 0 ? (
                        <p className="rmt-bm-empty rmt-muted">Star a folder to bookmark it.</p>
                    ) : bookmarks.map(bookmark => (
                        <div key={bookmark} className="rmt-bm-item">
                            <button type="button" className="rmt-bm-main" title={bookmark} onClick={() => { setBookmarksOpen(false); void load(bookmark, { clearSelection: true }); }}>
                                <span className="rmt-entry-icon" data-type="folder" aria-hidden="true"><Icon name="folder" size={16} /></span>
                                <span className="rmt-bm-text">
                                    <span className="rmt-bm-name">{bookmark === '/' ? '/' : bookmark.slice(bookmark.lastIndexOf('/') + 1) || bookmark}</span>
                                    <span className="rmt-bm-path rmt-mono">{bookmark}</span>
                                </span>
                            </button>
                            <button type="button" className="rmt-bm-remove" aria-label={`Remove bookmark ${bookmark}`} title="Remove bookmark" onClick={() => removeBookmark(bookmark)}>×</button>
                        </div>
                    ))}
                </div>
            ) : null}

            {menu && <FileActions menu={menu} actions={actions} close={closeMenu} />}
            {ready && sid && previewIndex >= 0 && <MediaPreviewModal key={sid} sid={sid} gallery={gallery} index={previewIndex}
                onNavigate={setPreviewPath} onClose={() => setPreviewPath(null)}
                onDownload={entry => { setPreviewPath(null); void downloadEntry(entry); }} />}
            {dialog?.kind === 'mkdir' && data ? (
                <NamePrompt title="New folder" label={`Folder name (in ${data.path})`} initial="" confirm="Create" onClose={() => setDialog(null)}
                    onSubmit={async name => { await guard(() => sftpPost(sid!, 'mkdir', { path: joinPath(data.path, name) })); setDialog(null); setNotice(`Created ${name}.`); await load(data.path); }} />
            ) : null}
            {dialog?.kind === 'rename' && data ? (
                <NamePrompt title={`Rename ${dialog.entry.name}`} label="New name" initial={dialog.entry.name} confirm="Rename" onClose={() => setDialog(null)}
                    onSubmit={async name => {
                        const entry = dialog.entry;
                        if (name !== entry.name) await guard(() => sftpPost(sid!, 'rename', { from: entry.path, to: joinPath(parentOf(entry.path), name) }));
                        setDialog(null); await load(data.path);
                    }} />
            ) : null}
            {dialog?.kind === 'extract' && data ? (
                <NamePrompt title="Extract archive" label="Destination folder" initial={archiveBaseName(dialog.entry.name)} confirm="Extract"
                    onClose={() => setDialog(null)} onSubmit={async name => {
                        const entry = dialog.entry;
                        setDialog(null);
                        await extractArchive(entry, name);
                    }} />
            ) : null}
            {dialog?.kind === 'delete' && data ? (
                <Modal title="Confirm delete" onClose={() => setDialog(null)} width={440}>
                    <p style={{ margin: 0, overflowWrap: 'anywhere' }}>Delete {dialog.entry.kind === 'dir' ? 'folder' : 'file'} <strong className="rmt-mono">{dialog.entry.path}</strong>?{dialog.entry.kind === 'dir' ? ' All contents of the folder will be permanently deleted.' : ''} This cannot be undone.</p>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                        <button type="button" className="app-secondary-button" data-cancel onClick={() => setDialog(null)}>Cancel</button>
                        <button type="button" className="app-primary-button" style={{ background: '#dc2626' }} onClick={() => {
                            const entry = dialog.entry; setDialog(null); setBusy('delete');
                            void guard(() => sftpPost(sid!, 'delete', { path: entry.path, kind: entry.kind === 'dir' ? 'dir' : 'file' }))
                                .then(() => { setNotice(`Deleted ${entry.name}.`); return load(data.path); }).catch(fail).finally(() => setBusy(''));
                        }}>Delete</button>
                    </div>
                </Modal>
            ) : null}
            {dialog?.kind === 'delete-selected' && data ? (
                <Modal title="Confirm delete" onClose={() => setDialog(null)} width={460}>
                    <p style={{ margin: 0 }}>Delete <strong>{selectedEntries.length}</strong> selected item{selectedEntries.length === 1 ? '' : 's'}? This cannot be undone.</p>
                    <ul className="rmt-mono" style={{ margin: '8px 0 0', paddingLeft: 18, fontSize: 12 }}>
                        {selectedEntries.slice(0, 3).map(entry => <li key={entry.path} style={{ overflowWrap: 'anywhere' }}>{entry.name}</li>)}
                    </ul>
                    {selectedEntries.length > 3 ? <p className="rmt-muted" style={{ margin: '4px 0 0', fontSize: 12 }}>and {selectedEntries.length - 3} more</p> : null}
                    {selectedEntries.some(entry => entry.kind === 'dir') ? <p className="rmt-muted" style={{ margin: '8px 0 0', fontSize: 12 }}>Selected folders and all of their contents will be permanently deleted.</p> : null}
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                        <button type="button" className="app-secondary-button" data-cancel onClick={() => setDialog(null)}>Cancel</button>
                        <button type="button" className="app-primary-button" style={{ background: '#dc2626' }} disabled={locked || selectedEntries.length === 0}
                            onClick={() => void deleteSelected()}>Delete</button>
                    </div>
                </Modal>
            ) : null}
            {editor ? (
                <EditorModal file={editor} onClose={() => { setEditor(null); reload(); }}
                    onSave={async content => {
                        if (!ready || !sid) throw new SftpError(410, 'session_closed');
                        await guard(() => sftpPost(sid, 'upload', { path: editor.path, content }));
                        setNotice(`Saved ${editor.name}.`);
                    }} />
            ) : null}
        </div>
    );
}

/* -------------------------------------------------------------------------- */
/* Docker container manager                                                   */
/* -------------------------------------------------------------------------- */

type DockerAction = 'start' | 'stop' | 'restart';
type DockerContainer = {
    id: string; shortId: string; name: string; image: string;
    state: string; status: string; ports: string; createdAt?: string; runningFor?: string;
};

class DockerError extends Error {
    constructor(readonly status: number, readonly code: string) { super(code); }
}
const DOCKER_ERROR_TEXT: Record<string, string> = {
    docker_unavailable: 'Docker CLI was not found on this host.',
    docker_daemon_unavailable: 'Cannot connect to the Docker daemon. Check that Docker is running.',
    docker_permission_denied: 'This SSH user does not have permission to access Docker.',
    docker_failed: 'Docker could not complete the request. Try again.',
    container_not_found: 'That container no longer exists. Refresh the list.',
    busy: 'Another Docker action is already running on this host.',
    forbidden: 'Technician or Administrator permission is required to manage Docker containers.',
    unauthorized: 'Please sign in again.',
    plugin_unavailable: 'The SSH session service is unavailable right now.',
    exec_unsupported: 'This host does not allow running Docker commands over SSH.',
    connect_timeout: 'The SSH connection timed out.',
    request_timeout: 'Docker took too long to respond.',
};
const dockerErrorText = (e: unknown): string => {
    if (!(e instanceof DockerError)) return 'Could not reach the server. Check your connection and try again.';
    return DOCKER_ERROR_TEXT[e.code] ?? `Docker request failed (${e.code || `HTTP ${e.status}`}).`;
};
const isDockerGone = (e: unknown): boolean => e instanceof DockerError
    && (e.status === 410 || e.code === 'session_closed' || (e.status === 404 && e.code === 'not_found'));
const dockerCall = async (sid: string, path: string, init?: RequestInit): Promise<Response> => {
    const res = await fetch(`${SSH_API}/${encodeURIComponent(sid)}/${path}`, {
        credentials: 'same-origin', cache: 'no-store', ...init,
        headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers },
    });
    if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: unknown } | null;
        throw new DockerError(res.status, typeof body?.error === 'string' ? body.error : '');
    }
    return res;
};
const dockerStateColor = (state: string): string => {
    if (state === 'running') return '#22c55e';
    if (state === 'exited' || state === 'created') return 'var(--rmt-muted)';
    if (state === 'dead') return 'var(--rmt-danger)';
    if (state === 'paused' || state === 'restarting') return '#f59e0b';
    return 'var(--rmt-muted)';
};
const DOCKER_ACTION_LABEL: Record<DockerAction, string> = { start: 'Start', stop: 'Stop', restart: 'Restart' };
const DOCKER_ACTION_BUSY: Record<DockerAction, string> = { start: 'Starting…', stop: 'Stopping…', restart: 'Restarting…' };
const DOCKER_ACTION_ICON: Record<DockerAction, IconName> = { start: 'play', stop: 'stop', restart: 'restart' };
const dockerActionsFor = (state: string): { actions: DockerAction[]; disabled: boolean } => {
    if (state === 'running') return { actions: ['stop', 'restart'], disabled: false };
    if (state === 'paused') return { actions: ['stop'], disabled: false };
    if (state === 'exited' || state === 'created') return { actions: ['start'], disabled: false };
    if (state === 'restarting') return { actions: ['stop', 'restart'], disabled: true };
    if (state === 'removing') return { actions: ['stop', 'restart'], disabled: true };
    if (state === 'dead') return { actions: ['start'], disabled: true };
    return { actions: [], disabled: true };
};

function DockerView({ s, onTerminal, onFiles, onReconnect }: {
    s: TermSession; onTerminal: (host: Host) => void; onFiles: (s: TermSession) => void; onReconnect: ReconnectFn;
}) {
    const sid = s.sessionId;
    const ready = s.status === 'connected' && sid !== null;
    const [data, setData] = useState<{ containers: DockerContainer[]; truncated: boolean } | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [loadError, setLoadError] = useState('');
    const [notice, setNotice] = useState('');
    const [filter, setFilter] = useState<'all' | 'running' | 'stopped'>('all');
    const [query, setQuery] = useState('');
    const [busyById, setBusyById] = useState<Record<string, DockerAction>>({});
    const reqRef = useRef(0);

    const load = useCallback(async () => {
        if (!sid || sid !== s.sessionId) return;
        const id = ++reqRef.current;
        setLoading(true); setLoadError('');
        try {
            const res = await dockerCall(sid, 'docker/containers');
            const body = await res.json().catch(() => ({})) as { containers?: unknown; truncated?: unknown };
            if (id !== reqRef.current) return;
            const list = Array.isArray(body.containers) ? body.containers as DockerContainer[] : [];
            setData({ containers: list, truncated: body.truncated === true });
        } catch (e) {
            if (id !== reqRef.current) return;
            if (isDockerGone(e)) { if (sid === s.sessionId) s.expire(); setData(null); return; }
            setData(null);
            setLoadError(dockerErrorText(e));
        } finally {
            if (id === reqRef.current) setLoading(false);
        }
    }, [sid, s]);

    useEffect(() => {
        setError(''); setLoadError(''); setNotice(''); setBusyById({});
        setData(null);
        if (ready) void load(); else setLoading(false);
        return () => { reqRef.current++; };
    }, [ready, sid, load]);

    useEffect(() => { if (!notice) return undefined; const t = setTimeout(() => setNotice(''), 3500); return () => clearTimeout(t); }, [notice]);

    const runAction = async (c: DockerContainer, action: DockerAction) => {
        if (!sid || sid !== s.sessionId || busyById[c.id]) return;
        setError(''); setNotice('');
        setBusyById(prev => ({ ...prev, [c.id]: action }));
        try {
            await dockerCall(sid, 'docker/action', { method: 'POST', body: JSON.stringify({ containerId: c.id, action }) });
            if (sid !== s.sessionId) return;
            const verb = action === 'start' ? 'Started' : action === 'stop' ? 'Stopped' : 'Restarted';
            setNotice(`${verb} ${c.name || c.shortId}.`);
            await load();
        } catch (e) {
            if (sid !== s.sessionId) return;
            if (isDockerGone(e)) { s.expire(); return; }
            setError(dockerErrorText(e));
        } finally {
            setBusyById(prev => {
                if (!(c.id in prev)) return prev;
                const next = { ...prev }; delete next[c.id]; return next;
            });
        }
    };

    const filtered = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return (data?.containers ?? []).filter(c => {
            if (filter === 'running' && c.state !== 'running') return false;
            if (filter === 'stopped' && c.state !== 'exited' && c.state !== 'created' && c.state !== 'dead') return false;
            if (!needle) return true;
            return [c.name, c.id, c.shortId, c.image, c.ports].some(value => (value || '').toLowerCase().includes(needle));
        });
    }, [data, filter, query]);
    const clearFilters = () => { setFilter('all'); setQuery(''); };
    const ended = s.status === 'exited' || s.status === 'error';
    const sessionMsg = s.status === 'connecting' ? `Connecting to ${s.target}…` : s.status === 'auth' ? 'Sign-in needed.' : '';

    return (
        <div className="rmt-fm rmt-docker">
            <div className="rmt-ttool">
                <div className="rmt-toolgroup">
                    <span className="rmt-mono rmt-truncate" style={{ maxWidth: 'min(100%,320px)', fontWeight: 600 }} title={s.target}><span aria-hidden="true"><Icon name="docker" /> </span>{s.target}</span>
                    <span className="rmt-badge rmt-tone" style={tone(STATUS_COLOR[s.status])}>{STATUS_LABEL[s.status]}</span>
                </div>
                <div className="rmt-toolgroup">
                    <button type="button" className="app-secondary-button" disabled={!ready || loading} onClick={() => void load()}><Icon name="refresh" /> Refresh</button>
                    <button type="button" className="app-secondary-button" onClick={() => onTerminal(s.host)}><span className="rmt-mono" aria-hidden="true"><Icon name="terminal" /></span> Terminal</button>
                    <button type="button" className="app-secondary-button" onClick={() => onFiles(s)}><span aria-hidden="true"><Icon name="folder" /></span> Files</button>
                </div>
            </div>

            <div className="rmt-pills rmt-docker-filter" role="group" aria-label="Filter containers">
                {([['all', 'All'], ['running', 'Running'], ['stopped', 'Stopped']] as const).map(([id, label]) => (
                    <button key={id} type="button" className="rmt-pill" aria-pressed={filter === id} onClick={() => setFilter(id)}>{label}</button>
                ))}
                <input className="app-input rmt-grow" type="search" placeholder="Filter containers…" aria-label="Filter containers" value={query} onChange={e => setQuery(e.target.value)} />
            </div>

            {error ? <Note kind="error">{error}</Note> : null}
            {notice ? <Note kind="info">{notice}</Note> : null}
            {data?.truncated ? <Note kind="info">This host has many containers — only the first ones are listed. Use the filters to narrow them down.</Note> : null}

            <div className="app-panel rmt-fm-list">
                <div className="rmt-fm-scroll" data-view="list">
                    {!ready ? (
                        <div className="rmt-empty" role={ended ? 'alert' : 'status'}>
                            {ended ? (
                                <>
                                    <p style={{ margin: '0 0 10px' }}><strong>SSH connection lost.</strong></p>
                                    <button type="button" className="app-primary-button" onClick={() => onReconnect(s)}><Icon name="refresh" /> Reconnect</button>
                                </>
                            ) : <p style={{ margin: 0 }}>{sessionMsg || 'Connecting…'}</p>}
                        </div>
                    ) : loading && !data ? (
                        <p className="rmt-empty" role="status">Loading containers…</p>
                    ) : loadError ? (
                        <div className="rmt-empty" role="alert">
                            <p style={{ margin: '0 0 10px' }}>{loadError}</p>
                            <button type="button" className="app-secondary-button" onClick={() => void load()}><Icon name="refresh" /> Retry</button>
                        </div>
                    ) : !data ? (
                        <div className="rmt-empty"><button type="button" className="app-secondary-button" onClick={() => void load()}>Retry</button></div>
                    ) : data.containers.length === 0 ? (
                        <p className="rmt-empty" role="status">No containers on this host.</p>
                    ) : filtered.length === 0 ? (
                        <div className="rmt-empty" role="status">
                            <p style={{ margin: '0 0 10px' }}>No containers match your filters.</p>
                            <button type="button" className="app-secondary-button" onClick={clearFilters}>Clear filters</button>
                        </div>
                    ) : (
                        <table className="rmt-ftable rmt-docker-table">
                            <thead>
                                <tr>
                                    <th className="rmt-dc-name">Name</th>
                                    <th className="rmt-dc-image">Image</th>
                                    <th className="rmt-dc-state">State</th>
                                    <th className="rmt-dc-status">Status</th>
                                    <th className="rmt-dc-ports">Ports</th>
                                    <th className="rmt-dc-act"><span className="rmt-sr">Actions</span></th>
                                </tr>
                            </thead>
                            <tbody>
                                {filtered.map(c => {
                                    const busy = busyById[c.id];
                                    const actions = dockerActionsFor(c.state);
                                    const rowDisabled = !!busy || actions.disabled || !c.id;
                                    return (
                                        <tr key={c.id || c.shortId || c.name}>
                                            <td className="rmt-dc-name">
                                                <div className="rmt-truncate" style={{ fontWeight: 650 }} title={c.name}>{c.name || '—'}</div>
                                                <div className="rmt-mono rmt-muted" style={{ fontSize: 12 }} title={c.id}>{c.shortId || (c.id ? c.id.slice(0, 12) : '—')}</div>
                                            </td>
                                            <td className="rmt-dc-image">
                                                <span className="rmt-mono rmt-truncate" style={{ display: 'block' }} title={c.image}>{c.image || '—'}</span>
                                            </td>
                                            <td className="rmt-dc-state">
                                                <span className="rmt-badge" style={{ color: dockerStateColor(c.state) }}>{c.state || 'unknown'}</span>
                                            </td>
                                            <td className="rmt-dc-status rmt-truncate" title={c.status}>{c.status || '—'}</td>
                                            <td className="rmt-dc-ports">
                                                {c.ports ? <span className="rmt-mono rmt-truncate" style={{ display: 'block', fontSize: 12 }} title={c.ports}>{c.ports}</span> : <span className="rmt-muted">—</span>}
                                            </td>
                                            <td className="rmt-dc-act">
                                                {actions.actions.length === 0 ? (
                                                    <button type="button" className="app-secondary-button" disabled>—</button>
                                                ) : actions.actions.map(action => {
                                                    const isBusyAction = busy === action;
                                                    const label = isBusyAction ? DOCKER_ACTION_BUSY[action] : DOCKER_ACTION_LABEL[action];
                                                    return (
                                                        <button key={action} type="button" className="app-secondary-button" disabled={rowDisabled}
                                                            title={`${DOCKER_ACTION_LABEL[action]} ${c.name || c.shortId}`}
                                                            aria-label={`${DOCKER_ACTION_LABEL[action]} ${c.name || c.shortId}`}
                                                            onClick={() => void runAction(c, action)}>
                                                            <Icon name={DOCKER_ACTION_ICON[action]} size={12} />
                                                            {isBusyAction ? <span role="status">{label}</span> : label}
                                                        </button>
                                                    );
                                                })}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    )}
                </div>
            </div>
        </div>
    );
}

/* -------------------------------------------------------------------------- */
/* Workspace tab strip + hosts sidebar                                        */
/* -------------------------------------------------------------------------- */

type ViewId = 'workspace' | 'hosts' | 'snippets' | 'credentials' | 'audit';
type Filter = 'all' | 'pinned' | Protocol;
type Toast = { kind: 'error' | 'info'; text: string } | null;

const VIEWS: readonly (readonly [ViewId, string])[] = [['workspace', 'Workspace'], ['hosts', 'All Hosts'], ['snippets', 'Snippets'], ['credentials', 'Credentials'], ['audit', 'Audit']];

const tabKind = (s: TermSession) => (s.mode === 'sftp' ? 'Files' : s.mode === 'docker' ? 'Docker' : 'Terminal');
const tabIcon = (s: TermSession): IconName => (s.mode === 'sftp' ? 'folder' : s.mode === 'docker' ? 'docker' : 'terminal');
const tabDot = (s: TermSession) => <span className={`rmt-dot${s.status === 'connecting' || s.status === 'auth' ? ' rmt-pulse' : ''}`} style={{ background: STATUS_COLOR[s.status] }} />;

type SavedTab = { hostId: string; mode: TermSession['mode']; fmPath?: string };
type SavedWorkspace = { tabs: SavedTab[]; activeIndex: number; splitIndex: [number, number] | null };

const TABS_KEY = 'rmt_ws_tabs_v1';
const readWorkspace = (): SavedWorkspace | null => {
    try {
        const raw = JSON.parse(window.sessionStorage.getItem(TABS_KEY) ?? 'null') as Partial<SavedWorkspace> | null;
        if (!raw || !Array.isArray(raw.tabs)) return null;
        const tabs = raw.tabs.filter(t => t && typeof t.hostId === 'string' && (t.mode === 'ssh' || t.mode === 'sftp' || t.mode === 'docker'));
        if (tabs.length === 0 || tabs.length !== raw.tabs.length) return null;
        const pair = raw.splitIndex;
        return {
            tabs, activeIndex: Number.isInteger(raw.activeIndex) ? raw.activeIndex! : 0,
            splitIndex: Array.isArray(pair) && pair.length === 2 ? [pair[0], pair[1]] : null,
        };
    } catch { return null; }
};
const writeWorkspace = (tabs: TermSession[], activeKey: string | null, split: [string, string] | null) => {
    const at = (key: string | null) => tabs.findIndex(x => x.key === key);
    const saved: SavedWorkspace = {
        tabs: tabs.map(x => ({ hostId: x.host.id, mode: x.mode, ...(x.mode === 'sftp' && x.fmPath ? { fmPath: x.fmPath } : {}) })),
        activeIndex: Math.max(0, at(activeKey)),
        splitIndex: split && at(split[0]) >= 0 && at(split[1]) >= 0 ? [at(split[0]), at(split[1])] : null,
    };
    try { window.sessionStorage.setItem(TABS_KEY, JSON.stringify(saved)); } catch { /* storage blocked: nothing to restore later */ }
};
const clearWorkspace = () => { try { window.sessionStorage.removeItem(TABS_KEY); } catch { /* storage blocked */ } };

const SPLIT_QUERY = '(min-width:1000px)';
/** Split view needs room for two panes; below this it is hidden and only the focused pane shows. */
function useSplitViewport() {
    const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia(SPLIT_QUERY).matches);
    useEffect(() => {
        const query = window.matchMedia(SPLIT_QUERY);
        const on = () => setWide(query.matches);
        on();
        query.addEventListener('change', on);
        return () => query.removeEventListener('change', on);
    }, []);
    return wide;
}

function WorkspaceBar({ tabs, activeKey, paneKeys, onSplit, view, sideOpen, hostSummary, onToggleSide, onSelect, onClose, onNewSession, onReconnect, onView }: {
    tabs: TermSession[]; activeKey: string | null; paneKeys: string[]; onSplit?: () => void; view: ViewId; sideOpen: boolean; hostSummary: string; onToggleSide: () => void;
    onSelect: (key: string) => void; onClose: (key: string) => void; onNewSession: (s: TermSession) => void; onReconnect: ReconnectFn; onView: (view: ViewId) => void;
}) {
    const stripRef = useRef<HTMLDivElement>(null);
    const [allTabs, setAllTabs] = useState<HTMLButtonElement | null>(null);
    const hasTabs = tabs.length > 0;
    const active = tabs.find(x => x.key === activeKey) ?? null;
    useEffect(() => {
        const strip = stripRef.current;
        const selected = strip?.querySelector<HTMLElement>('.rmt-stab[data-current=true]');
        if (!strip || !selected) return undefined;
        const reveal = () => {
            const delta = selected.getBoundingClientRect().left - strip.getBoundingClientRect().left;
            strip.scrollLeft += Math.min(0, delta - 4) + Math.max(0, delta + selected.offsetWidth + 4 - strip.clientWidth);
        };
        reveal();
        const observer = new ResizeObserver(reveal);
        observer.observe(strip);
        observer.observe(selected);
        return () => observer.disconnect();
    }, [activeKey, view, tabs.length]);
    useEffect(() => {
        const strip = stripRef.current;
        if (!strip) return undefined;
        // Non-passive so a vertical wheel over an overflowing strip scrolls sideways instead of scrolling the page.
        const wheel = (e: WheelEvent) => {
            if (strip.scrollWidth <= strip.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
            e.preventDefault();
            strip.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 16 : 1);
        };
        strip.addEventListener('wheel', wheel, { passive: false });
        return () => strip.removeEventListener('wheel', wheel);
    }, [hasTabs]);
    return (
        <div className="rmt-wsbar">
            <div className="rmt-navrow">
                <button type="button" className="rmt-pill" aria-pressed={sideOpen} aria-label={sideOpen ? 'Hide hosts sidebar' : 'Show hosts sidebar'} title={sideOpen ? 'Hide hosts sidebar' : 'Show hosts sidebar'} onClick={onToggleSide}><Icon name="sidebar" /></button>
                <div className="rmt-views" role="group" aria-label="Views">
                    {VIEWS.map(([id, label]) => (
                        <button key={id} type="button" className="rmt-pill" aria-pressed={view === id} onClick={() => onView(id)}>
                            {id === 'workspace' && hasTabs ? `${label} (${tabs.length})` : label}
                        </button>
                    ))}
                </div>
                {view === 'workspace' ? <span className="rmt-hostcount rmt-muted">{hostSummary}</span> : null}
            </div>
            {hasTabs ? (
                <div className="rmt-tabrow">
                    <div ref={stripRef} className="rmt-sess" role="tablist" aria-label="Open sessions">
                        {tabs.map(x => {
                            const label = x.ordinal > 1 ? `${x.host.name} (${x.ordinal})` : x.host.name;
                            return (
                                <div key={x.key} className="rmt-stab" role="tab" aria-selected={view === 'workspace' && x.key === activeKey} data-current={x.key === activeKey}
                                    data-paned={view === 'workspace' && x.key !== activeKey && paneKeys.includes(x.key)}
                                    onMouseDown={e => { if (e.button === 1) e.preventDefault(); }}
                                    onAuxClick={e => { if (e.button === 1) { e.preventDefault(); onClose(x.key); } }}>
                                    <button type="button" className="rmt-stab-main" onClick={() => onSelect(x.key)} title={`${tabKind(x)} · ${label} · ${x.target} · ${STATUS_LABEL[x.status]}${x.title ? ` · ${x.title}` : ''}`}>
                                        <Icon name={tabIcon(x)} size={14} />
                                        {tabDot(x)}
                                        <span className="rmt-stab-name">{x.host.name}</span>
                                        {x.ordinal > 1 ? <span className="rmt-stab-ord">({x.ordinal})</span> : null}
                                        <span className="rmt-sr">{tabKind(x)}, {STATUS_LABEL[x.status]}</span>
                                    </button>
                                    <button type="button" className="rmt-icon" aria-label={`Close ${tabKind(x).toLowerCase()} ${label}`} title="Close tab (Alt+Shift+W closes the active tab)" onClick={() => onClose(x.key)}><Icon name="close" size={13} /></button>
                                </div>
                            );
                        })}
                    </div>
                    {active ? <button type="button" className="rmt-pill" aria-label="Reconnect active session" title="Reconnect active session" disabled={active.status === 'connecting'} onClick={() => onReconnect(active)}><Icon name="refresh" /></button> : null}
                    {active && onSplit ? <button type="button" className="rmt-pill" aria-label="Split view" aria-pressed={paneKeys.length > 1} title={paneKeys.length > 1 ? 'Close split (both sessions stay open)' : 'Split view: show two sessions side by side'} onClick={onSplit}><Icon name="split" /></button> : null}
                    {active ? <button type="button" className="rmt-pill" aria-label={`Duplicate ${tabKind(active)} tab for ${active.host.name}`} title="Duplicate active tab" onClick={() => onNewSession(active)}><Icon name="plus" /></button> : null}
                    <button type="button" className="rmt-pill" aria-label="All tabs" title="All tabs" aria-expanded={allTabs !== null} onClick={e => setAllTabs(allTabs ? null : e.currentTarget)}><Icon name="down" /></button>
                    {allTabs ? (
                        <Popover anchor={allTabs} label="All tabs" className="rmt-tabmenu" onClose={() => setAllTabs(null)}>
                            {tabs.map(x => (
                                <button key={x.key} type="button" aria-current={x.key === activeKey ? 'true' : undefined} title={x.target} onClick={() => { setAllTabs(null); onSelect(x.key); }}>
                                    <Icon name={tabIcon(x)} size={14} />{tabDot(x)}
                                    <span className="rmt-truncate">{x.host.name}{x.ordinal > 1 ? ` (${x.ordinal})` : ''}</span>
                                    <span className="rmt-muted" style={{ marginLeft: 'auto', flex: 'none' }}>{tabKind(x)}</span>
                                </button>
                            ))}
                        </Popover>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}

type SidePill = 'all' | 'pinned' | 'ssh' | 'rdpvnc';

const SIDE_KEY = 'rmt_side_w';
const SIDE_MIN = 200, SIDE_MAX = 420, SIDE_DEFAULT = 260;
const clampSide = (width: number) => Math.round(Math.min(SIDE_MAX, Math.max(SIDE_MIN, width)));
const storedSide = () => {
    try { const value = Number(window.localStorage.getItem(SIDE_KEY)); return value ? clampSide(value) : SIDE_DEFAULT; } catch { return SIDE_DEFAULT; }
};

/**
 * Sizes the page from the space the host actually leaves (its offset and ancestors' bottom padding), independent of scroll.
 * Returns whether the workspace should be a fixed-height column; narrow or very short windows keep normal page scrolling.
 */
function useFitViewport(rootRef: { current: HTMLDivElement | null }, view: ViewId) {
    const [fit, setFit] = useState(false);
    useLayoutEffect(() => {
        const root = rootRef.current;
        if (!root) return undefined;
        const measure = () => {
            const shell = root.querySelector<HTMLElement>(':scope > .rmt-shell');
            if (!shell) return;
            let below = 0;
            let scrolled = window.scrollY;
            for (let el = root.parentElement; el && el !== document.documentElement; el = el.parentElement) {
                const css = getComputedStyle(el);
                below += (parseFloat(css.paddingBottom) || 0) + (parseFloat(css.borderBottomWidth) || 0) + (parseFloat(css.marginBottom) || 0);
                if (el !== document.body) scrolled += el.scrollTop;
            }
            const available = Math.floor(window.innerHeight - (root.getBoundingClientRect().top + scrolled) - below);
            root.style.setProperty('--rmt-h', `${available}px`);
            const header = shell.getBoundingClientRect().top - root.getBoundingClientRect().top;
            root.style.setProperty('--rmt-side-h', `${Math.max(350, Math.floor(available - header))}px`);
            setFit(view === 'workspace' && root.clientWidth > 860 && available >= 360);
        };
        const observer = new ResizeObserver(measure);
        observer.observe(document.body);
        observer.observe(root);
        window.addEventListener('resize', measure);
        measure();
        return () => { observer.disconnect(); window.removeEventListener('resize', measure); };
    }, [rootRef, view]);
    return fit;
}

function HostsSidebar({ hosts, folders, openHosts, activeHostId, busy, width, onWidth, onResizing, onAddHost, onAddFolder, onEditFolder, onDeleteFolder, onOpenHost, onTerminal, onFiles, onDocker,
    onEditHost, onLaunch, onProbe, onProbeAll, onPin, onCopyCli, onDeleteHost, onQuick, onSshConfig, onExportJson, onImport }: {
    hosts: Host[]; folders: Folder[]; openHosts: Map<string, number>; activeHostId: string | null; busy: string | null;
    width: number; onWidth: (width: number) => void; onResizing: (resizing: boolean) => void;
    onAddHost: (folderId: string) => void; onAddFolder: (parentId: string) => void; onEditFolder: (f: Folder) => void; onDeleteFolder: (f: Folder) => void;
    onOpenHost: (h: Host) => void; onTerminal: (h: Host, forceNew?: boolean) => void; onFiles: (h: Host, forceNew?: boolean) => void; onDocker: (h: Host, forceNew?: boolean) => void;
    onEditHost: (h: Host) => void; onLaunch: (h: Host) => void; onProbe: (h: Host) => void; onPin: (h: Host) => void; onCopyCli: (h: Host) => void; onDeleteHost: (h: Host) => void;
    onProbeAll: () => void;
    onQuick: () => void; onSshConfig: () => void; onExportJson: () => void; onImport: () => void;
}) {
    const [search, setSearch] = useState('');
    const [pill, setPill] = useState<SidePill>('all');
    const [env, setEnv] = useState('all');
    const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
    const [menu, setMenu] = useState<PopoverState>(null);
    const drag = useRef<{ x: number; width: number } | null>(null);
    const endDrag = () => { drag.current = null; onResizing(false); };
    const flip = (key: string, anchor: HTMLButtonElement) => setMenu(menu?.key === key ? null : { key, anchor });
    const toggle = (key: string) => setCollapsed(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });

    const needle = search.trim().toLowerCase();
    const filtering = needle !== '' || pill !== 'all' || env !== 'all';
    const folderIds = useMemo(() => new Set(folders.map(f => f.id)), [folders]);
    const flat = useMemo(() => flattenFolders(folders), [folders]);
    const parentMap = useMemo(() => new Map(folders.map(f => [f.id, f.parentId])), [folders]);
    const shown = useMemo(() => hosts.filter(h => {
        if (pill === 'pinned' && !h.pinned) return false;
        if (pill === 'ssh' && h.protocol !== 'ssh') return false;
        if (pill === 'rdpvnc' && h.protocol !== 'rdp' && h.protocol !== 'vnc') return false;
        if (env !== 'all' && h.environment !== env) return false;
        return !needle || [h.name, h.hostname, h.username, h.notes, ...h.tags].some(v => v.toLowerCase().includes(needle));
    }), [hosts, pill, env, needle]);
    const byFolder = useMemo(() => {
        const map = new Map<string | null, Host[]>();
        for (const h of shown) {
            const key = h.folderId && folderIds.has(h.folderId) ? h.folderId : null;
            const list = map.get(key);
            if (list) list.push(h); else map.set(key, [h]);
        }
        for (const list of map.values()) list.sort((a, b) => a.name.localeCompare(b.name));
        return map;
    }, [shown, folderIds]);
    const subtree = useMemo(() => {
        const map = new Map<string, number>();
        for (const f of flat) { let n = 0; for (const id of descendantIds(folders, f.id)) n += byFolder.get(id)?.length ?? 0; map.set(f.id, n); }
        return map;
    }, [flat, folders, byFolder]);
    const pinned = useMemo(() => shown.filter(h => h.pinned).sort((a, b) => a.name.localeCompare(b.name)), [shown]);
    const hiddenByAncestor = (f: Folder) => {
        let parent = f.parentId; let guard = 0;
        while (parent && guard++ < 16) { if (collapsed.has(parent)) return true; parent = parentMap.get(parent) ?? null; }
        return false;
    };
    const uncategorized = byFolder.get(null) ?? [];

    const hostRow = (h: Host, depth: number, prefix: string) => {
        const open = openHosts.get(h.id) ?? 0;
        const user = effectiveUser(h);
        const prefixText = h.protocol === 'ssh' || h.protocol === 'sftp' ? user : h.protocol.toUpperCase();
        const address = `${prefixText ? (h.protocol === 'ssh' || h.protocol === 'sftp' ? '@' : ' · ') : ''}${bare(h.hostname)}`;
        const key = prefix + h.id;
        const menuOpen = menu?.key === key;
        const pick = (fn: (host: Host) => void) => () => { setMenu(null); fn(h); };
        return (
            <div key={key}>
                <div className="rmt-hrow" data-menu={menuOpen} aria-current={activeHostId === h.id ? 'true' : undefined} style={{ paddingLeft: 6 + Math.min(depth, 4) * 10 }}>
                    <button type="button" className="rmt-hmain" onClick={() => onOpenHost(h)}
                        title={`${h.name}\n${statusOf(h).label}${h.lastCheckedAt ? ` · checked ${ago(h.lastCheckedAt)}` : ''}\n${h.protocol.toUpperCase()} ${bare(h.hostname)}:${h.port}`}>
                        <StatusDot host={h} />
                        <span className="rmt-hname">
                            <span className="rmt-hline"><HostIcon host={h} size={13} /><span className="rmt-truncate">{h.pinned && <Icon name="pin" size={14} />} {h.name}</span>{open > 0 ? <span className="rmt-count" title={`${open} open session${open === 1 ? '' : 's'}`}>{open}</span> : null}</span>
                            <span className="rmt-hsub rmt-mono"><span className="rmt-truncate">{prefixText}</span><span className="rmt-haddr rmt-truncate">{address}</span></span>
                        </span>
                        {h.protocol !== 'ssh' ? <span className="rmt-ptag rmt-tone" style={tone(PROTOCOL_COLOR[h.protocol])}>{h.protocol.toUpperCase()}</span> : null}
                    </button>
                    <span className="rmt-hact">
                        {h.protocol === 'ssh' ? <button type="button" className="rmt-icon rmt-mono" aria-label={`Open terminal for ${h.name}`} title="Terminal" onClick={() => onTerminal(h)}><Icon name="terminal" /></button> : null}
                        {h.protocol === 'ssh' || h.protocol === 'sftp' ? <button type="button" className="rmt-icon" aria-label={`Open files for ${h.name}`} title="Files" onClick={() => onFiles(h)}><Icon name="folder" /></button> : null}
                        {h.protocol === 'ssh' ? <button type="button" className="rmt-icon" aria-label={`Open Docker for ${h.name}`} title="Docker" onClick={() => onDocker(h)}><Icon name="docker" /></button> : null}
                        <button type="button" className="rmt-icon" aria-label={`More actions for ${h.name}`} aria-expanded={menuOpen} title="Edit / Launch / Probe" onClick={e => setMenu(menuOpen ? null : { key, anchor: e.currentTarget })}><Icon name="more" /></button>
                    </span>
                </div>
                {menu && menuOpen ? (
                    <Popover anchor={menu.anchor} label={`Actions for ${h.name}`} onClose={() => setMenu(null)}>
                        {h.protocol === 'ssh' || h.protocol === 'sftp' ? (
                            <>
                                <button type="button" className="app-secondary-button" onClick={pick(host => onTerminal(host, true))}>New SSH</button>
                                <button type="button" className="app-secondary-button" onClick={pick(host => onFiles(host, true))}>New Files</button>
                                {h.protocol === 'ssh' ? <button type="button" className="app-secondary-button" onClick={pick(host => onDocker(host, true))}>New Docker</button> : null}
                            </>
                        ) : null}
                        <button type="button" className="app-secondary-button" onClick={pick(onEditHost)}>Edit</button>
                        <button type="button" className="app-secondary-button" disabled={busy === `c:${h.id}`} onClick={pick(onLaunch)}>{h.protocol === 'ssh' ? 'Launch (OS SSH)' : h.protocol === 'rdp' ? 'Launch (.rdp)' : 'Launch'}</button>
                        <button type="button" className="app-secondary-button" disabled={busy === `p:${h.id}`} onClick={pick(onProbe)}>{busy === `p:${h.id}` ? 'Probing…' : 'Probe'}</button>
                        <button type="button" className="app-secondary-button" onClick={pick(onPin)}><Icon name="pin" /> {h.pinned ? 'Unpin' : 'Pin'}</button>
                        <button type="button" className="app-secondary-button" onClick={pick(onCopyCli)}>Copy CLI</button>
                        <button type="button" className="app-secondary-button rmt-danger" onClick={pick(onDeleteHost)}>Delete</button>
                    </Popover>
                ) : null}
            </div>
        );
    };

    const sectionHead = (key: string, label: string, count: number, color?: string) => (
        <div className="rmt-frow">
            <button type="button" className="rmt-fmain" aria-expanded={!collapsed.has(key)} onClick={() => toggle(key)}>
                <span className="rmt-caret" aria-hidden="true"><Icon size={14} name={collapsed.has(key) ? 'right' : 'down'} /></span>
                {color ? <span className="rmt-dot" style={{ background: color }} /> : null}
                {key === '__pinned' && <Icon name="pin" size={14} />}<span className="rmt-truncate">{label}</span><b>{count}</b>
            </button>
        </div>
    );

    return (
        <div className="rmt-sidewrap">
        <aside className="app-panel rmt-side" aria-label="Hosts explorer">
            <div className="rmt-sbar">
                <input className="app-input" type="search" placeholder="Search hosts..." aria-label="Search hosts" value={search} onChange={e => setSearch(e.target.value)} />
                <button type="button" className="rmt-pill rmt-filter" data-on={pill !== 'all' || env !== 'all'} aria-label={pill !== 'all' || env !== 'all' ? 'Filter hosts (active)' : 'Filter hosts'} title="Filter hosts"
                    aria-expanded={menu?.key === 'filter'} onClick={e => flip('filter', e.currentTarget)}><Icon name="filter" size={14} /></button>
                <button type="button" className="app-primary-button" aria-expanded={menu?.key === 'new'} onClick={e => flip('new', e.currentTarget)}><Icon name="plus" size={14} /> New</button>
            </div>
            {menu?.key === 'filter' ? (
                <Popover anchor={menu.anchor} label="Filter hosts" onClose={() => setMenu(null)}>
                    {([['all', 'All'], ['pinned', 'Pinned'], ['ssh', 'SSH'], ['rdpvnc', 'RDP/VNC']] as const).map(([id, label]) => (
                        <button key={id} type="button" aria-pressed={pill === id} onClick={() => setPill(id)}>{label}</button>
                    ))}
                    <select className="app-input" aria-label="Environment" value={env} onChange={e => setEnv(e.target.value)}>
                        <option value="all">All environments</option>
                        {ENVIRONMENTS.map(x => <option key={x} value={x}>{x[0]!.toUpperCase() + x.slice(1)}</option>)}
                    </select>
                </Popover>
            ) : null}
            {menu?.key === 'new' ? (
                <Popover anchor={menu.anchor} label="New" onClose={() => setMenu(null)}>
                    <button type="button" onClick={() => { setMenu(null); onAddHost(''); }}><Icon name="plus" /> New Host</button>
                    <button type="button" onClick={() => { setMenu(null); onAddFolder(''); }}><Icon name="newFolder" /> New Folder</button>
                    <button type="button" onClick={() => { setMenu(null); onQuick(); }}><Icon name="bolt" /> Quick Connect</button>
                </Popover>
            ) : null}

            <div className="rmt-tree" role="tree" aria-label="Hosts">
                {hosts.length === 0 ? <p className="rmt-muted" style={{ fontSize: 12, margin: 0, padding: 8 }}>No hosts yet. Use + New or Quick Connect.</p> : null}
                {hosts.length > 0 && shown.length === 0 ? <p className="rmt-muted" style={{ fontSize: 12, margin: 0, padding: 8 }}>No hosts match these filters.</p> : null}

                {pinned.length > 0 ? (
                    <div role="group">
                        {sectionHead('__pinned', 'Pinned', pinned.length)}
                        {!collapsed.has('__pinned') ? pinned.map(h => hostRow(h, 1, 'pin:')) : null}
                    </div>
                ) : null}

                {flat.map(f => {
                    if (hiddenByAncestor(f)) return null;
                    const count = subtree.get(f.id) ?? 0;
                    if (filtering && count === 0) return null;
                    const isCollapsed = collapsed.has(f.id);
                    const own = byFolder.get(f.id) ?? [];
                    return (
                        <div key={f.id} role="group">
                            <div className="rmt-frow" style={{ paddingLeft: Math.min(f.depth, 4) * 10 }}>
                                <button type="button" className="rmt-fmain" aria-expanded={!isCollapsed} onClick={() => toggle(f.id)} title={f.name}>
                                    <span className="rmt-caret" aria-hidden="true"><Icon size={14} name={isCollapsed ? 'right' : 'down'} /></span>
                                    <span className="rmt-dot" style={{ background: f.color }} />
                                    <span className="rmt-truncate">{f.name}</span><b>{count}</b>
                                </button>
                                <span className="rmt-hact">
                                    <button type="button" className="rmt-icon" aria-label={`Add host to ${f.name}`} title="Add host" onClick={() => onAddHost(f.id)}>＋</button>
                                    <button type="button" className="rmt-icon" aria-label={`Add sub-folder to ${f.name}`} title="Add sub-folder" onClick={() => onAddFolder(f.id)}>⊞</button>
                                    <button type="button" className="rmt-icon" aria-label={`Edit ${f.name}`} title="Edit folder" onClick={() => onEditFolder(f)}><Icon name="edit" /></button>
                                    <button type="button" className="rmt-icon" aria-label={`Delete ${f.name}`} title="Delete folder" onClick={() => onDeleteFolder(f)}><Icon name="close" /></button>
                                </span>
                            </div>
                            {!isCollapsed ? own.map(h => hostRow(h, f.depth + 1, 'f:')) : null}
                        </div>
                    );
                })}

                {uncategorized.length > 0 ? (
                    <div role="group">
                        {folders.length > 0 ? sectionHead('__none', 'Uncategorized', uncategorized.length, '#94a3b8') : null}
                        {folders.length === 0 || !collapsed.has('__none') ? uncategorized.map(h => hostRow(h, folders.length > 0 ? 1 : 0, 'u:')) : null}
                    </div>
                ) : null}
            </div>

            <div className="rmt-sfoot">
                <button type="button" className="app-secondary-button" onClick={onQuick}><Icon name="bolt" /> Quick Connect</button>
                <button type="button" className="app-secondary-button" aria-label="Import and export" title="SSH config, import / export" aria-expanded={menu?.key === 'io'} onClick={e => flip('io', e.currentTarget)}><Icon name="more" /></button>
            </div>
            {menu?.key === 'io' ? (
                <Popover anchor={menu.anchor} label="Import and export" onClose={() => setMenu(null)}>
                    <button type="button" disabled={busy === 'probe-all' || hosts.length === 0} onClick={() => { setMenu(null); onProbeAll(); }}><Icon name="refresh" /> {busy === 'probe-all' ? 'Probing…' : 'Probe all'}</button>
                    <button type="button" disabled={busy === 'x:hosts/export/ssh-config'} onClick={() => { setMenu(null); onSshConfig(); }}><Icon name="download" /> SSH Config</button>
                    <button type="button" onClick={() => { setMenu(null); onExportJson(); }}><Icon name="download" /> Export JSON</button>
                    <button type="button" disabled={busy === 'import'} onClick={() => { setMenu(null); onImport(); }}><Icon name="upload" /> Import JSON</button>
                </Popover>
            ) : null}
        </aside>
        <div className="rmt-resize" role="separator" tabIndex={0} aria-orientation="vertical" aria-label="Resize hosts sidebar" title="Drag to resize · double-click to reset"
            aria-valuemin={SIDE_MIN} aria-valuemax={SIDE_MAX} aria-valuenow={width}
            onPointerDown={e => {
                if (e.button !== 0) return;
                e.preventDefault();
                e.currentTarget.setPointerCapture(e.pointerId);
                drag.current = { x: e.clientX, width };
                onResizing(true);
            }}
            onPointerMove={e => { if (drag.current) onWidth(drag.current.width + e.clientX - drag.current.x); }}
            onPointerUp={endDrag} onLostPointerCapture={endDrag}
            onDoubleClick={() => onWidth(SIDE_DEFAULT)}
            onKeyDown={e => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                e.preventDefault();
                onWidth(width + (e.key === 'ArrowLeft' ? -10 : 10));
            }} />
        </div>
    );
}

/* -------------------------------------------------------------------------- */
/* Page state                                                                 */
/* -------------------------------------------------------------------------- */

function RemotePage({ apiBase }: PageProps) {
    const base = apiBase || DEFAULT_API_BASE;
    /* The tab list left by an earlier visit, until restored or dismissed. */
    const [saved, setSaved] = useState(readWorkspace);
    const [view, setView] = useState<ViewId>(() => (saved ? 'workspace' : 'hosts'));
    const [sideOpen, setSideOpen] = useState(() => typeof window === 'undefined' || window.innerWidth >= 900);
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
    const [selHost, setSelHost] = useState<string | null>(null);
    const [snippetCategory, setSnippetCategory] = useState('all');
    const [snippetSearch, setSnippetSearch] = useState('');
    const [modal, setModal] = useState<
        | { kind: 'host'; host: Host | null; initial: HostDraft } | { kind: 'folder'; folder: Folder | null; parentId?: string } | { kind: 'quick' }
        | { kind: 'credential'; credential: Credential | null } | { kind: 'snippet'; snippet: Snippet | null }
        | { kind: 'delete'; label: string; run: () => Promise<void> } | null>(null);
    const importRef = useRef<HTMLInputElement>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    const fit = useFitViewport(rootRef, view);
    const [sideWidth, setSideWidth] = useState(storedSide);
    const [resizing, setResizing] = useState(false);
    const resizeSide = (width: number) => {
        const next = clampSide(width);
        setSideWidth(next);
        try { window.localStorage.setItem(SIDE_KEY, String(next)); } catch { /* storage blocked: width lasts for this visit */ }
    };
    const [tabs, setTabs] = useState<TermSession[]>([]);
    const [activeKey, setActiveKey] = useState<string | null>(null);
    const [, bump] = useReducer((n: number) => n + 1, 0);
    const tabsRef = useRef<TermSession[]>([]);
    tabsRef.current = tabs;
    /* Split view: the two tab keys side by side. `activeKey` is always the focused one. */
    const [split, setSplit] = useState<[string, string] | null>(null);
    const wide = useSplitViewport();
    const focusedRef = useRef<string | null>(null);
    /* Latest workspace for the leave handler: Files paths change without a page render. */
    const persistRef = useRef(() => {});
    persistRef.current = () => { if (tabsRef.current.length > 0) writeWorkspace(tabsRef.current, activeKey, split); };
    useEffect(() => { persistRef.current(); }, [tabs, activeKey, split]);
    useEffect(() => {
        const hide = () => { persistRef.current(); for (const s of tabsRef.current) s.dispose(); };
        window.addEventListener('pagehide', hide);
        return () => { window.removeEventListener('pagehide', hide); hide(); };
    }, []);

    const hasActiveSession = tabs.some(x => x.status === 'connected' || x.status === 'connecting');
    useEffect(() => {
        if (!hasActiveSession) return undefined;
        const warn = (e: BeforeUnloadEvent) => {
            if (Date.now() < leaveBypassUntil) return;
            persistRef.current();
            e.preventDefault(); e.returnValue = '';
        };
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, [hasActiveSession]);

    const say = useCallback((kind: 'error' | 'info', text: string) => setToast({ kind, text }), []);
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
    useEffect(() => { if (view === 'audit') void loadAudit(); }, [view, loadAudit]);
    useEffect(() => {
        if (view === 'hosts' && selHost && !loading) document.getElementById(`rmt-card-${selHost}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, [view, selHost, loading]);

    const run = useCallback(async (key: string, work: () => Promise<void>) => {
        setBusy(key);
        try { await work(); } catch (e) { say('error', describeError(e)); } finally { setBusy(null); }
    }, [say]);

    const folderById = useMemo(() => new Map(folders.map(f => [f.id, f])), [folders]);
    const allTags = useMemo(() => [...new Set(hosts.flatMap(h => h.tags))].sort(), [hosts]);
    const flatFolders = useMemo(() => flattenFolders(folders), [folders]);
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

    const activeTab = tabs.find(x => x.key === activeKey) ?? tabs[0] ?? null;
    focusedRef.current = activeTab?.key ?? null;
    const splitTabs = wide && split && activeTab && split.includes(activeTab.key) ? split.flatMap(key => tabs.filter(x => x.key === key)) : [];
    const panes = splitTabs.length === 2 ? splitTabs : activeTab ? [activeTab] : [];
    /* Only one session dialog at a time: the focused pane's first, else the other pane's. */
    const authTab = activeTab?.status === 'auth' ? activeTab : panes.find(x => x.status === 'auth') ?? activeTab;
    const openHosts = useMemo(() => {
        const map = new Map<string, number>();
        for (const t of tabs) map.set(t.host.id, (map.get(t.host.id) ?? 0) + 1);
        return map;
    }, [tabs]);

    const patchHost = (updated: Host) => setHosts(current => current.map(h => (h.id === updated.id ? updated : h)));

    const connect = (host: Host) => run(`c:${host.id}`, async () => {
        const launch = await api<Launch>(base, `hosts/${host.id}/launch`, 'POST');
        patchHost(launch.host);
        await openLaunch(base, launch);
        say('info', host.protocol === 'rdp' ? `Downloaded ${host.name}.rdp` : `Launching ${launch.uri}`);
    });

    /** Focuses a tab; in split view a tab that is not on screen replaces the focused pane's. */
    const showTab = (key: string) => {
        const from = focusedRef.current;
        if (key !== from) setSplit(cur => (cur && !cur.includes(key) ? [cur[0] === from ? key : cur[0], cur[1] === from ? key : cur[1]] : cur));
        focusedRef.current = key;
        setActiveKey(key);
    };
    const addTab = (s: TermSession) => {
        tabsRef.current = [...tabsRef.current, s];
        setTabs(tabsRef.current); showTab(s.key); setView('workspace');
    };
    const focusTab = (key: string) => {
        showTab(key); setView('workspace');
        if (split?.includes(key)) requestAnimationFrame(() => tabsRef.current.find(x => x.key === key)?.handle?.focus());
    };
    const openTerminal = (host: Host, forceNew = false) => {
        const existing = forceNew ? undefined : tabsRef.current.find(x => x.mode === 'ssh' && x.host.id === host.id);
        if (existing) { focusTab(existing.key); return; }
        const s = new TermSession(host, bump, 'ssh');
        addTab(s);
        void s.connect();
    };
    /** Files tab: reuses a live Terminal tab's SSH session (no re-auth); otherwise opens its own `mode: 'sftp'` session. */
    const openFiles = (host: Host, from?: TermSession, forceNew = false) => {
        if (forceNew) {
            const s = new TermSession(host, bump, 'sftp');
            if (from?.fmPath) s.fmPath = from.fmPath;
            addTab(s);
            void s.connect();
            return;
        }
        const list = tabsRef.current;
        const src = from ?? list.find(x => x.mode === 'ssh' && x.host.id === host.id && x.status === 'connected' && x.sessionId !== null);
        const live = src && src.status === 'connected' && src.sessionId !== null ? src : null;
        const existing = list.find(x => x.mode === 'sftp' && x.host.id === host.id);
        if (existing) {
            if (live && existing.sessionId === null && existing.status !== 'connecting' && existing.status !== 'auth') existing.adopt(live.sessionId!, live.target);
            focusTab(existing.key); return;
        }
        const s = new TermSession(host, bump, 'sftp');
        addTab(s);
        if (live) s.adopt(live.sessionId!, live.target); else void s.connect();
    };
    /** Docker tab: focuses an existing Docker tab for this host, or opens its own SFTP-mode SSH session (no PTY/SSE). */
    const openDocker = (host: Host, from?: TermSession, forceNew = false) => {
        void from;
        const existing = forceNew ? undefined : tabsRef.current.find(x => x.mode === 'docker' && x.host.id === host.id);
        if (existing) { focusTab(existing.key); return; }
        const s = new TermSession(host, bump, 'docker');
        addTab(s);
        void s.connect();
    };
    const closeTab = (key: string) => {
        const list = tabsRef.current;
        const index = list.findIndex(x => x.key === key);
        list[index]?.dispose();
        const rest = list.filter(x => x.key !== key);
        tabsRef.current = rest;
        setTabs(rest);
        if (rest.length === 0) { clearWorkspace(); setSaved(null); }
        const partner = split?.includes(key) ? split[split[0] === key ? 1 : 0] : null;
        if (partner) setSplit(null);
        setActiveKey(current => (current === key ? partner ?? rest[Math.max(0, index - 1)]?.key ?? null : current));
    };
    /** Closing the split keeps both sessions. Opening it with a single tab adds Files beside a terminal, or a terminal beside anything else. */
    const toggleSplit = () => {
        if (split && splitTabs.length === 2) { setSplit(null); return; }
        if (!activeTab) return;
        const left = activeTab.key;
        const at = tabsRef.current.findIndex(x => x.key === left);
        let right = (tabsRef.current[at + 1] ?? tabsRef.current[at - 1])?.key;
        setSplit(null);
        if (!right) {
            if (activeTab.mode === 'ssh') openFiles(activeTab.host, activeTab); else openTerminal(activeTab.host);
            right = tabsRef.current[tabsRef.current.length - 1]?.key;
        }
        if (right && right !== left) setSplit([left, right]);
        setView('workspace');
    };
    const reconnectTab: ReconnectFn = (s, creds) => { showTab(s.key); void s.connect(creds); };
    /* Saved tabs whose host still exists and still supports that kind of tab. */
    const restorable = (saved?.tabs ?? []).flatMap((tab, index) => {
        const host = hosts.find(h => h.id === tab.hostId);
        return host && (host.protocol === 'ssh' || (tab.mode === 'sftp' && host.protocol === 'sftp')) ? [{ tab, host, index }] : [];
    });
    const restoreTabs = () => {
        if (!saved || tabsRef.current.length > 0 || restorable.length === 0) return;
        const opened = restorable.map(({ tab, host, index }) => {
            const s = new TermSession(host, bump, tab.mode);
            if (tab.mode === 'sftp' && typeof tab.fmPath === 'string') s.fmPath = tab.fmPath;
            return { s, index };
        });
        const keyAt = (index: number | undefined) => opened.find(x => x.index === index)?.s.key;
        const pair = saved.splitIndex;
        const left = keyAt(pair?.[0]); const right = keyAt(pair?.[1]);
        const active = keyAt(saved.activeIndex) ?? opened[0]!.s.key;
        tabsRef.current = opened.map(x => x.s);
        focusedRef.current = active;
        setTabs(tabsRef.current); setActiveKey(active);
        setSplit(left && right && left !== right ? [left, right] : null);
        setSaved(null); setView('workspace');
        for (const { s } of opened) void s.connect();
    };
    const dismissRestore = () => { clearWorkspace(); setSaved(null); };

    /* Alt+PageDown / Alt+] next, Alt+PageUp / Alt+[ previous, Alt+Shift+W close. Captured so the terminal never sends them. */
    useEffect(() => {
        if (view !== 'workspace' || tabs.length === 0) return undefined;
        const onKey = (e: KeyboardEvent) => {
            if (!e.altKey || e.ctrlKey || e.metaKey || e.getModifierState('AltGraph') || rootRef.current?.querySelector('dialog[open]')) return;
            const close = e.shiftKey && e.code === 'KeyW';
            const step = e.shiftKey ? 0 : e.code === 'PageDown' || e.code === 'BracketRight' ? 1 : e.code === 'PageUp' || e.code === 'BracketLeft' ? -1 : 0;
            const key = focusedRef.current;
            const at = tabsRef.current.findIndex(x => x.key === key);
            if ((!close && !step) || !key || at < 0) return;
            e.preventDefault(); e.stopPropagation();
            if (close) { if (!e.repeat) closeTab(key); return; }
            const next = tabsRef.current[(at + step + tabsRef.current.length) % tabsRef.current.length]!;
            if (next.key === key) return;
            // Otherwise the pane being left keeps DOM focus and keystrokes.
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
            focusTab(next.key);
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    });

    const showInHosts = (host: Host) => {
        setFilter('all'); setSearch(''); setEnv('all'); setTag('all'); setFolderSel(null); setSelHost(host.id); setView('hosts');
    };
    const openHost = (host: Host) => {
        if (host.protocol === 'ssh') openTerminal(host);
        else if (host.protocol === 'sftp') openFiles(host);
        else showInHosts(host);
    };
    const copyCli = (host: Host) => { void copyText(cliFor(host)).then(ok => say(ok ? 'info' : 'error', ok ? 'Copied CLI command.' : 'Copy failed — select the command manually.')); };
    const probe = (host: Host) => run(`p:${host.id}`, async () => patchHost((await api<{ host: Host }>(base, `hosts/${host.id}/probe`, 'POST')).host));
    const probeMany = (ids: string[]) => run('probe-all', async () => {
        for (let i = 0; i < ids.length; i += 8) {
            const result = await api<{ hosts: Host[] }>(base, 'hosts/probe-batch', 'POST', { ids: ids.slice(i, i + 8) });
            setHosts(current => current.map(h => result.hosts.find(r => r.id === h.id) ?? h));
        }
        say('info', `Probed ${ids.length} host${ids.length === 1 ? '' : 's'}.`);
    });
    const probeVisible = () => probeMany(visible.map(h => h.id));
    const probeAll = () => probeMany(hosts.map(h => h.id));
    const togglePin = (host: Host) => run(`pin:${host.id}`, async () => patchHost((await api<{ host: Host }>(base, `hosts/${host.id}`, 'PUT', { pinned: !host.pinned })).host));

    const saveHost = async (existing: Host | null, draft: HostDraft) => {
        const body = {
            name: draft.name.trim(), hostname: draft.hostname.trim(), port: draft.port, protocol: draft.protocol, username: draft.username.trim(), icon: draft.icon,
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
    const deleteFolder = (folder: Folder) => setModal({
        kind: 'delete', label: `folder “${folder.name}” (its hosts and sub-folders move up one level)`,
        run: async () => { await api(base, `folders/${folder.id}`, 'DELETE'); if (folderSel === folder.id) setFolderSel(null); await loadCore(); },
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

    const hostSummary = `${hosts.length} hosts · ${hosts.filter(h => h.lastStatus === 'online').length} online`;

    return (
        <div ref={rootRef} className="rmt" data-plugin-extension="remote-home" data-view={view} data-fit={fit}>
            <style>{CSS}</style>
            {view !== 'workspace' ? (
                <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8, flexWrap: 'wrap' }}>
                    <div>
                        <h1 style={{ margin: 0, fontSize: 22 }}>Remote Access</h1>
                        <p className="rmt-muted" style={{ margin: 0, fontSize: 13 }}>Manage hosts, check reachability, open terminals and browse files over SFTP.</p>
                    </div>
                    <span className="rmt-muted" style={{ fontSize: 12 }}>{hostSummary}</span>
                </header>
            ) : null}
            {toast ? <div style={{ marginBottom: 10 }}><Note kind={toast.kind}>{toast.text}</Note></div> : null}
            <input ref={importRef} type="file" accept="application/json,.json" hidden onChange={e => { importFile(e.target.files?.[0]); e.target.value = ''; }} />

            <div className="rmt-shell" data-side={sideOpen ? 'open' : 'closed'} data-resizing={resizing} style={{ '--rmt-side-w': `${sideWidth}px` } as CSSProperties}>
                <HostsSidebar hosts={hosts} folders={folders} openHosts={openHosts} activeHostId={view === 'workspace' ? activeTab?.host.id ?? null : null} busy={busy}
                    width={sideWidth} onWidth={resizeSide} onResizing={setResizing}
                    onAddHost={folderId => setModal({ kind: 'host', host: null, initial: emptyDraft(folderId) })}
                    onAddFolder={parentId => setModal({ kind: 'folder', folder: null, parentId })}
                    onEditFolder={folder => setModal({ kind: 'folder', folder })} onDeleteFolder={deleteFolder}
                    onOpenHost={openHost} onTerminal={(host, forceNew) => openTerminal(host, forceNew)} onFiles={(host, forceNew) => openFiles(host, undefined, forceNew)}
                    onDocker={(host, forceNew) => openDocker(host, undefined, forceNew)}
                    onEditHost={host => setModal({ kind: 'host', host, initial: draftFromHost(host) })}
                    onLaunch={host => void connect(host)} onProbe={host => void probe(host)} onProbeAll={() => void probeAll()} onPin={host => void togglePin(host)}
                    onCopyCli={copyCli} onDeleteHost={deleteHost}
                    onQuick={() => setModal({ kind: 'quick' })}
                    onSshConfig={() => void exportFile('hosts/export/ssh-config', 'sidecar-ssh-config.txt')}
                    onExportJson={() => void exportFile('hosts/export/json', 'sidecar-remote-hosts.json')}
                    onImport={() => importRef.current?.click()} />

                <section className="rmt-main" aria-label="Remote content">
                    <WorkspaceBar tabs={tabs} activeKey={activeTab?.key ?? null} paneKeys={panes.map(x => x.key)} onSplit={wide ? toggleSplit : undefined} view={view} sideOpen={sideOpen} hostSummary={hostSummary} onToggleSide={() => setSideOpen(v => !v)}
                        onSelect={focusTab} onClose={closeTab} onReconnect={reconnectTab}
                        onNewSession={s => (s.mode === 'sftp' ? openFiles(s.host, s, true) : s.mode === 'docker' ? openDocker(s.host, s, true) : openTerminal(s.host, true))} onView={setView} />

                    {loading && view !== 'workspace' ? <div className="app-panel" style={panelPad}>Loading…</div> : null}

                    {view === 'workspace' ? (
                        activeTab && authTab ? (
                            <>
                                <div className="rmt-panes" data-split={panes.length > 1}>
                                    {panes.map(tab => {
                                        const focused = tab.key === activeTab.key;
                                        const take = () => { if (!focused) showTab(tab.key); };
                                        return (
                                            <div key={tab.key} className="rmt-pane" data-focus={focused} role={panes.length > 1 ? 'group' : undefined}
                                                aria-label={panes.length > 1 ? `${tabKind(tab)} pane: ${tab.host.name}` : undefined} onPointerDownCapture={take} onFocusCapture={take}>
                                                {tab.mode === 'sftp'
                                                    ? <FileManagerView s={tab} focused={focused} onTerminal={host => openTerminal(host)} onDocker={host => openDocker(host)} onReconnect={reconnectTab} />
                                                    : tab.mode === 'docker'
                                                        ? <DockerView s={tab} onTerminal={host => openTerminal(host)} onFiles={s => openFiles(s.host, s)} onReconnect={reconnectTab} />
                                                        : <TerminalWorkspace s={tab} focused={focused} split={panes.length > 1} onSplit={wide ? toggleSplit : undefined} snippets={snippets} onReconnect={reconnectTab}
                                                            onFiles={s => openFiles(s.host, s)} onDocker={s => openDocker(s.host, s)} onDuplicate={host => openTerminal(host, true)} onAddSnippet={() => setView('snippets')}
                                                            onOsLaunch={host => void connect(host)} onCopyCli={copyCli} />}
                                            </div>
                                        );
                                    })}
                                </div>
                                <SessionModals key={authTab.key} s={authTab} onReconnect={reconnectTab} />
                            </>
                        ) : (
                            <WorkspaceWelcome hosts={hosts} restoreCount={restorable.length} onRestore={restoreTabs} onDismissRestore={dismissRestore} onQuick={() => setModal({ kind: 'quick' })} onBrowse={() => setView('hosts')}
                                onOpenHost={host => openTerminal(host)} onOpenFiles={host => openFiles(host)} />
                        )
                    ) : null}

                    {!loading && view === 'hosts' ? (
                        <>
                            <div className="rmt-bar">
                                <input className="app-input rmt-grow" type="search" placeholder="Search hosts, tags, notes…" aria-label="Search hosts" value={search} onChange={e => setSearch(e.target.value)} />
                                <select className="app-input" aria-label="Protocol" value={filter} onChange={e => setFilter(e.target.value as Filter)}>
                                    <option value="all">All protocols</option>
                                    <option value="pinned">Pinned</option>
                                    {PROTOCOLS.map(p => <option key={p} value={p}>{p.toUpperCase()}</option>)}
                                </select>
                                <select className="app-input" aria-label="Folder" value={folderSel ?? ''} onChange={e => setFolderSel(e.target.value || null)}>
                                    <option value="">All folders</option>
                                    {flatFolders.map(f => <option key={f.id} value={f.id}>{'  '.repeat(f.depth)}{f.name}</option>)}
                                    <option value="__none">Unfiled</option>
                                </select>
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
                                        <HostCard key={host.id} host={host} selected={selHost === host.id} folder={host.folderId ? folderById.get(host.folderId) ?? null : null}
                                            contactName={contactName(host.contactId)} ticketLabel={ticketLabel(host.ticketId)} busy={busy === `c:${host.id}` || busy === `p:${host.id}`}
                                            onConnect={() => (host.protocol === 'ssh' ? openTerminal(host) : host.protocol === 'sftp' ? openFiles(host) : void connect(host))}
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

                    {!loading && view === 'snippets' ? (
                        <SnippetsTab snippets={snippets} category={snippetCategory} search={snippetSearch} onCategory={setSnippetCategory} onSearch={setSnippetSearch}
                            onNew={() => setModal({ kind: 'snippet', snippet: null })} onEdit={snippet => setModal({ kind: 'snippet', snippet })}
                            onDelete={snippet => setModal({ kind: 'delete', label: `snippet “${snippet.name}”`, run: async () => { await api(base, `snippets/${snippet.id}`, 'DELETE'); setSnippets(c => c.filter(s => s.id !== snippet.id)); } })}
                            onCopied={ok => say(ok ? 'info' : 'error', ok ? 'Copied command.' : 'Copy failed.')} />
                    ) : null}

                    {!loading && view === 'credentials' ? (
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

                    {!loading && view === 'audit' ? (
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
                <FolderModal folders={folders} folder={modal.folder} parentId={modal.parentId} onClose={() => setModal(null)} onSave={async value => {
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
                        if (connectAfter) { if (saved.protocol === 'ssh') openTerminal(saved); else if (saved.protocol === 'sftp') openFiles(saved); else await connect(saved); } else say('info', `Saved ${saved.name}.`);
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
                <div className="rmt-h rmt-mono"><Icon name="terminal" /> Command preview</div>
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
                            <div title={host.name} style={{ fontWeight: 600, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{host.pinned && <Icon name="pin" size={14} />} {host.name}</div>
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
