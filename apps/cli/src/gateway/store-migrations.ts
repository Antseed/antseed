/**
 * Schema migrations, applied in order and tracked in `user_version`.
 * Append-only: never edit a migration that has shipped.
 */
import { splitPinnedModelSql } from './pinned-model.js'
import { statementRollupMigrationSql } from './statement-rollup-sql.js'
import { usageRollupMigrationSql } from './usage-rollup-sql.js'

export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE api_keys (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    key_hint TEXT NOT NULL,
    buyer_identity TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'created',
    status TEXT NOT NULL DEFAULT 'active',
    daily_limit_usdc INTEGER,
    monthly_limit_usdc INTEGER,
    total_limit_usdc INTEGER,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    last_used_at INTEGER
  );
  CREATE TABLE gateway_requests (
    tag TEXT PRIMARY KEY,
    key_id TEXT NOT NULL,
    buyer_identity TEXT NOT NULL,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    model TEXT,
    status INTEGER,
    buyer_request_id TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX gateway_requests_key_time ON gateway_requests(key_id, started_at);
  CREATE TABLE ledger_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('spend', 'credit')),
    key_id TEXT NOT NULL,
    buyer_identity TEXT NOT NULL,
    amount_usdc INTEGER NOT NULL,
    external_ref TEXT NOT NULL UNIQUE,
    request_tag TEXT,
    seller_peer_id TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    cached_input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX ledger_entries_key_time ON ledger_entries(key_id, kind, created_at);
  `,
  `
  ALTER TABLE api_keys ADD COLUMN topup_enabled INTEGER NOT NULL DEFAULT 0;
  `,
  // v3, the console: organization (workspaces, members, invites, presets,
  // peer lists, management tokens, settings, audit log). Every existing key
  // moves into a workspace paying with the key's identity, so nothing
  // changes wallet. Keys get an owner layer (limits and policy the key's
  // owner sets on top of the admins'). Ledger rows carry the workspace,
  // member, model and end user they were spent under (request-time
  // attribution, so moving a key does not move its history); spend is
  // rolled up per key, member and workspace (lifetime and per UTC day) by a
  // trigger, so admission never scans the ledger. Request counts of pruned
  // request-log rows are kept in hourly rollups.
  `
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    buyer_identity TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    daily_limit_usdc INTEGER,
    weekly_limit_usdc INTEGER,
    monthly_limit_usdc INTEGER,
    total_limit_usdc INTEGER,
    routing_policy TEXT,
    org_routing_policy TEXT,
    wallet_address TEXT,
    created_at INTEGER NOT NULL,
    deleted_at INTEGER
  );
  CREATE TABLE members (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    email TEXT,
    org_role TEXT NOT NULL CHECK (org_role IN ('owner', 'admin', 'member')),
    status TEXT NOT NULL CHECK (status IN ('active', 'invited', 'disabled')),
    daily_limit_usdc INTEGER,
    weekly_limit_usdc INTEGER,
    monthly_limit_usdc INTEGER,
    total_limit_usdc INTEGER,
    routing_policy TEXT,
    max_keys INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX members_email ON members(lower(email)) WHERE email IS NOT NULL;
  CREATE TABLE workspace_members (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    PRIMARY KEY (workspace_id, member_id)
  );
  CREATE INDEX workspace_members_member ON workspace_members(member_id);
  CREATE TABLE invites (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    email TEXT,
    org_role TEXT NOT NULL,
    workspace_roles TEXT NOT NULL DEFAULT '[]',
    created_by TEXT,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    created_at INTEGER NOT NULL
  );
  INSERT INTO workspaces (id, name, buyer_identity, is_default, created_at)
    VALUES ('ws_default', 'Default', 'default', 1, CAST(strftime('%s', 'now') AS INTEGER) * 1000);
  INSERT INTO workspaces (id, name, buyer_identity, is_default, created_at)
    SELECT 'ws_' || buyer_identity, buyer_identity, buyer_identity, 0, MIN(created_at)
    FROM api_keys WHERE buyer_identity <> 'default' GROUP BY buyer_identity;
  ALTER TABLE api_keys ADD COLUMN workspace_id TEXT;
  ALTER TABLE api_keys ADD COLUMN owner_member_id TEXT;
  ALTER TABLE api_keys ADD COLUMN routing_policy TEXT;
  ALTER TABLE api_keys ADD COLUMN weekly_limit_usdc INTEGER;
  ALTER TABLE api_keys ADD COLUMN owner_routing_policy TEXT;
  ALTER TABLE api_keys ADD COLUMN owner_daily_limit_usdc INTEGER;
  ALTER TABLE api_keys ADD COLUMN owner_weekly_limit_usdc INTEGER;
  ALTER TABLE api_keys ADD COLUMN owner_monthly_limit_usdc INTEGER;
  ALTER TABLE api_keys ADD COLUMN owner_total_limit_usdc INTEGER;
  UPDATE api_keys SET workspace_id = CASE WHEN buyer_identity = 'default' THEN 'ws_default' ELSE 'ws_' || buyer_identity END;
  CREATE INDEX api_keys_workspace ON api_keys(workspace_id);
  CREATE INDEX api_keys_owner ON api_keys(owner_member_id);
  ALTER TABLE gateway_requests ADD COLUMN seller_peer_id TEXT;
  ALTER TABLE gateway_requests ADD COLUMN latency_ms INTEGER;
  ALTER TABLE gateway_requests ADD COLUMN end_user TEXT;
  ALTER TABLE gateway_requests ADD COLUMN workspace_id TEXT;
  ALTER TABLE gateway_requests ADD COLUMN member_id TEXT;
  ALTER TABLE gateway_requests ADD COLUMN request_body TEXT;
  ALTER TABLE gateway_requests ADD COLUMN response_body TEXT;
  ALTER TABLE gateway_requests ADD COLUMN error_code TEXT;
  ALTER TABLE gateway_requests ADD COLUMN error_message TEXT;
  ALTER TABLE gateway_requests ADD COLUMN usage_input_tokens INTEGER;
  ALTER TABLE gateway_requests ADD COLUMN usage_cached_input_tokens INTEGER;
  ALTER TABLE gateway_requests ADD COLUMN usage_output_tokens INTEGER;
  UPDATE gateway_requests SET workspace_id = (SELECT workspace_id FROM api_keys WHERE api_keys.id = gateway_requests.key_id);
  CREATE INDEX gateway_requests_time ON gateway_requests(started_at);
  CREATE INDEX gateway_requests_workspace_time ON gateway_requests(workspace_id, started_at);
  CREATE INDEX gateway_requests_member_time ON gateway_requests(member_id, started_at);
  ALTER TABLE ledger_entries ADD COLUMN workspace_id TEXT;
  ALTER TABLE ledger_entries ADD COLUMN member_id TEXT;
  ALTER TABLE ledger_entries ADD COLUMN model TEXT;
  ALTER TABLE ledger_entries ADD COLUMN end_user TEXT;
  UPDATE ledger_entries SET
    workspace_id = CASE WHEN EXISTS (SELECT 1 FROM gateway_requests r WHERE r.tag = ledger_entries.request_tag)
      THEN (SELECT COALESCE(r.workspace_id, k.workspace_id) FROM gateway_requests r LEFT JOIN api_keys k ON k.id = r.key_id WHERE r.tag = ledger_entries.request_tag)
      ELSE (SELECT k.workspace_id FROM api_keys k WHERE k.id = ledger_entries.key_id) END,
    member_id = CASE WHEN EXISTS (SELECT 1 FROM gateway_requests r WHERE r.tag = ledger_entries.request_tag)
      THEN (SELECT r.member_id FROM gateway_requests r WHERE r.tag = ledger_entries.request_tag)
      ELSE (SELECT k.owner_member_id FROM api_keys k WHERE k.id = ledger_entries.key_id) END,
    model = (SELECT r.model FROM gateway_requests r WHERE r.tag = ledger_entries.request_tag),
    end_user = (SELECT r.end_user FROM gateway_requests r WHERE r.tag = ledger_entries.request_tag);
  DROP INDEX ledger_entries_key_time;
  CREATE INDEX ledger_entries_key_time ON ledger_entries(key_id, kind, created_at, amount_usdc);
  CREATE INDEX ledger_entries_member_time ON ledger_entries(member_id, kind, created_at, amount_usdc);
  CREATE INDEX ledger_entries_workspace_time ON ledger_entries(workspace_id, kind, created_at, amount_usdc);
  CREATE INDEX ledger_entries_request ON ledger_entries(request_tag);
  CREATE INDEX ledger_entries_time ON ledger_entries(created_at);
  CREATE TABLE spend_totals (
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('key', 'member', 'workspace')),
    scope_id TEXT NOT NULL,
    total_usdc INTEGER NOT NULL,
    PRIMARY KEY (scope_kind, scope_id)
  ) WITHOUT ROWID;
  CREATE TABLE spend_daily (
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('key', 'member', 'workspace')),
    scope_id TEXT NOT NULL,
    day_start INTEGER NOT NULL,
    amount_usdc INTEGER NOT NULL,
    PRIMARY KEY (scope_kind, scope_id, day_start)
  ) WITHOUT ROWID;
  INSERT INTO spend_daily (scope_kind, scope_id, day_start, amount_usdc)
    SELECT 'key', key_id, (created_at / 86400000) * 86400000, -SUM(amount_usdc) FROM ledger_entries WHERE kind = 'spend' GROUP BY 2, 3;
  INSERT INTO spend_daily (scope_kind, scope_id, day_start, amount_usdc)
    SELECT 'member', member_id, (created_at / 86400000) * 86400000, -SUM(amount_usdc) FROM ledger_entries
    WHERE kind = 'spend' AND member_id IS NOT NULL GROUP BY 2, 3;
  INSERT INTO spend_daily (scope_kind, scope_id, day_start, amount_usdc)
    SELECT 'workspace', workspace_id, (created_at / 86400000) * 86400000, -SUM(amount_usdc) FROM ledger_entries
    WHERE kind = 'spend' AND workspace_id IS NOT NULL GROUP BY 2, 3;
  INSERT INTO spend_totals (scope_kind, scope_id, total_usdc)
    SELECT scope_kind, scope_id, SUM(amount_usdc) FROM spend_daily GROUP BY scope_kind, scope_id;
  CREATE TRIGGER ledger_entries_spend_rollup AFTER INSERT ON ledger_entries WHEN NEW.kind = 'spend' BEGIN
    INSERT INTO spend_totals (scope_kind, scope_id, total_usdc) VALUES ('key', NEW.key_id, -NEW.amount_usdc)
      ON CONFLICT (scope_kind, scope_id) DO UPDATE SET total_usdc = total_usdc + excluded.total_usdc;
    INSERT INTO spend_totals (scope_kind, scope_id, total_usdc) SELECT 'member', NEW.member_id, -NEW.amount_usdc WHERE NEW.member_id IS NOT NULL
      ON CONFLICT (scope_kind, scope_id) DO UPDATE SET total_usdc = total_usdc + excluded.total_usdc;
    INSERT INTO spend_totals (scope_kind, scope_id, total_usdc) SELECT 'workspace', NEW.workspace_id, -NEW.amount_usdc WHERE NEW.workspace_id IS NOT NULL
      ON CONFLICT (scope_kind, scope_id) DO UPDATE SET total_usdc = total_usdc + excluded.total_usdc;
    INSERT INTO spend_daily (scope_kind, scope_id, day_start, amount_usdc) VALUES ('key', NEW.key_id, (NEW.created_at / 86400000) * 86400000, -NEW.amount_usdc)
      ON CONFLICT (scope_kind, scope_id, day_start) DO UPDATE SET amount_usdc = amount_usdc + excluded.amount_usdc;
    INSERT INTO spend_daily (scope_kind, scope_id, day_start, amount_usdc)
      SELECT 'member', NEW.member_id, (NEW.created_at / 86400000) * 86400000, -NEW.amount_usdc WHERE NEW.member_id IS NOT NULL
      ON CONFLICT (scope_kind, scope_id, day_start) DO UPDATE SET amount_usdc = amount_usdc + excluded.amount_usdc;
    INSERT INTO spend_daily (scope_kind, scope_id, day_start, amount_usdc)
      SELECT 'workspace', NEW.workspace_id, (NEW.created_at / 86400000) * 86400000, -NEW.amount_usdc WHERE NEW.workspace_id IS NOT NULL
      ON CONFLICT (scope_kind, scope_id, day_start) DO UPDATE SET amount_usdc = amount_usdc + excluded.amount_usdc;
  END;
  CREATE TABLE request_rollups (
    hour_start INTEGER NOT NULL,
    key_id TEXT NOT NULL,
    workspace_id TEXT,
    member_id TEXT,
    model TEXT,
    seller_peer_id TEXT,
    end_user TEXT,
    requests INTEGER NOT NULL,
    failed_requests INTEGER NOT NULL
  );
  CREATE INDEX request_rollups_time ON request_rollups(hour_start);
  CREATE INDEX request_rollups_key ON request_rollups(key_id, hour_start);
  CREATE TABLE peer_lists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    peer_ids TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE presets (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    workspace_id TEXT,
    model TEXT NOT NULL,
    routing_policy TEXT,
    system_prompt TEXT,
    params TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX presets_slug ON presets(slug, COALESCE(workspace_id, ''));
  CREATE TABLE admin_tokens (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    hint TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('admin', 'read')),
    created_by TEXT,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  );
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE audit_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    at INTEGER NOT NULL,
    actor_kind TEXT NOT NULL,
    actor_id TEXT,
    actor_label TEXT,
    action TEXT NOT NULL,
    target_kind TEXT,
    target_id TEXT,
    target_label TEXT,
    details TEXT NOT NULL DEFAULT '{}',
    ip TEXT
  );
  CREATE INDEX audit_log_actor ON audit_log(actor_id, seq);
  CREATE INDEX audit_log_action ON audit_log(action, seq);
  CREATE TABLE console_recovery_tokens (
    token_hash TEXT PRIMARY KEY,
    member_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
  `,
  // Console and CLI chat history: one row per conversation, its AI SDK UIMessages as JSON.
  `
  CREATE TABLE chat_threads (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    owner_kind TEXT NOT NULL CHECK (owner_kind IN ('member', 'key')),
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    model TEXT,
    peer_id TEXT,
    messages TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX chat_threads_owner ON chat_threads(owner_kind, owner_id, workspace_id, updated_at);
  `,
  // Requests a free seller served: the buyer reports no spend for them, so their cost is known ($0), not pending.
  `
  ALTER TABLE gateway_requests ADD COLUMN served_free INTEGER NOT NULL DEFAULT 0;
  `,
  // Deposits credited to a workspace wallet, as verified on-chain, and who approved each one (deposit confirmations).
  `
  CREATE TABLE deposits (
    tx_hash TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    wallet TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('relay', 'direct')),
    credited_usdc INTEGER NOT NULL,
    fee_usdc INTEGER NOT NULL DEFAULT 0,
    block_number INTEGER NOT NULL,
    block_time INTEGER NOT NULL,
    sources TEXT NOT NULL DEFAULT '[]',
    approved_by_id TEXT,
    approved_by_label TEXT,
    approved_at INTEGER,
    approval_note TEXT,
    recorded_at INTEGER NOT NULL
  );
  CREATE INDEX deposits_workspace ON deposits(workspace_id, block_time);
  `,
  // Pinned requests (`<peerId>@<model>`) recorded the pin in the model: keep the model, and the pin as the seller when none was reported.
  [splitPinnedModelSql('gateway_requests'), splitPinnedModelSql('request_rollups'), splitPinnedModelSql('ledger_entries')].join('\n'),
  // Streamed answers: the buyer's time to the seller's first frame, and output tokens per second after it.
  `
  ALTER TABLE gateway_requests ADD COLUMN first_token_ms INTEGER;
  ALTER TABLE gateway_requests ADD COLUMN tokens_per_second REAL;
  `,
  // Native video jobs: a job is charged once, on the retrieve that delivers its file. Each request
  // records its part ('create', 'poll' or 'delivery') and the job ID, so a create shows its job's charge.
  `
  ALTER TABLE gateway_requests ADD COLUMN video_action TEXT;
  ALTER TABLE gateway_requests ADD COLUMN video_job_id TEXT;
  CREATE INDEX gateway_requests_video_job ON gateway_requests(video_job_id) WHERE video_job_id IS NOT NULL;
  `,
  // Accepted video jobs not yet delivered: their price counts against the caps of whoever created them until the
  // video is delivered, the job fails or the row expires, also across gateway restarts.
  `
  CREATE TABLE video_commitments (
    job TEXT PRIMARY KEY,
    key_id TEXT NOT NULL,
    member_id TEXT,
    workspace_id TEXT NOT NULL,
    amount_usdc INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    delivered_at INTEGER
  );
  `,
  // Requests a routing service ranked: the router (peer and service), which of its recommendations served
  // the request (1 = its first pick) and the model that answered. Spend that paid a router for its ranking
  // is a routing fee; every spend of a routed request names its router, so usage can group by router.
  `
  ALTER TABLE gateway_requests ADD COLUMN router_peer_id TEXT;
  ALTER TABLE gateway_requests ADD COLUMN router_service TEXT;
  ALTER TABLE gateway_requests ADD COLUMN router_rank INTEGER;
  ALTER TABLE gateway_requests ADD COLUMN served_model TEXT;
  ALTER TABLE ledger_entries ADD COLUMN routing_fee INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE ledger_entries ADD COLUMN router_peer_id TEXT;
  ALTER TABLE request_rollups ADD COLUMN router_peer_id TEXT;
  `,
  // Models and routers a console member (or an API-key session) starred, listed first on the Models page.
  `
  CREATE TABLE favorite_models (
    owner_kind TEXT NOT NULL CHECK (owner_kind IN ('member', 'key')),
    owner_id TEXT NOT NULL,
    model TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (owner_kind, owner_id, model)
  );
  `,
  // Model-routed requests: why automatic routing picked the seller that served it (its rank, how it was
  // picked and the numbers it was ranked by), as the buyer reported it.
  `
  ALTER TABLE gateway_requests ADD COLUMN route_selection TEXT;
  `,
  // Deposit confirmations also cover USDC sent to the workspace wallet ('transfer'): the transfers that
  // funded its sweeps. One transaction can pay several workspace wallets (an exchange's batched
  // withdrawal), so a deposit is keyed by workspace and transaction. SQLite cannot widen a CHECK or
  // change a primary key, so the table is rebuilt.
  `
  CREATE TABLE deposits_v2 (
    tx_hash TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    wallet TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('relay', 'direct', 'transfer')),
    credited_usdc INTEGER NOT NULL,
    fee_usdc INTEGER NOT NULL DEFAULT 0,
    block_number INTEGER NOT NULL,
    block_time INTEGER NOT NULL,
    sources TEXT NOT NULL DEFAULT '[]',
    approved_by_id TEXT,
    approved_by_label TEXT,
    approved_at INTEGER,
    approval_note TEXT,
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, tx_hash)
  );
  INSERT INTO deposits_v2 (tx_hash, workspace_id, wallet, kind, credited_usdc, fee_usdc, block_number, block_time, sources,
    approved_by_id, approved_by_label, approved_at, approval_note, recorded_at)
  SELECT tx_hash, workspace_id, wallet, kind, credited_usdc, fee_usdc, block_number, block_time, sources,
    approved_by_id, approved_by_label, approved_at, approval_note, recorded_at FROM deposits;
  DROP TABLE deposits;
  ALTER TABLE deposits_v2 RENAME TO deposits;
  CREATE INDEX deposits_workspace ON deposits(workspace_id, block_time);
  `,
  // Purchase statements: the company a workspace buys for (printed on its statements), and each month's
  // statement once final, kept as issued so later changes (seller names, the exchange rate) never alter it.
  `
  CREATE TABLE billing_profiles (
    workspace_id TEXT PRIMARY KEY,
    company_name TEXT NOT NULL,
    address TEXT NOT NULL,
    country TEXT NOT NULL,
    vat_number TEXT,
    registration_number TEXT,
    vat_valid INTEGER,
    vat_checked_at INTEGER,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE purchase_statements (
    workspace_id TEXT NOT NULL,
    period TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY (workspace_id, period)
  );
  -- The model a seller actually served, which a router picks: statements list purchases by it. Copied
  -- from the request log while it still has it (spend can reach the ledger before the response names it).
  ALTER TABLE ledger_entries ADD COLUMN served_model TEXT;
  UPDATE ledger_entries SET served_model = (SELECT served_model FROM gateway_requests WHERE tag = ledger_entries.request_tag)
    WHERE routing_fee = 0 AND request_tag IS NOT NULL;
  `,
  // Billing details take any company: free-form additional details, and tax IDs are no longer checked
  // (vat_valid and vat_checked_at stay unused).
  `
  ALTER TABLE billing_profiles ADD COLUMN notes TEXT;
  `,
  // The buyer's price for an accepted video create, logged with its job: a create's reservation left by a
  // gateway that stopped before storing the job's commitment is recovered at this price, not the whole room.
  // Requests still in flight are found without a scan (a restart finishes those a stopped gateway left).
  `
  ALTER TABLE gateway_requests ADD COLUMN video_price_usdc INTEGER;
  CREATE INDEX gateway_requests_unfinished ON gateway_requests(key_id) WHERE finished_at IS NULL;
  `,
  // Usage per hour and attribution, kept by triggers as requests and spend are written, so usage reads
  // (reports, key totals, savings, seller stats) never scan the request log or the ledger, however long
  // they grow. Rows recorded before are rolled up in the background (see `backfillUsageRollup`); until
  // that is done, reads use the log and the ledger as before. Pruned request counts move over from
  // `request_rollups`, which nothing writes any more.
  usageRollupMigrationSql(),
  // Alerts: each workspace's thresholds, where its alerts go (webhook, Telegram, email), what is open
  // (an incident is alerted once until it closes, also across restarts) and a log of what was delivered.
  `
  CREATE TABLE alert_settings (
    workspace_id TEXT PRIMARY KEY,
    low_balance_usdc INTEGER,
    topup_target_usdc INTEGER,
    limit_warn_percent INTEGER,
    repeat_minutes INTEGER,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE alert_destinations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    target TEXT NOT NULL,
    secret TEXT,
    events TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    last_sent_at INTEGER,
    last_error TEXT
  );
  CREATE INDEX alert_destinations_workspace ON alert_destinations(workspace_id);
  CREATE TABLE alert_incidents (
    workspace_id TEXT NOT NULL,
    incident TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    last_sent_at INTEGER,
    PRIMARY KEY (workspace_id, incident)
  );
  CREATE TABLE alert_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL,
    destination_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    summary TEXT NOT NULL,
    ok INTEGER NOT NULL,
    error TEXT,
    at INTEGER NOT NULL
  );
  CREATE INDEX alert_deliveries_workspace ON alert_deliveries(workspace_id, at);
  `,
  // Purchase statements per month, workspace, wallet, seller and service, kept by triggers as spend is
  // written, so a statement and the list of them never scan the ledger, however long it grows. Rows
  // recorded before are rolled up in the background (see `backfillStatementRollup`); until that is
  // done, statements read the ledger as before.
  statementRollupMigrationSql(),
  // When each member joined (first used an invite, claimed the console, or added a sign-in method), so a member
  // who never joined can be told apart from one who joined and later lost every sign-in method. Backfilled from
  // used invites, then from the member's own sign-in, claim or sign-in method in the audit log; a member no
  // invite or invite audit entry names (the first owner) joined when created. Members with sign-in methods are
  // marked by console auth when it opens the database.
  `
  ALTER TABLE members ADD COLUMN joined_at INTEGER;
  UPDATE members SET joined_at = COALESCE(
    (SELECT MIN(i.used_at) FROM invites i WHERE i.member_id = members.id AND i.used_at IS NOT NULL),
    (SELECT MIN(a.at) FROM audit_log a WHERE a.actor_kind = 'member' AND a.actor_id = members.id
      AND a.action IN ('auth.sign_in', 'auth.credential_add', 'auth.invite_accept', 'auth.recovery_claim')),
    CASE
      WHEN EXISTS (SELECT 1 FROM invites i WHERE i.member_id = members.id) THEN NULL
      WHEN EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'invite.create' AND a.target_kind = 'member' AND a.target_id = members.id) THEN NULL
      ELSE created_at
    END
  );
  `,
  // A member an admin enabled before migration 21 counts as joined from then: while active they could sign in
  // through Cloudflare Access by email, which leaves no credential or sign-in record of its own. Enabling
  // someone who never joined is refused since, so only older enables count.
  `
  UPDATE members SET joined_at = (
    SELECT MIN(a.at) FROM audit_log a WHERE a.action = 'member.enable' AND a.target_kind = 'member' AND a.target_id = members.id
  )
  WHERE joined_at IS NULL
    AND EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'member.enable' AND a.target_kind = 'member' AND a.target_id = members.id);
  `,
  // x402 top-ups handed to the network's relayers, by payer and nonce: written before anyone else sees the
  // payment, so the key it tops up, and where on the chain to look for it, survive a lost answer or a restart.
  // Settled from the chain alone; `paid` rows are booked to the ledger once.
  `
  CREATE TABLE topup_payments (
    network TEXT NOT NULL,
    payer TEXT NOT NULL,
    nonce TEXT NOT NULL,
    key_id TEXT NOT NULL,
    buyer_identity TEXT NOT NULL,
    pay_to TEXT NOT NULL,
    amount_usdc INTEGER NOT NULL,
    valid_before INTEGER NOT NULL,
    from_block INTEGER NOT NULL,
    signature_hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'not_paid')),
    transaction_hash TEXT,
    reason TEXT,
    created_at INTEGER NOT NULL,
    checked_at INTEGER,
    settled_at INTEGER,
    PRIMARY KEY (network, payer, nonce)
  );
  CREATE INDEX topup_payments_pending ON topup_payments(checked_at, created_at) WHERE status = 'pending';
  `,
  // Reminders of verifier alerts have their own setting, which workspace admins cannot change.
  `
  ALTER TABLE alert_settings ADD COLUMN verifier_repeat_minutes INTEGER;
  `,
  // The answers to requests sold without an API key, each to one x402 payment. An answer waits a day for a payment, and
  // is kept a day after that was sent, and a day after it has settled. `terms_hash` is the file and the routing policy
  // that it was made under: while it waits, it is for sale only under these. `payment_id` is the payment once it was sent
  // to be settled: the hash of the transaction that its payer signed, with `signature`. `max_input_bytes` is how long its
  // request could be then, `facilitator` the URL that it was sent to, `requirements` what it has to pay, and `times_sent`
  // how often it was sent. `settled_at` is when the gateway learned that it has settled, and `transaction_id` the ledger
  // transaction, if the facilitator has named it. The request itself is not kept, only a hash.
  `
  CREATE TABLE sold_answers (
    id INTEGER PRIMARY KEY,
    payer TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    terms_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    answer BLOB NOT NULL,
    payment_id TEXT UNIQUE,
    signature TEXT,
    max_input_bytes INTEGER,
    facilitator TEXT,
    requirements TEXT,
    sent_at INTEGER,
    times_sent INTEGER NOT NULL DEFAULT 0,
    settled_at INTEGER,
    transaction_id TEXT UNIQUE
  );
  CREATE INDEX sold_answers_unpaid ON sold_answers(payer) WHERE settled_at IS NULL;
  CREATE INDEX sold_answers_age ON sold_answers(COALESCE(settled_at, sent_at, created_at), LENGTH(answer));
  `,
]
