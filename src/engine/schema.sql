PRAGMA foreign_keys=ON;
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
PRAGMA synchronous=FULL;
PRAGMA secure_delete=ON;

-- A file is bound to exactly one tenant, owner and environment.
CREATE TABLE IF NOT EXISTS settings (
 id INTEGER PRIMARY KEY CHECK(id=1), tenant TEXT NOT NULL, owner TEXT NOT NULL,
 environment TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0,
 last_stop INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS chats (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, project TEXT NOT NULL,
 internal INTEGER NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('off','observe','draft','auto')),
 level INTEGER NOT NULL CHECK(level BETWEEN 0 AND 3), learn INTEGER NOT NULL,
 work INTEGER NOT NULL, quiet_start INTEGER NOT NULL, quiet_end INTEGER NOT NULL,
 version INTEGER NOT NULL DEFAULT 1, audience TEXT NOT NULL DEFAULT '',
 audience_rev INTEGER NOT NULL DEFAULT 1, enabled_at INTEGER NOT NULL,
 watermark INTEGER NOT NULL DEFAULT 0, healthy INTEGER NOT NULL DEFAULT 0
) STRICT;
-- Creation time, independent of lastModifiedDateTime (e.g. reactions).
CREATE TABLE IF NOT EXISTS owner_activity (
 chat TEXT PRIMARY KEY REFERENCES chats(id), last_reply INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS events (
 id INTEGER PRIMARY KEY, chat TEXT NOT NULL REFERENCES chats(id), msg TEXT NOT NULL, etag TEXT NOT NULL,
 author TEXT NOT NULL, actor TEXT NOT NULL, body TEXT NOT NULL,
 created INTEGER NOT NULL, modified INTEGER NOT NULL, observed INTEGER NOT NULL,
 content_hash TEXT NOT NULL, current INTEGER NOT NULL DEFAULT 1,
 route TEXT NOT NULL, intent TEXT NOT NULL DEFAULT 'review', reason TEXT NOT NULL DEFAULT '',
 version INTEGER NOT NULL DEFAULT 1, policy INTEGER NOT NULL, audience_rev INTEGER NOT NULL,
 episode INTEGER, due INTEGER NOT NULL, draft TEXT, edited INTEGER NOT NULL DEFAULT 0,
 risk INTEGER NOT NULL DEFAULT 1, UNIQUE(chat,msg,etag)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS head ON events(chat,msg) WHERE current=1;
CREATE INDEX IF NOT EXISTS event_schedule ON events(route,due);
CREATE INDEX IF NOT EXISTS timeline ON events(chat,created);
CREATE INDEX IF NOT EXISTS episode_items ON events(episode,current,id);
CREATE TABLE IF NOT EXISTS facts (
 id INTEGER NOT NULL, rev INTEGER NOT NULL, project TEXT NOT NULL, topic TEXT NOT NULL,
 value TEXT NOT NULL, kind TEXT NOT NULL, level INTEGER NOT NULL, source INTEGER REFERENCES events(id),
 status TEXT NOT NULL CHECK(status IN ('active','candidate','retired','deleted')),
 recorded INTEGER NOT NULL, ended INTEGER, valid_from INTEGER NOT NULL, valid_until INTEGER,
 PRIMARY KEY(id,rev)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_fact ON facts(id) WHERE status IN ('active','candidate');
CREATE TABLE IF NOT EXISTS grants (
 fact INTEGER NOT NULL, rev INTEGER NOT NULL, chat TEXT NOT NULL REFERENCES chats(id),
 audience_rev INTEGER NOT NULL, can_read INTEGER NOT NULL, disclose INTEGER NOT NULL,
 PRIMARY KEY(fact,rev,chat), FOREIGN KEY(fact,rev) REFERENCES facts(id,rev)
) STRICT;
CREATE INDEX IF NOT EXISTS target_grants ON grants(chat,audience_rev,fact,rev);
CREATE VIEW IF NOT EXISTS visible AS
 SELECT c.id AS chat,f.* FROM chats c JOIN grants g ON g.chat=c.id AND g.audience_rev=c.audience_rev
 JOIN facts f ON f.id=g.fact AND f.rev=g.rev AND f.project=c.project
 WHERE c.mode!='off' AND c.audience!='' AND c.level>=f.level
 AND (c.internal OR f.level=0) AND g.can_read=1 AND g.disclose=1 AND f.status='active'
 AND (f.source IS NULL OR EXISTS (SELECT 1 FROM events s JOIN chats origin ON s.chat=origin.id
       WHERE s.id=f.source AND s.current=1 AND s.audience_rev=origin.audience_rev AND origin.healthy=1
       AND origin.mode!='off' AND origin.learn=1 AND s.route!='deleted'));
CREATE TABLE IF NOT EXISTS dependencies (
 event INTEGER NOT NULL REFERENCES events(id), fact INTEGER NOT NULL, rev INTEGER NOT NULL,
 PRIMARY KEY(event,fact,rev), FOREIGN KEY(fact,rev) REFERENCES facts(id,rev)
) STRICT;
CREATE INDEX IF NOT EXISTS reverse_links ON dependencies(fact,rev);
CREATE TABLE IF NOT EXISTS tickets (
 id INTEGER PRIMARY KEY, event INTEGER UNIQUE NOT NULL REFERENCES events(id),
 kind TEXT NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL,
 generation INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0,
 digest TEXT, mandate_until INTEGER NOT NULL, actor TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS approvals (
 event INTEGER NOT NULL REFERENCES events(id), revision INTEGER NOT NULL,
 digest TEXT NOT NULL, approved INTEGER NOT NULL, automatic INTEGER NOT NULL,
 PRIMARY KEY(event,revision)
) STRICT;
CREATE TABLE IF NOT EXISTS outbox (
 event INTEGER PRIMARY KEY REFERENCES events(id), revision INTEGER NOT NULL,
 state TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
 lease_until INTEGER, receipt TEXT, FOREIGN KEY(event,revision) REFERENCES approvals(event,revision)
) STRICT;
CREATE TABLE IF NOT EXISTS samples (
 event INTEGER PRIMARY KEY REFERENCES events(id), chat TEXT NOT NULL, scenario TEXT NOT NULL,
 version INTEGER NOT NULL, ok INTEGER NOT NULL, at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS proposals (
 ticket INTEGER PRIMARY KEY REFERENCES tickets(id), request TEXT NOT NULL, state TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS audit (
 id INTEGER PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS recent_samples ON samples(chat,scenario,version,at DESC,event DESC);
CREATE INDEX IF NOT EXISTS queue_by_due ON outbox(state,due,event);
PRAGMA user_version=1;
