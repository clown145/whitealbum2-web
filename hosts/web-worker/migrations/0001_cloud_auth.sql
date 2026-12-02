CREATE TABLE cloud_auth_users (
    id TEXT PRIMARY KEY,
    github_id TEXT NOT NULL UNIQUE,
    github_login TEXT NOT NULL,
    username TEXT,
    username_key TEXT UNIQUE,
    password_hash TEXT,
    auth_version INTEGER NOT NULL DEFAULT 0,
    CHECK ((username IS NULL AND username_key IS NULL AND password_hash IS NULL)
        OR (username IS NOT NULL AND username_key IS NOT NULL AND password_hash IS NOT NULL))
);

CREATE TABLE cloud_auth_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES cloud_auth_users(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL CHECK (purpose IN ('setup', 'ready', 'reset')),
    auth_version INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE INDEX cloud_auth_sessions_user ON cloud_auth_sessions (user_id);
CREATE INDEX cloud_auth_sessions_expiry ON cloud_auth_sessions (expires_at);

CREATE TABLE cloud_auth_oauth_flows (
    state_hash TEXT PRIMARY KEY,
    browser_hash TEXT NOT NULL UNIQUE,
    verifier TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('signup', 'reset')),
    target_user_id TEXT,
    expires_at INTEGER NOT NULL
);

CREATE INDEX cloud_auth_oauth_expiry ON cloud_auth_oauth_flows (expires_at);

CREATE TABLE cloud_auth_rate_limits (
    rate_key TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    hits INTEGER NOT NULL,
    PRIMARY KEY (rate_key, expires_at)
);

CREATE INDEX cloud_auth_rate_expiry ON cloud_auth_rate_limits (expires_at);
