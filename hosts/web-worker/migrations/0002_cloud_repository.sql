CREATE TABLE cloud_save_blobs (
    owner TEXT NOT NULL,
    hash TEXT NOT NULL,
    object_id TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size > 0),
    status TEXT NOT NULL CHECK (status IN ('uploading', 'ready', 'deleting')),
    kinds INTEGER NOT NULL CHECK (kinds BETWEEN 1 AND 3),
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (owner, hash)
) WITHOUT ROWID;

CREATE INDEX cloud_save_blobs_cleanup ON cloud_save_blobs (expires_at) WHERE expires_at > 0;

CREATE TABLE cloud_save_commits (
    owner TEXT NOT NULL,
    id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    parent_id TEXT,
    created_at INTEGER NOT NULL,
    position INTEGER NOT NULL,
    entry_count INTEGER NOT NULL,
    manifest TEXT NOT NULL,
    PRIMARY KEY (owner, id),
    UNIQUE (owner, position)
) WITHOUT ROWID;

CREATE TABLE cloud_save_heads (
    owner TEXT PRIMARY KEY NOT NULL,
    commit_id TEXT NOT NULL,
    FOREIGN KEY (owner, commit_id) REFERENCES cloud_save_commits (owner, id)
) WITHOUT ROWID;

CREATE TABLE cloud_save_commit_blobs (
    owner TEXT NOT NULL,
    commit_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    PRIMARY KEY (owner, commit_id, hash),
    FOREIGN KEY (owner, commit_id) REFERENCES cloud_save_commits (owner, id) ON DELETE CASCADE,
    FOREIGN KEY (owner, hash) REFERENCES cloud_save_blobs (owner, hash)
) WITHOUT ROWID;

CREATE INDEX cloud_save_commit_blobs_by_hash ON cloud_save_commit_blobs (owner, hash);
