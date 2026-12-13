-- Remote host inventory owned by this plugin (folders, credentials metadata, hosts, snippets, audit log).
-- Unqualified names only: the host sets search_path to the plugin schema for every statement. Everything is
-- CREATE ... IF NOT EXISTS so re-running is harmless. Secret VALUES never live here: `remote_credentials.secret_key`
-- is only the NAME of the `ctx.secrets` entry.
CREATE TABLE IF NOT EXISTS remote_folders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    parent_id TEXT REFERENCES remote_folders(id) ON DELETE SET NULL,
    color TEXT NOT NULL DEFAULT '#3b82f6',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS remote_credentials (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    username TEXT NOT NULL DEFAULT '',
    auth_type TEXT NOT NULL DEFAULT 'password',
    key_type TEXT,
    secret_key TEXT,
    notes TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS remote_hosts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    hostname TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    protocol TEXT NOT NULL DEFAULT 'ssh',
    username TEXT NOT NULL DEFAULT '',
    folder_id TEXT REFERENCES remote_folders(id) ON DELETE SET NULL,
    credential_id TEXT REFERENCES remote_credentials(id) ON DELETE SET NULL,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    environment TEXT NOT NULL DEFAULT 'prod',
    pinned BOOLEAN NOT NULL DEFAULT FALSE,
    web_url TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    contact_id TEXT,
    ticket_id TEXT,
    last_status TEXT NOT NULL DEFAULT 'unknown',
    last_latency_ms INTEGER,
    last_banner TEXT,
    last_checked_at TIMESTAMPTZ,
    last_connected_at TIMESTAMPTZ,
    connect_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS remote_snippets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'General',
    command TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    variables JSONB NOT NULL DEFAULT '[]'::jsonb,
    protocols JSONB NOT NULL DEFAULT '["ssh"]'::jsonb,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS remote_audit_log (
    id TEXT PRIMARY KEY,
    host_id TEXT REFERENCES remote_hosts(id) ON DELETE SET NULL,
    host_name TEXT NOT NULL,
    protocol TEXT NOT NULL,
    action TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_name TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL DEFAULT 'ok',
    detail TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS remote_folders_parent_name_idx ON remote_folders (parent_id, name);

CREATE INDEX IF NOT EXISTS remote_hosts_folder_name_idx ON remote_hosts (folder_id, name);

CREATE INDEX IF NOT EXISTS remote_hosts_pinned_name_idx ON remote_hosts (pinned, name);

CREATE INDEX IF NOT EXISTS remote_audit_log_created_idx ON remote_audit_log (created_at DESC);
