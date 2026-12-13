-- Deliberately scoped to one synthetic account. This is not a production migration.
PRAGMA foreign_keys = ON;

CREATE TABLE chat (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    project TEXT NOT NULL,
    audience TEXT NOT NULL,
    audience_rev INTEGER NOT NULL,
    policy_rev INTEGER NOT NULL,
    clearance INTEGER NOT NULL CHECK (clearance BETWEEN 0 AND 3),
    can_check INTEGER NOT NULL CHECK (can_check IN (0, 1)),
    mode TEXT NOT NULL CHECK (mode IN ('off', 'observe', 'draft'))
) STRICT;

CREATE TABLE fact (
    id TEXT NOT NULL,
    rev INTEGER NOT NULL,
    project TEXT NOT NULL,
    topic TEXT NOT NULL,
    level INTEGER NOT NULL CHECK (level BETWEEN 0 AND 3),
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    value TEXT NOT NULL,
    PRIMARY KEY (id, rev)
) STRICT;
CREATE UNIQUE INDEX current_fact ON fact(id) WHERE active = 1;

CREATE TRIGGER immutable_revision
BEFORE UPDATE OF id, rev, project, topic, level, value ON fact
BEGIN
    SELECT RAISE(ABORT, 'insert a new fact revision instead');
END;
CREATE TRIGGER retired_revision
BEFORE UPDATE OF active ON fact WHEN OLD.active = 0 AND NEW.active = 1
BEGIN
    SELECT RAISE(ABORT, 'retired facts require a new revision');
END;

-- Sharing one project, even with a sufficient clearance, does not grant access.
CREATE TABLE audience_grant (
    chat TEXT NOT NULL REFERENCES chat(id),
    audience_rev INTEGER NOT NULL,
    fact TEXT NOT NULL,
    fact_rev INTEGER NOT NULL,
    can_read INTEGER NOT NULL CHECK (can_read IN (0, 1)),
    can_disclose INTEGER NOT NULL CHECK (can_disclose IN (0, 1)),
    FOREIGN KEY (fact, fact_rev) REFERENCES fact(id, rev),
    PRIMARY KEY (chat, audience_rev, fact, fact_rev)
) STRICT;

CREATE VIEW reply_context AS
SELECT c.id AS chat, c.audience_rev, c.policy_rev, f.id AS fact, f.rev, f.topic, f.value
FROM chat c
JOIN audience_grant g ON g.chat = c.id AND g.audience_rev = c.audience_rev
JOIN fact f ON f.id = g.fact AND f.rev = g.fact_rev AND f.project = c.project
WHERE c.mode = 'draft' AND f.active AND f.level <= c.clearance
  AND g.can_read AND g.can_disclose;

CREATE TABLE event (
    id INTEGER PRIMARY KEY,
    chat TEXT NOT NULL REFERENCES chat(id),
    msg TEXT NOT NULL,
    rev INTEGER NOT NULL,
    at TEXT NOT NULL,
    author TEXT NOT NULL,
    body TEXT NOT NULL,
    route TEXT NOT NULL DEFAULT 'received',
    UNIQUE(chat, msg, rev)
) STRICT;

CREATE TABLE ticket (
    id INTEGER PRIMARY KEY,
    event INTEGER NOT NULL UNIQUE REFERENCES event(id),
    audience_rev INTEGER NOT NULL,
    policy_rev INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued','done','cancelled')),
    capability TEXT NOT NULL CHECK (capability = 'fixture.checklist.read')
) STRICT;

CREATE TABLE draft (
    event INTEGER PRIMARY KEY REFERENCES event(id),
    audience_rev INTEGER NOT NULL,
    policy_rev INTEGER NOT NULL,
    fact TEXT NOT NULL,
    fact_rev INTEGER NOT NULL,
    body TEXT NOT NULL,
    invalidated INTEGER NOT NULL DEFAULT 0 CHECK (invalidated IN (0,1)),
    FOREIGN KEY (fact, fact_rev) REFERENCES fact(id, rev)
) STRICT;

-- Closing a chat and opening it again must not resume an old assignment.
CREATE TRIGGER chat_settings_changed
AFTER UPDATE OF project, clearance, mode, can_check, audience_rev ON chat
WHEN NEW.policy_rev = OLD.policy_rev
BEGIN
    UPDATE chat SET policy_rev = OLD.policy_rev + 1 WHERE id = NEW.id;
END;

-- A disclosure change retires the old draft, independently of the right to
-- finish a local read-only task. Regranting needs a fresh decision.
CREATE TRIGGER grant_updated AFTER UPDATE ON audience_grant
BEGIN
    UPDATE draft SET invalidated = 1
    WHERE fact = OLD.fact AND fact_rev = OLD.fact_rev AND audience_rev = OLD.audience_rev
      AND event IN (SELECT id FROM event WHERE chat = OLD.chat);
END;
CREATE TRIGGER grant_removed AFTER DELETE ON audience_grant
BEGIN
    UPDATE draft SET invalidated = 1
    WHERE fact = OLD.fact AND fact_rev = OLD.fact_rev AND audience_rev = OLD.audience_rev
      AND event IN (SELECT id FROM event WHERE chat = OLD.chat);
END;
