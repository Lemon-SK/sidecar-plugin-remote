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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, DragEvent, FormEvent, ReactNode } from 'react';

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
        dialog.querySelector<HTMLElement>('input:not([type=hidden]), textarea, [data-cancel]')?.focus();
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

function HostCard({ host, folder, contactName, ticketLabel, busy, onConnect, onCopy, onProbe, onPin, onEdit, onDelete, onDownloadVnc }: {
    host: Host; folder: Folder | null; contactName: string | null; ticketLabel: string | null; busy: boolean;
    onConnect: () => void; onCopy: () => void; onProbe: () => void; onPin: () => void; onEdit: () => void; onDelete: () => void; onDownloadVnc: () => void;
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
            <div className="rmt-actions rmt-host-actions" style={{ marginTop: 0 }}>
                <button type="button" className="app-primary-button" disabled={busy} onClick={onConnect}>{host.protocol === 'rdp' ? 'Connect (.rdp)' : 'Connect'}</button>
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

type TabId = 'hosts' | 'snippets' | 'credentials' | 'audit';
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

            <div className="rmt-shell">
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
                        {([['hosts', 'Hosts'], ['snippets', 'Snippets'], ['credentials', 'Credentials Vault'], ['audit', 'Audit Log']] as const).map(([id, label]) => (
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
                                            onConnect={() => void connect(host)}
                                            onCopy={() => { void copyText(cliFor(host)).then(ok => say(ok ? 'info' : 'error', ok ? 'Copied CLI command.' : 'Copy failed — select the command manually.')); }}
                                            onProbe={() => void probe(host)} onPin={() => void togglePin(host)}
                                            onEdit={() => setModal({ kind: 'host', host, initial: draftFromHost(host) })} onDelete={() => deleteHost(host)}
                                            onDownloadVnc={() => void exportFile(`hosts/${host.id}/download/vnc`, 'host.vnc')} />
                                    ))}
                                </div>
                            )}
                        </>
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
                        if (connectAfter) await connect(saved); else say('info', `Saved ${saved.name}.`);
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
