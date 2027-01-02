/**
 * "Remote" — SERVER HALF (`server.ts`) of a standalone SDK 1.2 runtime plugin (`plugin.remote`).
 *
 * Bundled at install time and imported ONLY by the host's runtime server loader while the plugin is `enabled`. It may import
 * ONLY `zod` (no `node:*`, no app modules, no npm packages): everything else is a runtime global (`Bun.connect`, `fetch`,
 * `crypto`, `TextEncoder`, `URL`, `Response`).
 *
 * Host contract used here (all optional-chained, narrowed defensively):
 *  - `ctx.db.query(text, params)` — this plugin's private schema, UNQUALIFIED table names, one statement per call.
 *  - `ctx.secrets` — server-only secret store (<= 32 keys, <= 4096 bytes each). The credentials vault keeps its VALUES there
 *    under `cred_<id>`; a value is never read back, never logged, never returned. The browser only learns `hasSecret`.
 *  - `ctx.host.contacts.list` / `ctx.host.tickets.list` — read-only projections used by `GET link-options` (failure tolerant:
 *    a disabled Contacts/Tickets plugin simply yields an empty list).
 *  - `ctx.actor` ({ userId, securityLevel, displayName }) — established by the host, never by request input.
 *
 * Probes only ever target a STORED host (by id), never an arbitrary request-supplied address, so a `read` user cannot use the
 * probe as a general port scanner. Failures answer a fixed `{ error: '<code>' }` — no SQL text, no driver message, no secret.
 */
import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Host-provided context                                                      */
/* -------------------------------------------------------------------------- */

type SqlExecutor = {
    query<Row extends Record<string, unknown> = Record<string, unknown>>(
        text: string,
        params?: readonly unknown[],
    ): Promise<Row[]>;
};
type SqlDatabase = SqlExecutor & {
    transaction?<T>(work: (tx: SqlExecutor) => Promise<T>): Promise<T>;
};

type Actor = { userId?: string; id?: string; displayName?: string; securityLevel?: string } | null | undefined;

type Secrets = {
    has?: (key: string) => Promise<boolean>;
    set?: (key: string, value: string) => Promise<void>;
    delete?: (key: string) => Promise<boolean>;
};

type HostList = (options?: { limit?: number; offset?: number }) => Promise<unknown>;
type HostApi = {
    contacts?: { list?: HostList } | null;
    tickets?: { list?: HostList } | null;
} | null;

type RouteContext = {
    readonly params?: Record<string, string | undefined>;
    readonly query?: Record<string, string | undefined>;
    readonly body?: unknown;
    readonly actor?: Actor;
    readonly db?: SqlDatabase;
    readonly secrets?: Secrets;
    readonly host?: HostApi;
    readonly signal?: AbortSignal;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const asContext = (value: unknown): RouteContext => (isRecord(value) ? (value as RouteContext) : {});

/** Thrown inside handlers; the wrapper turns it into a fixed `{ error }` answer. */
class HttpError extends Error {
    constructor(readonly status: number, readonly code: string) {
        super(code);
    }
}

const reply = (body: unknown, status = 200) => ({ status, body });

/** Runs `work` inside ONE database transaction. Fails closed (503) when the host offers none: these paths need atomicity. */
const inTransaction = <T>(db: SqlDatabase, work: (tx: SqlExecutor) => Promise<T>): Promise<T> => {
    if (typeof db.transaction !== 'function') throw new HttpError(503, 'unavailable');
    return db.transaction(work);
};

/** Minimal async mutex: tasks run strictly one after another; a failing task never blocks the next. */
const createQueue = () => {
    let tail: Promise<unknown> = Promise.resolve();
    return <T>(work: () => Promise<T>): Promise<T> => {
        const run = tail.then(work, work);
        tail = run.catch(() => undefined);
        return run;
    };
};
const folderQueue = createQueue();
const credentialQueue = createQueue();

const actorId = (actor: Actor): string => {
    const id = actor?.userId ?? actor?.id;
    return typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : '';
};

const actorName = (actor: Actor): string => String(actor?.displayName ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120);

/** Wraps a handler: authenticates, maps thrown errors to fixed codes, never leaks driver text. */
const guarded = (handler: (ctx: RouteContext & { db: SqlDatabase }) => Promise<unknown>) => async (raw: unknown) => {
    const ctx = asContext(raw);
    if (!actorId(ctx.actor)) return reply({ error: 'unauthenticated' }, 401);
    if (!ctx.db) return reply({ error: 'unavailable' }, 503);
    try {
        return await handler(ctx as RouteContext & { db: SqlDatabase });
    } catch (error) {
        if (error instanceof HttpError) return reply({ error: error.code }, error.status);
        const code = isRecord(error) ? error.code : undefined;
        if (code === 'forbidden') return reply({ error: 'forbidden' }, 403);
        if (code === 'limit_exceeded') return reply({ error: 'secret_limit' }, 409);
        return reply({ error: 'internal' }, 500);
    }
};

const parse = <T extends z.ZodType>(schema: T, value: unknown): z.infer<T> => {
    const result = schema.safeParse(value ?? {});
    if (!result.success) throw new HttpError(400, 'invalid_input');
    return result.data;
};

/* -------------------------------------------------------------------------- */
/* Shapes, limits, small helpers                                              */
/* -------------------------------------------------------------------------- */

const PROTOCOLS = ['ssh', 'sftp', 'rdp', 'vnc', 'https'] as const;
type Protocol = (typeof PROTOCOLS)[number];
const ENVIRONMENTS = ['prod', 'staging', 'dev', 'lab', 'client'] as const;

const DEFAULT_PORTS: Readonly<Record<Protocol, number>> = Object.freeze({ ssh: 22, sftp: 22, rdp: 3389, vnc: 5900, https: 443 });

const MAX_HOSTS = 1000;
const MAX_FOLDERS = 200;
const MAX_SNIPPETS = 500;
const MAX_CREDENTIALS = 32; // equals the ctx.secrets key limit, so the vault can never outgrow the secret store
const MAX_SECRET_BYTES = 4096;
const MAX_FOLDER_DEPTH = 8; // levels, root folder = level 1
const MAX_EXCHANGE_HOSTS = 200; // export and import share this cap
const MAX_INFLIGHT_PROBES = 16;
const PROBE_TIMEOUT_MS = 3000;
const PROBE_DEADLINE_MS = 10_000;
const BANNER_WAIT_MS = 1500;
const MAX_BANNER = 120;
const BATCH_MAX = 8;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** DNS name / IPv4: never starts with '-', no whitespace, control chars, slashes, quotes, '@' or brackets. */
const PLAIN_HOST_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
/** IPv6 literal body (hex digits and colons only, at least two colons). */
const IPV6_RE = /^(?=(?:[^:]*:){2})[0-9A-Fa-f:]+$/;
/** Bracketed IPv6 is normalised FIRST; only then is the remainder checked, so `[-oProxyCommand=x]` can never pass. */
const isValidHostname = (value: string): boolean => {
    if (value.length < 1 || value.length > 255) return false;
    if (value.startsWith('[') || value.endsWith(']')) {
        return value.startsWith('[') && value.endsWith(']') && value.length <= 47 && IPV6_RE.test(value.slice(1, -1));
    }
    return PLAIN_HOST_RE.test(value) || (value.length <= 45 && IPV6_RE.test(value));
};
/** Usernames incl. `DOMAIN\user` and `user@domain`. No whitespace/control chars, no leading '-'. */
const USERNAME_RE = /^(?!-)[A-Za-z0-9._@\\-]{1,128}$/;

const safeId = (value: unknown): string | null => (typeof value === 'string' && SAFE_ID.test(value) ? value : null);

const newId = (): string => {
    const source = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (typeof source?.randomUUID === 'function') return source.randomUUID();
    let out = '';
    for (let index = 0; index < 32; index += 1) {
        out += '0123456789abcdef'[Math.floor(Math.random() * 16)];
        if (index === 7 || index === 11 || index === 15 || index === 19) out += '-';
    }
    return out;
};

const idParam = (ctx: RouteContext): string => {
    const id = safeId(ctx.params?.id);
    if (!id) throw new HttpError(404, 'not_found');
    return id;
};

const stripControl = (value: unknown): string => String(value ?? '').replace(CONTROL, '');
const bareHost = (hostname: string): string => hostname.replace(/^\[/, '').replace(/\]$/, '');
const uriHost = (hostname: string): string => {
    const bare = bareHost(hostname);
    return bare.includes(':') ? `[${bare}]` : bare;
};

const slug = (value: string, fallback: string): string => {
    const cleaned = stripControl(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
    return cleaned || fallback;
};

const asProtocol = (value: unknown): Protocol =>
    typeof value === 'string' && (PROTOCOLS as readonly string[]).includes(value) ? (value as Protocol) : 'ssh';

const asStringArray = (value: unknown): string[] => {
    let parsed = value;
    if (typeof value === 'string') {
        try { parsed = JSON.parse(value); } catch { parsed = []; }
    }
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
};

const iso = (column: string, alias: string) =>
    `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "${alias}"`;

/* -------------------------------------------------------------------------- */
/* Zod schemas                                                                */
/* -------------------------------------------------------------------------- */

const idField = z.string().regex(SAFE_ID);
const nullableId = idField.nullable();
const hostnameField = z.string().trim().min(1).max(255).refine(isValidHostname);
const usernameField = z.string().trim().max(128).refine(value => value === '' || USERNAME_RE.test(value));
const iconField = z.string().trim().regex(/^[a-z0-9-]{0,32}$/);
const tagsField = z.array(z.string().trim().min(1).max(32).regex(/^[^\u0000-\u001f\u007f]+$/)).max(20);
const webUrlField = z.string().trim().max(500).refine(value => {
    if (value === '') return true;
    try {
        const url = new URL(value);
        return (url.protocol === 'https:' || url.protocol === 'http:') && url.username === '' && url.password === '';
    } catch {
        return false;
    }
});
const noControl = (max: number) => z.string().max(max).refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value));

const folderCreateSchema = z.object({
    name: z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/),
    parentId: nullableId.optional(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
}).strict();
const folderUpdateSchema = folderCreateSchema.partial().strict();

const hostCreateSchema = z.object({
    name: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]+$/),
    hostname: hostnameField,
    port: z.number().int().min(1).max(65535).optional(),
    protocol: z.enum(PROTOCOLS).default('ssh'),
    username: usernameField.default(''),
    icon: iconField.default(''),
    folderId: nullableId.default(null),
    credentialId: nullableId.default(null),
    tags: tagsField.default([]),
    environment: z.enum(ENVIRONMENTS).default('prod'),
    pinned: z.boolean().default(false),
    webUrl: webUrlField.default(''),
    notes: noControl(4000).default(''),
    contactId: z.string().max(128).regex(/^[A-Za-z0-9_-]+$/).nullable().default(null),
    ticketId: z.string().max(128).regex(/^[A-Za-z0-9_-]+$/).nullable().default(null),
}).strict();
const hostUpdateSchema = z.object({
    name: hostCreateSchema.shape.name.optional(),
    hostname: hostnameField.optional(),
    port: z.number().int().min(1).max(65535).optional(),
    protocol: z.enum(PROTOCOLS).optional(),
    username: usernameField.optional(),
    icon: iconField.optional(),
    folderId: nullableId.optional(),
    credentialId: nullableId.optional(),
    tags: tagsField.optional(),
    environment: z.enum(ENVIRONMENTS).optional(),
    pinned: z.boolean().optional(),
    webUrl: webUrlField.optional(),
    notes: noControl(4000).optional(),
    contactId: hostCreateSchema.shape.contactId.optional(),
    ticketId: hostCreateSchema.shape.ticketId.optional(),
}).strict();

const probeBatchSchema = z.object({ ids: z.array(idField).min(1).max(BATCH_MAX) }).strict();

const credentialBase = {
    name: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]+$/),
    username: usernameField,
    authType: z.enum(['password', 'key']),
    keyType: z.enum(['rsa', 'ed25519', 'ecdsa', 'other']).nullable(),
    notes: noControl(2000),
    secret: z.string().max(MAX_SECRET_BYTES * 4).refine(value => new TextEncoder().encode(value).length <= MAX_SECRET_BYTES),
};
const credentialCreateSchema = z.object({
    name: credentialBase.name,
    username: credentialBase.username.default(''),
    authType: credentialBase.authType.default('password'),
    keyType: credentialBase.keyType.default(null),
    notes: credentialBase.notes.default(''),
    secret: credentialBase.secret.optional(),
}).strict();
const credentialUpdateSchema = z.object({
    name: credentialBase.name.optional(),
    username: credentialBase.username.optional(),
    authType: credentialBase.authType.optional(),
    keyType: credentialBase.keyType.optional(),
    notes: credentialBase.notes.optional(),
    secret: credentialBase.secret.optional(),
    clearSecret: z.boolean().optional(),
}).strict();

const snippetCreateSchema = z.object({
    name: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]+$/),
    category: z.string().trim().min(1).max(40).regex(/^[^\u0000-\u001f\u007f]+$/).default('General'),
    command: z.string().min(1).max(4000).refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)),
    description: noControl(500).default(''),
    protocols: z.array(z.enum(PROTOCOLS)).min(1).max(5).default(['ssh']),
    tags: tagsField.default([]),
}).strict();
const snippetUpdateSchema = snippetCreateSchema.partial().strict();

const importSchema = z.object({
    folders: z.array(z.object({
        id: idField,
        name: z.string().trim().min(1).max(80),
        parentId: nullableId.optional(),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    }).strict()).max(MAX_FOLDERS).default([]),
    hosts: z.array(z.object({
        name: hostCreateSchema.shape.name,
        hostname: hostnameField,
        port: z.number().int().min(1).max(65535).optional(),
        protocol: z.enum(PROTOCOLS).default('ssh'),
        username: usernameField.default(''),
        icon: iconField.default(''),
        folderId: nullableId.default(null),
        tags: tagsField.default([]),
        environment: z.enum(ENVIRONMENTS).default('prod'),
        pinned: z.boolean().default(false),
        webUrl: webUrlField.default(''),
        notes: noControl(4000).default(''),
    }).strip()).max(MAX_EXCHANGE_HOSTS),
}).strip();

/* -------------------------------------------------------------------------- */
/* Row projections                                                            */
/* -------------------------------------------------------------------------- */

const HOST_COLUMNS = `h.id, h.name, h.hostname, h.port, h.protocol, h.username, h.icon, h.folder_id AS "folderId",
    h.credential_id AS "credentialId", h.tags, h.environment, h.pinned, h.web_url AS "webUrl", h.notes,
    h.contact_id AS "contactId", h.ticket_id AS "ticketId", h.last_status AS "lastStatus",
    h.last_latency_ms AS "lastLatencyMs", h.last_banner AS "lastBanner",
    ${iso('h.last_checked_at', 'lastCheckedAt')}, ${iso('h.last_connected_at', 'lastConnectedAt')},
    h.connect_count AS "connectCount", ${iso('h.created_at', 'createdAt')}, ${iso('h.updated_at', 'updatedAt')},
    c.name AS "credentialName", c.username AS "credentialUsername"`;
const HOST_FROM = 'FROM remote_hosts h LEFT JOIN remote_credentials c ON c.id = h.credential_id';

type HostRow = Record<string, unknown>;

const shapeHost = (row: HostRow) => ({
    id: String(row.id),
    name: String(row.name ?? ''),
    hostname: String(row.hostname ?? ''),
    port: Number(row.port ?? 22),
    protocol: asProtocol(row.protocol),
    username: String(row.username ?? ''),
    icon: String(row.icon ?? ''),
    folderId: row.folderId == null ? null : String(row.folderId),
    credentialId: row.credentialId == null ? null : String(row.credentialId),
    credentialName: row.credentialName == null ? null : String(row.credentialName),
    credentialUsername: row.credentialUsername == null ? '' : String(row.credentialUsername),
    tags: asStringArray(row.tags),
    environment: String(row.environment ?? 'prod'),
    pinned: row.pinned === true,
    webUrl: String(row.webUrl ?? ''),
    notes: String(row.notes ?? ''),
    contactId: row.contactId == null ? null : String(row.contactId),
    ticketId: row.ticketId == null ? null : String(row.ticketId),
    lastStatus: row.lastStatus === 'online' || row.lastStatus === 'offline' ? row.lastStatus : 'unknown',
    lastLatencyMs: row.lastLatencyMs == null ? null : Number(row.lastLatencyMs),
    lastBanner: row.lastBanner == null ? null : String(row.lastBanner),
    lastCheckedAt: row.lastCheckedAt == null ? null : String(row.lastCheckedAt),
    lastConnectedAt: row.lastConnectedAt == null ? null : String(row.lastConnectedAt),
    connectCount: Number(row.connectCount ?? 0),
    createdAt: String(row.createdAt ?? ''),
    updatedAt: String(row.updatedAt ?? ''),
});

const loadHostRow = async (db: SqlDatabase, id: string): Promise<HostRow> => {
    const rows = await db.query(`SELECT ${HOST_COLUMNS} ${HOST_FROM} WHERE h.id = $1 LIMIT 1`, [id]);
    if (!rows[0]) throw new HttpError(404, 'not_found');
    return rows[0];
};

const effectiveUsername = (row: HostRow): string => String(row.username || row.credentialUsername || '');

const FOLDER_COLUMNS = `f.id, f.name, f.parent_id AS "parentId", f.color, f.sort_order AS "sortOrder",
    ${iso('f.created_at', 'createdAt')}, ${iso('f.updated_at', 'updatedAt')},
    (SELECT count(*)::int FROM remote_hosts h WHERE h.folder_id = f.id) AS "hostCount"`;

const loadFolder = async (db: SqlDatabase, id: string) => {
    const rows = await db.query(`SELECT ${FOLDER_COLUMNS} FROM remote_folders f WHERE f.id = $1 LIMIT 1`, [id]);
    if (!rows[0]) throw new HttpError(404, 'not_found');
    return shapeFolder(rows[0]);
};

const shapeFolder = (row: Record<string, unknown>) => ({
    id: String(row.id),
    name: String(row.name ?? ''),
    parentId: row.parentId == null ? null : String(row.parentId),
    color: String(row.color ?? '#3b82f6'),
    sortOrder: Number(row.sortOrder ?? 0),
    hostCount: Number(row.hostCount ?? 0),
    createdAt: String(row.createdAt ?? ''),
    updatedAt: String(row.updatedAt ?? ''),
});

const countOf = async (db: SqlDatabase, table: 'remote_hosts' | 'remote_folders' | 'remote_snippets' | 'remote_credentials'): Promise<number> => {
    const rows = await db.query(`SELECT count(*)::int AS n FROM ${table}`);
    return Number(rows[0]?.n ?? 0);
};

const assertFolderExists = async (db: SqlDatabase, id: string | null | undefined) => {
    if (!id) return;
    const rows = await db.query('SELECT 1 AS ok FROM remote_folders WHERE id = $1', [id]);
    if (!rows[0]) throw new HttpError(400, 'unknown_folder');
};

const assertCredentialExists = async (db: SqlDatabase, id: string | null | undefined) => {
    if (!id) return;
    const rows = await db.query('SELECT 1 AS ok FROM remote_credentials WHERE id = $1', [id]);
    if (!rows[0]) throw new HttpError(400, 'unknown_credential');
};

/* -------------------------------------------------------------------------- */
/* Audit                                                                      */
/* -------------------------------------------------------------------------- */

const writeAudit = async (
    db: SqlDatabase,
    ctx: RouteContext,
    host: { id: string | null; name: string; protocol: string },
    action: string,
    outcome: 'ok' | 'failed',
    detail = '',
) => {
    await db.query(
        `INSERT INTO remote_audit_log (id, host_id, host_name, protocol, action, actor_id, actor_name, outcome, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [newId(), host.id, host.name.slice(0, 120), host.protocol, action, actorId(ctx.actor), actorName(ctx.actor), outcome, stripControl(detail).slice(0, 300)],
    );
};

/* -------------------------------------------------------------------------- */
/* Folders                                                                    */
/* -------------------------------------------------------------------------- */

const loadFolderEdges = async (db: SqlExecutor): Promise<Map<string, string | null>> => {
    const rows = await db.query('SELECT id, parent_id FROM remote_folders');
    return new Map(rows.map(row => [String(row.id), row.parent_id == null ? null : String(row.parent_id)]));
};

/** Number of levels from the root down to (and including) `id`; `null` when the chain loops. */
const levelOf = (edges: ReadonlyMap<string, string | null>, id: string): number | null => {
    const seen = new Set<string>();
    let level = 0;
    let cursor: string | null = id;
    while (cursor !== null) {
        if (seen.has(cursor)) return null;
        seen.add(cursor);
        level += 1;
        cursor = edges.get(cursor) ?? null;
    }
    return level;
};

/** Levels in the subtree rooted at `id` (a leaf = 1). Loop-safe. */
const heightOf = (edges: ReadonlyMap<string, string | null>, id: string): number => {
    const children = new Map<string, string[]>();
    for (const [child, parent] of edges) if (parent) children.set(parent, [...(children.get(parent) ?? []), child]);
    const seen = new Set<string>([id]);
    let height = 1;
    let frontier = [id];
    while (frontier.length > 0) {
        const next: string[] = [];
        for (const node of frontier) for (const child of children.get(node) ?? []) if (!seen.has(child)) { seen.add(child); next.push(child); }
        if (next.length > 0) height += 1;
        frontier = next;
    }
    return height;
};

/**
 * Placement check for putting `folderId` (null = a brand new leaf) under `parentId`, against the CURRENT edges:
 * refuses a cycle and any result deeper than MAX_FOLDER_DEPTH levels (including the moved subtree's own height).
 */
const assertFolderPlacement = (edges: ReadonlyMap<string, string | null>, folderId: string | null, parentId: string | null) => {
    if (!parentId) {
        if (folderId && heightOf(edges, folderId) > MAX_FOLDER_DEPTH) throw new HttpError(400, 'folder_too_deep');
        return;
    }
    const seen = new Set<string>();
    for (let cursor: string | null = parentId; cursor !== null; cursor = edges.get(cursor) ?? null) {
        if (cursor === folderId || seen.has(cursor)) throw new HttpError(400, 'folder_cycle');
        seen.add(cursor);
    }
    const parentLevel = levelOf(edges, parentId);
    if (parentLevel === null) throw new HttpError(400, 'folder_cycle');
    const subtree = folderId ? heightOf(edges, folderId) : 1;
    if (parentLevel + subtree > MAX_FOLDER_DEPTH) throw new HttpError(400, 'folder_too_deep');
};

const listFolders = guarded(async ctx => {
    const rows = await ctx.db.query(`SELECT ${FOLDER_COLUMNS} FROM remote_folders f ORDER BY f.sort_order, f.name LIMIT ${MAX_FOLDERS}`);
    return reply({ folders: rows.map(shapeFolder) });
});

const createFolder = guarded(ctx => {
    const input = parse(folderCreateSchema, ctx.body);
    return folderQueue(() => inTransaction(ctx.db, async tx => {
        if ((await countOf(tx, 'remote_folders')) >= MAX_FOLDERS) throw new HttpError(409, 'limit_reached');
        await assertFolderExists(tx, input.parentId);
        if (input.parentId) assertFolderPlacement(await loadFolderEdges(tx), null, input.parentId);
        const id = newId();
        await tx.query(
            'INSERT INTO remote_folders (id, name, parent_id, color, sort_order) VALUES ($1, $2, $3, $4, $5)',
            [id, input.name, input.parentId ?? null, input.color ?? '#3b82f6', input.sortOrder ?? 0],
        );
        return reply({ folder: await loadFolder(tx, id) }, 201);
    }));
});

const updateFolder = guarded(ctx => {
    const id = idParam(ctx);
    const input = parse(folderUpdateSchema, ctx.body);
    return folderQueue(() => inTransaction(ctx.db, async tx => {
        const current = await loadFolder(tx, id);
        let parentId = current.parentId;
        if (input.parentId !== undefined) {
            parentId = input.parentId;
            await assertFolderExists(tx, parentId);
            if (parentId !== current.parentId) assertFolderPlacement(await loadFolderEdges(tx), id, parentId);
        }
        await tx.query(
            'UPDATE remote_folders SET name = $2, parent_id = $3, color = $4, sort_order = $5, updated_at = NOW() WHERE id = $1',
            [id, input.name ?? current.name, parentId, input.color ?? current.color, input.sortOrder ?? current.sortOrder],
        );
        return reply({ folder: await loadFolder(tx, id) });
    }));
});

const deleteFolder = guarded(ctx => {
    const id = idParam(ctx);
    return folderQueue(() => inTransaction(ctx.db, async tx => {
        const current = await loadFolder(tx, id);
        // Children and hosts move up one level instead of being orphaned to the root.
        await tx.query('UPDATE remote_folders SET parent_id = $2, updated_at = NOW() WHERE parent_id = $1', [id, current.parentId]);
        await tx.query('UPDATE remote_hosts SET folder_id = $2, updated_at = NOW() WHERE folder_id = $1', [id, current.parentId]);
        await tx.query('DELETE FROM remote_folders WHERE id = $1', [id]);
        return reply({ ok: true });
    }));
});

/* -------------------------------------------------------------------------- */
/* Hosts                                                                      */
/* -------------------------------------------------------------------------- */

const listHosts = guarded(async ctx => {
    const rows = await ctx.db.query(`SELECT ${HOST_COLUMNS} ${HOST_FROM} ORDER BY h.pinned DESC, h.name ASC LIMIT ${MAX_HOSTS}`);
    return reply({ hosts: rows.map(shapeHost) });
});

const createHost = guarded(async ctx => {
    const input = parse(hostCreateSchema, ctx.body);
    if ((await countOf(ctx.db, 'remote_hosts')) >= MAX_HOSTS) throw new HttpError(409, 'limit_reached');
    await assertFolderExists(ctx.db, input.folderId);
    await assertCredentialExists(ctx.db, input.credentialId);
    const id = newId();
    await ctx.db.query(
        `INSERT INTO remote_hosts (id, name, hostname, port, protocol, username, icon, folder_id, credential_id, tags, environment,
            pinned, web_url, notes, contact_id, ticket_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16)`,
        [id, input.name, input.hostname, input.port ?? DEFAULT_PORTS[input.protocol], input.protocol, input.username, input.icon,
            input.folderId, input.credentialId, JSON.stringify(input.tags), input.environment, input.pinned, input.webUrl, input.notes,
            input.contactId, input.ticketId],
    );
    return reply({ host: shapeHost(await loadHostRow(ctx.db, id)) }, 201);
});

const updateHost = guarded(async ctx => {
    const id = idParam(ctx);
    const input = parse(hostUpdateSchema, ctx.body);
    const current = shapeHost(await loadHostRow(ctx.db, id));
    if (input.folderId !== undefined) await assertFolderExists(ctx.db, input.folderId);
    if (input.credentialId !== undefined) await assertCredentialExists(ctx.db, input.credentialId);
    const protocol = input.protocol ?? current.protocol;
    // A protocol change without an explicit port moves to the new protocol's default port.
    const port = input.port ?? (input.protocol && input.protocol !== current.protocol ? DEFAULT_PORTS[protocol] : current.port);
    await ctx.db.query(
        `UPDATE remote_hosts SET name=$2, hostname=$3, port=$4, protocol=$5, username=$6, icon=$7, folder_id=$8, credential_id=$9,
            tags=$10::jsonb, environment=$11, pinned=$12, web_url=$13, notes=$14, contact_id=$15, ticket_id=$16, updated_at=NOW()
         WHERE id=$1`,
        [id, input.name ?? current.name, input.hostname ?? current.hostname, port, protocol, input.username ?? current.username,
            input.icon ?? current.icon, input.folderId === undefined ? current.folderId : input.folderId,
            input.credentialId === undefined ? current.credentialId : input.credentialId,
            JSON.stringify(input.tags ?? current.tags), input.environment ?? current.environment, input.pinned ?? current.pinned,
            input.webUrl ?? current.webUrl, input.notes ?? current.notes,
            input.contactId === undefined ? current.contactId : input.contactId,
            input.ticketId === undefined ? current.ticketId : input.ticketId],
    );
    return reply({ host: shapeHost(await loadHostRow(ctx.db, id)) });
});

const deleteHost = guarded(async ctx => {
    const id = idParam(ctx);
    const host = shapeHost(await loadHostRow(ctx.db, id));
    await writeAudit(ctx.db, ctx, host, 'delete', 'ok');
    await ctx.db.query('DELETE FROM remote_hosts WHERE id = $1', [id]);
    return reply({ ok: true });
});

/* -------------------------------------------------------------------------- */
/* Live reachability probe                                                    */
/* -------------------------------------------------------------------------- */

type ProbeResult = { status: 'online' | 'offline'; latencyMs: number | null; banner: string | null; reason: string };

type BunSocket = { end?: () => void; terminate?: () => void };
type BunLike = { connect?: (options: Record<string, unknown>) => Promise<BunSocket> };

const nowMs = (): number => {
    const perf = (globalThis as { performance?: { now?: () => number } }).performance;
    return typeof perf?.now === 'function' ? perf.now() : Date.now();
};

/** First line of a banner: printable ASCII only, at most 120 chars. */
const printableBanner = (chunk: unknown): string => {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(0);
    let out = '';
    for (const byte of bytes) {
        if (byte === 10 || byte === 13) { if (out) break; else continue; }
        if (byte >= 0x20 && byte <= 0x7e) out += String.fromCharCode(byte);
        if (out.length >= MAX_BANNER) break;
    }
    return out;
};

/** Tears a socket down immediately: `terminate()` when the runtime has it, otherwise a graceful `end()`. */
const killSocket = (socket: BunSocket | null | undefined) => {
    if (!socket) return;
    try {
        if (typeof socket.terminate === 'function') socket.terminate();
        else socket.end?.();
    } catch { /* already closed */ }
};

const offlineResult = (reason: string): ProbeResult => ({ status: 'offline', latencyMs: null, banner: null, reason });

/** `deadlineAt` is an absolute `Date.now()` instant shared by every stage of ONE probe. */
const tcpProbe = (hostname: string, port: number, protocol: Protocol, deadlineAt: number, signal?: AbortSignal): Promise<ProbeResult> =>
    new Promise<ProbeResult>(resolve => {
        const started = nowMs();
        const wantsBanner = protocol === 'ssh' || protocol === 'sftp' || protocol === 'vnc'; // RDP/TLS servers speak second
        let done = false;
        let latency: number | null = null;
        let banner = '';
        let socket: BunSocket | null = null;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

        const onAbort = () => connectedOr('aborted');
        const finish = (status: 'online' | 'offline', reason: string) => {
            if (done) return;
            done = true;
            clearTimeout(deadlineTimer);
            clearTimeout(graceTimer);
            signal?.removeEventListener('abort', onAbort);
            killSocket(socket);
            resolve({ status, latencyMs: status === 'online' ? latency : null, banner: banner || null, reason });
        };
        const connectedOr = (reason: string) => finish(latency !== null ? 'online' : 'offline', latency !== null ? 'connected' : reason);

        if (signal?.aborted) return finish('offline', 'aborted');
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) return finish('offline', 'timeout');
        deadlineTimer = setTimeout(() => connectedOr('timeout'), remaining);
        signal?.addEventListener('abort', onAbort, { once: true });
        const bun = (globalThis as unknown as { Bun?: BunLike }).Bun;
        if (typeof bun?.connect !== 'function') return finish('offline', 'unsupported');

        bun.connect({
            hostname: bareHost(hostname),
            port,
            socket: {
                open(opened: BunSocket) {
                    socket = opened;
                    latency = Math.max(0, Math.round(nowMs() - started));
                    if (!wantsBanner) return finish('online', 'connected');
                    graceTimer = setTimeout(() => finish('online', 'connected'), Math.min(BANNER_WAIT_MS, Math.max(1, deadlineAt - Date.now())));
                },
                data(received: BunSocket, chunk: unknown) {
                    socket = received;
                    banner = printableBanner(chunk);
                    finish('online', 'connected');
                },
                error() { connectedOr('error'); },
                connectError() { finish('offline', 'refused'); },
                close() { connectedOr('closed'); },
            },
        }).then(opened => {
            socket = opened;
            if (done) killSocket(opened); // resolved after timeout/abort: do not leak the socket
        }).catch(() => finish('offline', 'refused'));
    });

const MIN_FALLBACK_MS = 100;

const httpsProbe = async (hostname: string, port: number, deadlineAt: number, signal?: AbortSignal): Promise<ProbeResult> => {
    const started = nowMs();
    const controller = new AbortController();
    const abort = () => controller.abort();
    const remaining = deadlineAt - Date.now();
    if (signal?.aborted) return offlineResult('aborted');
    if (remaining <= 0) return offlineResult('timeout');
    const timer = setTimeout(abort, remaining);
    signal?.addEventListener('abort', abort, { once: true });
    try {
        const response = await fetch(`https://${uriHost(hostname)}:${port}`, { method: 'HEAD', redirect: 'manual', signal: controller.signal });
        const latency = Math.max(0, Math.round(nowMs() - started));
        void response.body?.cancel?.().catch?.(() => undefined);
        return { status: 'online', latencyMs: latency, banner: `HTTP ${response.status}`, reason: 'http' };
    } catch {
        if (signal?.aborted) return offlineResult('aborted');
        // TLS/cert/HTTP errors still prove nothing about TCP reachability, so fall back to a raw connect on the SAME deadline.
        if (deadlineAt - Date.now() <= MIN_FALLBACK_MS) return offlineResult('timeout');
        return tcpProbe(hostname, port, 'https', deadlineAt, signal);
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
};

const probeHost = (host: { hostname: string; port: number; protocol: Protocol }, deadlineAt: number, signal?: AbortSignal): Promise<ProbeResult> => {
    const probeEnd = Math.min(Date.now() + PROBE_TIMEOUT_MS, deadlineAt);
    if (probeEnd - Date.now() <= 0) return Promise.resolve(offlineResult('deadline'));
    if (signal?.aborted) return Promise.resolve(offlineResult('aborted'));
    if (!isValidHostname(host.hostname) || !Number.isInteger(host.port) || host.port < 1 || host.port > 65535) {
        return Promise.resolve(offlineResult('invalid_target'));
    }
    return host.protocol === 'https'
        ? httpsProbe(host.hostname, host.port, probeEnd, signal)
        : tcpProbe(host.hostname, host.port, host.protocol, probeEnd, signal);
};

/** Module-level bound on probes in flight (each holds a socket/fetch), shared by every caller of this plugin. */
let inFlightProbes = 0;
const withProbeSlots = async <T>(count: number, work: () => Promise<T>): Promise<T> => {
    if (inFlightProbes + count > MAX_INFLIGHT_PROBES) throw new HttpError(429, 'rate_limited');
    inFlightProbes += count;
    try {
        return await work();
    } finally {
        inFlightProbes -= count;
    }
};

const probeAndPersist = async (ctx: RouteContext & { db: SqlDatabase }, id: string, deadlineAt: number) => {
    const host = shapeHost(await loadHostRow(ctx.db, id));
    const result = await probeHost(host, deadlineAt, ctx.signal);
    await ctx.db.query(
        'UPDATE remote_hosts SET last_status = $2, last_latency_ms = $3, last_banner = $4, last_checked_at = NOW() WHERE id = $1',
        [id, result.status, result.latencyMs, result.banner],
    );
    await writeAudit(
        ctx.db, ctx, host, 'probe', result.status === 'online' ? 'ok' : 'failed',
        result.status === 'online' ? `online ${result.latencyMs ?? 0}ms${result.banner ? ` ${result.banner}` : ''}` : `offline (${result.reason})`,
    );
    return shapeHost(await loadHostRow(ctx.db, id));
};

const probeOne = guarded(async ctx => {
    const id = idParam(ctx);
    const host = await withProbeSlots(1, () => probeAndPersist(ctx, id, Date.now() + PROBE_DEADLINE_MS));
    return reply({ host });
});

const probeBatch = guarded(async ctx => {
    const { ids } = parse(probeBatchSchema, ctx.body);
    const unique = [...new Set(ids)];
    const deadlineAt = Date.now() + PROBE_DEADLINE_MS;
    const settled = await withProbeSlots(unique.length, () => Promise.all(unique.map(async id => {
        try {
            return { id, host: await probeAndPersist(ctx, id, deadlineAt) };
        } catch (error) {
            return { id, error: error instanceof HttpError ? error.code : 'internal' };
        }
    })));
    return reply({
        hosts: settled.flatMap(item => ('host' in item ? [item.host] : [])),
        failed: settled.flatMap(item => ('error' in item ? [{ id: item.id, error: item.error }] : [])),
    });
});

/* -------------------------------------------------------------------------- */
/* Launch + downloads                                                         */
/* -------------------------------------------------------------------------- */

const shellQuote = (value: string): string => (/^[A-Za-z0-9._@:/+=,%-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

const buildLaunch = (row: HostRow) => {
    const host = shapeHost(row);
    const user = effectiveUsername(row);
    const bare = bareHost(host.hostname);
    const authority = `${user ? `${encodeURIComponent(user)}@` : ''}${uriHost(host.hostname)}`;
    const portSuffix = (def: number) => (host.port === def ? '' : `:${host.port}`);
    const target = user ? `${user}@${bare}` : bare;
    switch (host.protocol) {
        case 'ssh':
            return { uri: `ssh://${authority}${portSuffix(22)}`, cliCommand: `ssh${host.port === 22 ? '' : ` -p ${host.port}`} -- ${shellQuote(target)}` };
        case 'sftp':
            return { uri: `sftp://${authority}${portSuffix(22)}`, cliCommand: `sftp${host.port === 22 ? '' : ` -P ${host.port}`} -- ${shellQuote(target)}` };
        case 'rdp':
            return { uri: `rdp://full%20address=s:${encodeURIComponent(`${uriHost(host.hostname)}:${host.port}`)}`, cliCommand: `mstsc /v:${shellQuote(`${bare}:${host.port}`)}` };
        case 'vnc':
            return { uri: `vnc://${uriHost(host.hostname)}${portSuffix(5900)}`, cliCommand: `vncviewer ${shellQuote(`${bare}::${host.port}`)}` };
        case 'https': {
            const url = host.webUrl || `https://${uriHost(host.hostname)}${portSuffix(443)}`;
            return { uri: url, cliCommand: `curl -I ${shellQuote(url)}` };
        }
    }
};

const launchHost = guarded(async ctx => {
    const id = idParam(ctx);
    const row = await loadHostRow(ctx.db, id);
    const host = shapeHost(row);
    await ctx.db.query('UPDATE remote_hosts SET last_connected_at = NOW(), connect_count = connect_count + 1 WHERE id = $1', [id]);
    await writeAudit(ctx.db, ctx, host, 'launch', 'ok', host.protocol);
    return reply({ ...buildLaunch(row), host: shapeHost(await loadHostRow(ctx.db, id)) });
});

const textDownload = (body: string, mediaType: string, filename: string) =>
    new Response(body, { status: 200, headers: { 'content-type': `${mediaType}; charset=utf-8`, 'content-disposition': `attachment; filename="${filename}"` } });

/** Every interpolated field loses CR/LF/control chars so a value can never open a new directive line. */
const downloadRdp = guarded(async ctx => {
    const row = await loadHostRow(ctx.db, idParam(ctx));
    const host = shapeHost(row);
    if (host.protocol !== 'rdp') throw new HttpError(400, 'wrong_protocol');
    const lines = [
        `full address:s:${stripControl(uriHost(host.hostname))}:${host.port}`,
        `username:s:${stripControl(effectiveUsername(row))}`,
        'prompt for credentials:i:1',
        'screen mode id:i:2',
        'authentication level:i:2',
    ];
    await writeAudit(ctx.db, ctx, host, 'download-rdp', 'ok');
    return textDownload(`${lines.join('\r\n')}\r\n`, 'text/plain', `${slug(host.name, 'host')}.rdp`);
});

const downloadVnc = guarded(async ctx => {
    const row = await loadHostRow(ctx.db, idParam(ctx));
    const host = shapeHost(row);
    if (host.protocol !== 'vnc') throw new HttpError(400, 'wrong_protocol');
    const user = stripControl(effectiveUsername(row));
    const lines = ['[Connection]', `Host=${stripControl(bareHost(host.hostname))}:${host.port}`, ...(user ? [`Username=${user}`] : []), '[Options]', 'UseLocalCursor=1'];
    await writeAudit(ctx.db, ctx, host, 'download-vnc', 'ok');
    return textDownload(`${lines.join('\r\n')}\r\n`, 'text/plain', `${slug(host.name, 'host')}.vnc`);
});

/** ssh_config token: whitespace and control characters are removed outright (no quoting tricks). */
const sshToken = (value: string): string => value.replace(/[^!-~]/g, '').replace(/[#"'`$\\]/g, '');

const exportSshConfig = guarded(async ctx => {
    const rows = await ctx.db.query(
        `SELECT ${HOST_COLUMNS} ${HOST_FROM} WHERE h.protocol IN ('ssh','sftp') ORDER BY h.name ASC LIMIT ${MAX_HOSTS}`,
    );
    const used = new Set<string>();
    const blocks: string[] = ['# Generated by Sidecar Remote. Append to ~/.ssh/config.', ''];
    for (const row of rows) {
        const host = shapeHost(row);
        const hostName = sshToken(bareHost(host.hostname));
        if (!hostName) continue;
        let alias = sshToken(slug(host.name, 'host')) || 'host';
        for (let n = 2; used.has(alias); n += 1) alias = `${sshToken(slug(host.name, 'host')) || 'host'}-${n}`;
        used.add(alias);
        const user = sshToken(effectiveUsername(row));
        blocks.push(`Host ${alias}`, `    HostName ${hostName}`, ...(user ? [`    User ${user}`] : []), `    Port ${Math.trunc(host.port)}`, '');
    }
    return textDownload(blocks.join('\n'), 'text/plain', 'sidecar-ssh-config.txt');
});

const exportJson = guarded(async ctx => {
    const folders = await ctx.db.query(`SELECT ${FOLDER_COLUMNS} FROM remote_folders f ORDER BY f.name LIMIT ${MAX_FOLDERS}`);
    const rows = await ctx.db.query(`SELECT ${HOST_COLUMNS} ${HOST_FROM} ORDER BY h.name LIMIT ${MAX_EXCHANGE_HOSTS}`);
    const payload = {
        format: 'sidecar-remote',
        version: 1,
        folders: folders.map(shapeFolder).map(({ id, name, parentId, color }) => ({ id, name, parentId, color })),
        hosts: rows.map(shapeHost).map(h => ({
            name: h.name, hostname: h.hostname, port: h.port, protocol: h.protocol, username: h.username, icon: h.icon, folderId: h.folderId,
            tags: h.tags, environment: h.environment, pinned: h.pinned, webUrl: h.webUrl, notes: h.notes,
        })),
    };
    return textDownload(JSON.stringify(payload, null, 2), 'application/json', 'sidecar-remote-hosts.json');
});

type ImportFolder = { id: string; name: string; parentId?: string | null; color?: string };

/** Validates the WHOLE imported folder graph before anything is written; returns the folders parents-first. */
const orderImportFolders = (folders: readonly ImportFolder[]): ImportFolder[] => {
    const byId = new Map<string, ImportFolder>();
    for (const folder of folders) {
        if (byId.has(folder.id)) throw new HttpError(400, 'invalid_folder_graph');
        byId.set(folder.id, folder);
    }
    for (const folder of folders) {
        if (folder.parentId && !byId.has(folder.parentId)) throw new HttpError(400, 'invalid_folder_graph');
    }
    const ordered: ImportFolder[] = [];
    const state = new Map<string, 'visiting' | 'done'>();
    const visit = (folder: ImportFolder, level: number) => {
        const mark = state.get(folder.id);
        if (mark === 'done') return;
        if (mark === 'visiting' || level > MAX_FOLDER_DEPTH) throw new HttpError(400, 'invalid_folder_graph');
        state.set(folder.id, 'visiting');
        if (folder.parentId) visit(byId.get(folder.parentId)!, level + 1);
        state.set(folder.id, 'done');
        ordered.push(folder);
    };
    for (const folder of folders) visit(folder, 1);
    return ordered;
};

const importJson = guarded(ctx => {
    const input = parse(importSchema, ctx.body);
    const ordered = orderImportFolders(input.folders); // rejects unknown parents and cycles BEFORE any write
    return folderQueue(() => inTransaction(ctx.db, async tx => {
        if ((await countOf(tx, 'remote_hosts')) + input.hosts.length > MAX_HOSTS) throw new HttpError(409, 'limit_reached');
        // Folders: parents first; reuse an existing folder with the same name + parent instead of duplicating it.
        const edges = await loadFolderEdges(tx);
        const folderMap = new Map<string, string>();
        let foldersCreated = 0;
        let folderTotal = edges.size;
        for (const folder of ordered) {
            const parent = folder.parentId ? folderMap.get(folder.parentId)! : null;
            const existing = await tx.query(
                'SELECT id FROM remote_folders WHERE name = $1 AND parent_id IS NOT DISTINCT FROM $2 LIMIT 1', [folder.name, parent],
            );
            if (existing[0]) { folderMap.set(folder.id, String(existing[0].id)); continue; }
            if (folderTotal >= MAX_FOLDERS) throw new HttpError(409, 'limit_reached');
            assertFolderPlacement(edges, null, parent);
            const id = newId();
            await tx.query('INSERT INTO remote_folders (id, name, parent_id, color) VALUES ($1,$2,$3,$4)', [id, folder.name, parent, folder.color ?? '#3b82f6']);
            edges.set(id, parent);
            folderTotal += 1;
            folderMap.set(folder.id, id);
            foldersCreated += 1;
        }
        let created = 0;
        let skipped = 0;
        for (const host of input.hosts) {
            const port = host.port ?? DEFAULT_PORTS[host.protocol];
            const dup = await tx.query(
                'SELECT 1 AS ok FROM remote_hosts WHERE name = $1 AND hostname = $2 AND port = $3 AND protocol = $4 LIMIT 1',
                [host.name, host.hostname, port, host.protocol],
            );
            if (dup[0]) { skipped += 1; continue; }
            await tx.query(
                `INSERT INTO remote_hosts (id, name, hostname, port, protocol, username, icon, folder_id, tags, environment, pinned, web_url, notes)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13)`,
                [newId(), host.name, host.hostname, port, host.protocol, host.username, host.icon, host.folderId ? folderMap.get(host.folderId) ?? null : null,
                    JSON.stringify(host.tags), host.environment, host.pinned, host.webUrl, host.notes],
            );
            created += 1;
        }
        return reply({ created, skipped, foldersCreated }, 201);
    }));
});

/* -------------------------------------------------------------------------- */
/* Credentials vault                                                          */
/* -------------------------------------------------------------------------- */

const requireAdmin = (ctx: RouteContext) => {
    if (ctx.actor?.securityLevel !== 'administrator') throw new HttpError(403, 'forbidden');
};

const secretKeyFor = (id: string): string => `cred_${id}`;

const CRED_COLUMNS = `c.id, c.name, c.username, c.auth_type AS "authType", c.key_type AS "keyType", c.secret_key AS "secretKey",
    c.notes, ${iso('c.created_at', 'createdAt')}, ${iso('c.updated_at', 'updatedAt')},
    (SELECT count(*)::int FROM remote_hosts h WHERE h.credential_id = c.id) AS "hostCount"`;

/** The secret VALUE never appears here: only whether one is stored. */
const shapeCredential = async (ctx: RouteContext, row: Record<string, unknown>) => {
    let hasSecret = false;
    if (row.secretKey != null) {
        try { hasSecret = (await ctx.secrets?.has?.(String(row.secretKey))) === true; } catch { hasSecret = false; }
    }
    return {
        id: String(row.id),
        name: String(row.name ?? ''),
        username: String(row.username ?? ''),
        authType: row.authType === 'key' ? 'key' : 'password',
        keyType: row.keyType == null ? null : String(row.keyType),
        notes: String(row.notes ?? ''),
        hasSecret,
        hostCount: Number(row.hostCount ?? 0),
        createdAt: String(row.createdAt ?? ''),
        updatedAt: String(row.updatedAt ?? ''),
    };
};

const loadCredentialRow = async (db: SqlDatabase, id: string) => {
    const rows = await db.query(`SELECT ${CRED_COLUMNS} FROM remote_credentials c WHERE c.id = $1 LIMIT 1`, [id]);
    if (!rows[0]) throw new HttpError(404, 'not_found');
    return rows[0];
};

const listCredentials = guarded(async ctx => {
    const rows = await ctx.db.query(`SELECT ${CRED_COLUMNS} FROM remote_credentials c ORDER BY c.name ASC LIMIT ${MAX_CREDENTIALS}`);
    return reply({ credentials: await Promise.all(rows.map(row => shapeCredential(ctx, row))) });
});

const storeSecret = async (ctx: RouteContext, key: string, value: string) => {
    if (typeof ctx.secrets?.set !== 'function') throw new HttpError(503, 'unavailable');
    await ctx.secrets.set(key, value);
};

const dropSecret = async (ctx: RouteContext, key: string) => {
    try { await ctx.secrets?.delete?.(key); } catch { /* best effort */ }
};

/*
 * Vault mutations are serialised (one at a time) AND run in one DB transaction. SQL goes first inside the transaction and the
 * secret write follows, so a failing `secrets.set` rolls the row back; a failure after the secret write (including the commit)
 * removes a key this call created, so neither orphaned keys nor more than MAX_CREDENTIALS rows can exist.
 */
const createCredential = guarded(ctx => {
    requireAdmin(ctx);
    const input = parse(credentialCreateSchema, ctx.body);
    return credentialQueue(async () => {
        const id = newId();
        const key = input.secret ? secretKeyFor(id) : null;
        let wrote = false;
        try {
            await inTransaction(ctx.db, async tx => {
                if ((await countOf(tx, 'remote_credentials')) >= MAX_CREDENTIALS) throw new HttpError(409, 'secret_limit');
                await tx.query(
                    'INSERT INTO remote_credentials (id, name, username, auth_type, key_type, secret_key, notes) VALUES ($1,$2,$3,$4,$5,$6,$7)',
                    [id, input.name, input.username, input.authType, input.authType === 'key' ? input.keyType : null, key, input.notes],
                );
                if (key && input.secret) { wrote = true; await storeSecret(ctx, key, input.secret); }
            });
        } catch (error) {
            if (wrote && key) await dropSecret(ctx, key);
            throw error;
        }
        return reply({ credential: await shapeCredential(ctx, await loadCredentialRow(ctx.db, id)) }, 201);
    });
});

const updateCredential = guarded(ctx => {
    requireAdmin(ctx);
    const id = idParam(ctx);
    const input = parse(credentialUpdateSchema, ctx.body);
    return credentialQueue(async () => {
        let createdKey: string | null = null;
        try {
            await inTransaction(ctx.db, async tx => {
                const current = await loadCredentialRow(tx, id);
                const previousKey: string | null = current.secretKey == null ? null : String(current.secretKey);
                let secretKey = previousKey;
                const replaceSecret = input.secret !== undefined && input.secret !== '';
                const clearing = !replaceSecret && input.clearSecret === true && previousKey !== null;
                if (replaceSecret) secretKey = secretKeyFor(id);
                else if (clearing) secretKey = null;
                const authType = input.authType ?? (current.authType === 'key' ? 'key' : 'password');
                const keyType = authType === 'key' ? (input.keyType === undefined ? (current.keyType == null ? null : String(current.keyType)) : input.keyType) : null;
                await tx.query(
                    'UPDATE remote_credentials SET name=$2, username=$3, auth_type=$4, key_type=$5, secret_key=$6, notes=$7, updated_at=NOW() WHERE id=$1',
                    [id, input.name ?? current.name, input.username ?? current.username, authType, keyType, secretKey, input.notes ?? current.notes],
                );
                if (replaceSecret && secretKey) {
                    if (previousKey === null) createdKey = secretKey;
                    await storeSecret(ctx, secretKey, input.secret!);
                } else if (clearing && previousKey) {
                    if (typeof ctx.secrets?.delete !== 'function') throw new HttpError(503, 'unavailable');
                    await ctx.secrets.delete(previousKey);
                }
            });
        } catch (error) {
            if (createdKey) await dropSecret(ctx, createdKey);
            throw error;
        }
        return reply({ credential: await shapeCredential(ctx, await loadCredentialRow(ctx.db, id)) });
    });
});

const deleteCredential = guarded(ctx => {
    requireAdmin(ctx);
    const id = idParam(ctx);
    return credentialQueue(async () => {
        await inTransaction(ctx.db, async tx => {
            const current = await loadCredentialRow(tx, id);
            await tx.query('DELETE FROM remote_credentials WHERE id = $1', [id]);
            // Secret removal runs inside the transaction: if it throws, the row is restored and nothing is orphaned.
            if (current.secretKey != null) {
                if (typeof ctx.secrets?.delete !== 'function') throw new HttpError(503, 'unavailable');
                await ctx.secrets.delete(String(current.secretKey));
            }
        });
        return reply({ ok: true });
    });
});

/* -------------------------------------------------------------------------- */
/* Snippets                                                                   */
/* -------------------------------------------------------------------------- */

const SNIPPET_COLUMNS = `id, name, category, command, description, variables, protocols, tags,
    ${iso('created_at', 'createdAt')}, ${iso('updated_at', 'updatedAt')}`;

const extractVariables = (command: string): string[] => {
    const found: string[] = [];
    for (const match of command.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,31})\s*\}\}/g)) {
        const name = match[1]!;
        if (!found.includes(name) && found.length < 16) found.push(name);
    }
    return found;
};

const shapeSnippet = (row: Record<string, unknown>) => ({
    id: String(row.id),
    name: String(row.name ?? ''),
    category: String(row.category ?? 'General'),
    command: String(row.command ?? ''),
    description: String(row.description ?? ''),
    variables: asStringArray(row.variables),
    protocols: asStringArray(row.protocols),
    tags: asStringArray(row.tags),
    createdAt: String(row.createdAt ?? ''),
    updatedAt: String(row.updatedAt ?? ''),
});

const loadSnippet = async (db: SqlDatabase, id: string) => {
    const rows = await db.query(`SELECT ${SNIPPET_COLUMNS} FROM remote_snippets WHERE id = $1 LIMIT 1`, [id]);
    if (!rows[0]) throw new HttpError(404, 'not_found');
    return shapeSnippet(rows[0]);
};

const listSnippets = guarded(async ctx => {
    const rows = await ctx.db.query(`SELECT ${SNIPPET_COLUMNS} FROM remote_snippets ORDER BY category ASC, name ASC LIMIT ${MAX_SNIPPETS}`);
    return reply({ snippets: rows.map(shapeSnippet) });
});

const createSnippet = guarded(async ctx => {
    const input = parse(snippetCreateSchema, ctx.body);
    if ((await countOf(ctx.db, 'remote_snippets')) >= MAX_SNIPPETS) throw new HttpError(409, 'limit_reached');
    const id = newId();
    await ctx.db.query(
        `INSERT INTO remote_snippets (id, name, category, command, description, variables, protocols, tags)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb)`,
        [id, input.name, input.category, input.command, input.description, JSON.stringify(extractVariables(input.command)),
            JSON.stringify(input.protocols), JSON.stringify(input.tags)],
    );
    return reply({ snippet: await loadSnippet(ctx.db, id) }, 201);
});

const updateSnippet = guarded(async ctx => {
    const id = idParam(ctx);
    const input = parse(snippetUpdateSchema, ctx.body);
    const current = await loadSnippet(ctx.db, id);
    const command = input.command ?? current.command;
    await ctx.db.query(
        `UPDATE remote_snippets SET name=$2, category=$3, command=$4, description=$5, variables=$6::jsonb, protocols=$7::jsonb,
            tags=$8::jsonb, updated_at=NOW() WHERE id=$1`,
        [id, input.name ?? current.name, input.category ?? current.category, command, input.description ?? current.description,
            JSON.stringify(extractVariables(command)), JSON.stringify(input.protocols ?? current.protocols), JSON.stringify(input.tags ?? current.tags)],
    );
    return reply({ snippet: await loadSnippet(ctx.db, id) });
});

const deleteSnippet = guarded(async ctx => {
    const id = idParam(ctx);
    await loadSnippet(ctx.db, id);
    await ctx.db.query('DELETE FROM remote_snippets WHERE id = $1', [id]);
    return reply({ ok: true });
});

/* -------------------------------------------------------------------------- */
/* Audit                                                                      */
/* -------------------------------------------------------------------------- */

const AUDIT_COLUMNS = `id, host_id AS "hostId", host_name AS "hostName", protocol, action, actor_id AS "actorId",
    actor_name AS "actorName", outcome, detail, ${iso('created_at', 'createdAt')}`;

const clampLimit = (raw: string | undefined, fallback: number, max: number): number => {
    const value = Number.parseInt(raw ?? '', 10);
    return Number.isFinite(value) && value > 0 ? Math.min(value, max) : fallback;
};

const listAudit = guarded(async ctx => {
    const limit = clampLimit(ctx.query?.limit, 200, 500);
    const rows = await ctx.db.query(`SELECT ${AUDIT_COLUMNS} FROM remote_audit_log ORDER BY created_at DESC, id ASC LIMIT ${limit}`);
    return reply({ entries: rows });
});

/** CSV cell: formula-injection safe (`= + - @ TAB CR` and their full-width forms get a leading apostrophe) and RFC 4180 quoted. */
const csvCell = (value: unknown): string => {
    let text = String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    if (/^[=+\-@\t\r\uFF1D\uFF0B\uFF0D\uFF20]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const exportAudit = guarded(async ctx => {
    const rows = await ctx.db.query(`SELECT ${AUDIT_COLUMNS} FROM remote_audit_log ORDER BY created_at DESC, id ASC LIMIT 5000`);
    const header = ['Time (UTC)', 'Host', 'Protocol', 'Action', 'Outcome', 'Actor', 'Detail'];
    const lines = [header.join(','), ...rows.map(row => [row.createdAt, row.hostName, row.protocol, row.action, row.outcome, row.actorName || row.actorId, row.detail].map(csvCell).join(','))];
    return textDownload(`${lines.join('\r\n')}\r\n`, 'text/csv', 'remote-audit-log.csv');
});

/* -------------------------------------------------------------------------- */
/* Link options (contacts / tickets)                                          */
/* -------------------------------------------------------------------------- */

const readHostList = async (list: HostList | undefined, limit: number): Promise<Record<string, unknown>[]> => {
    if (typeof list !== 'function') return [];
    try {
        const rows = await list({ limit });
        return Array.isArray(rows) ? rows.filter(isRecord).slice(0, limit) : [];
    } catch {
        return [];
    }
};

const linkOptions = guarded(async ctx => {
    const contactRows = await readHostList(ctx.host?.contacts?.list?.bind(ctx.host.contacts), 100);
    const ticketRows = await readHostList(ctx.host?.tickets?.list?.bind(ctx.host.tickets), 100);
    return reply({
        contacts: contactRows.map(row => ({ id: String(row.id ?? ''), name: String(row.name ?? '').slice(0, 120), email: String(row.email ?? '').slice(0, 160) })).filter(row => row.id),
        tickets: ticketRows.map(row => ({
            id: String(row.id ?? ''), ticketNumber: row.ticketNumber == null ? null : Number(row.ticketNumber) || String(row.ticketNumber),
            title: String(row.title ?? '').slice(0, 160), status: String(row.status ?? ''),
        })).filter(row => row.id),
    });
});

/* -------------------------------------------------------------------------- */
/* AI context provider                                                        */
/* -------------------------------------------------------------------------- */

const READ_ROLES: readonly string[] = ['administrator', 'technician', 'viewer'];

const remoteHostsContextProvider = {
    id: 'remote-hosts-context',
    label: 'Remote hosts',
    scope: 'custom' as const,
    description: 'Host counts and up to 25 remote hosts (name, hostname, port, protocol, environment, folder, last reachability). Never includes credentials, usernames, notes or banners.',
    inputSchema: z.object({}).strict(),
    async read(actor: Actor, _input: unknown, ctx?: RouteContext) {
        if (!actorId(actor)) return { data: { available: false, reason: 'unauthenticated' } };
        if (typeof actor?.securityLevel !== 'string' || !READ_ROLES.includes(actor.securityLevel)) return { data: { available: false, reason: 'forbidden' } };
        const db = ctx?.db;
        if (!db) return { data: { available: false, reason: 'unavailable' } };
        try {
            const rows = await db.query(
                `SELECT h.name, h.hostname, h.port, h.protocol, h.environment, h.last_status, h.last_latency_ms, f.name AS folder
                 FROM remote_hosts h LEFT JOIN remote_folders f ON f.id = h.folder_id
                 ORDER BY h.pinned DESC, h.updated_at DESC LIMIT 25`,
            );
            const totals = await db.query(
                `SELECT count(*)::int AS total, count(*) FILTER (WHERE last_status = 'online')::int AS online,
                    count(*) FILTER (WHERE last_status = 'offline')::int AS offline FROM remote_hosts`,
            );
            return {
                data: {
                    available: true,
                    hostCount: Number(totals[0]?.total ?? 0),
                    online: Number(totals[0]?.online ?? 0),
                    offline: Number(totals[0]?.offline ?? 0),
                    hosts: rows.map(row => ({
                        name: String(row.name ?? '').slice(0, 120),
                        hostname: String(row.hostname ?? '').slice(0, 255),
                        port: Number(row.port ?? 0),
                        protocol: asProtocol(row.protocol),
                        environment: String(row.environment ?? ''),
                        folder: row.folder == null ? null : String(row.folder).slice(0, 80),
                        lastStatus: row.last_status === 'online' || row.last_status === 'offline' ? row.last_status : 'unknown',
                        lastLatencyMs: row.last_latency_ms == null ? null : Number(row.last_latency_ms),
                    })),
                },
                sources: [{ type: 'plugin', label: 'Remote', ref: 'plugin.remote' }],
            };
        } catch {
            return { data: { available: false, reason: 'unavailable' } };
        }
    },
};

/* -------------------------------------------------------------------------- */
/* Server entry                                                               */
/* -------------------------------------------------------------------------- */

/** Route ids MUST match `apiRoutes[].id` in the manifest. */
export const routes = [
    { id: 'list-folders', handler: listFolders },
    { id: 'create-folder', handler: createFolder },
    { id: 'update-folder', handler: updateFolder },
    { id: 'delete-folder', handler: deleteFolder },
    { id: 'list-hosts', handler: listHosts },
    { id: 'create-host', handler: createHost },
    { id: 'update-host', handler: updateHost },
    { id: 'delete-host', handler: deleteHost },
    { id: 'probe-host', handler: probeOne },
    { id: 'probe-batch', handler: probeBatch },
    { id: 'launch-host', handler: launchHost },
    { id: 'download-rdp', handler: downloadRdp },
    { id: 'download-vnc', handler: downloadVnc },
    { id: 'export-ssh-config', handler: exportSshConfig },
    { id: 'export-json', handler: exportJson },
    { id: 'import-json', handler: importJson },
    { id: 'list-credentials', handler: listCredentials },
    { id: 'create-credential', handler: createCredential },
    { id: 'update-credential', handler: updateCredential },
    { id: 'delete-credential', handler: deleteCredential },
    { id: 'list-snippets', handler: listSnippets },
    { id: 'create-snippet', handler: createSnippet },
    { id: 'update-snippet', handler: updateSnippet },
    { id: 'delete-snippet', handler: deleteSnippet },
    { id: 'list-audit', handler: listAudit },
    { id: 'export-audit', handler: exportAudit },
    { id: 'link-options', handler: linkOptions },
];

export const aiContextProviders = [remoteHostsContextProvider];

export default { routes, aiContextProviders };
