/**
 * The SQL of the monthly statement rollup (`statement_monthly`, migration 20):
 * what one ledger row adds to it. The migration's triggers and the background
 * backfill of older rows (`GatewayStore.backfillStatementRollup`) both build
 * on these, so a row counts the same whichever path rolled it up.
 *
 * Part of a shipped migration: never edit. A change of what the rollup counts
 * is a new migration with new triggers (and a rebuilt rollup).
 *
 * A rollup row is one UTC month of a workspace's paid spend from one wallet
 * (buyer identity), per seller, service and kind, as a statement lists it
 * (`GatewayStore.statementLines`): the spend rows of the ledger (`kind =
 * 'spend'`, a negative amount), the service being the model the seller served,
 * or for a routing fee the routing service asked for. `''` stands for none,
 * since a primary key can't group NULLs.
 *
 * A request counts once per line however many charges it carried: a spend
 * row counts when no other rolled-up spend row of the same request is on the
 * same line (seller, service, kind and month; the wallet aside, which a
 * request never changes). A spend row without a request tag counts on its own.
 */

/** The first millisecond of the UTC month of `time` (epoch ms). */
const MONTH = (time: string) => `CAST(strftime('%s', ${time} / 1000, 'unixepoch', 'start of month') AS INTEGER) * 1000`

/** The service a statement lists ledger row `alias` under (migration 20's rule; a new rule is a new expression). */
export const statementServiceSql = (alias: string) => `CASE WHEN ${alias}.routing_fee = 1 THEN ${alias}.model ELSE COALESCE(${alias}.served_model, ${alias}.model) END`
const SERVICE = statementServiceSql

/** Whether ledger row `alias` is paid spend, which statements list (migration 20's rule, like `statementServiceSql`). */
export const paidStatementSpendSql = (alias: string) => `${alias}.kind = 'spend' AND ${alias}.amount_usdc < 0`
const PAID = paidStatementSpendSql

/** The rollup's key columns and what each is of ledger row `alias`, workspace first: statements read one workspace's month. */
const KEY_PARTS: ReadonlyArray<readonly [string, (alias: string) => string]> = [
  ['workspace_id', (alias) => `COALESCE(${alias}.workspace_id, '')`],
  ['month_start', (alias) => MONTH(`${alias}.created_at`)],
  ['buyer_identity', (alias) => `${alias}.buyer_identity`],
  ['seller_peer_id', (alias) => `COALESCE(${alias}.seller_peer_id, '')`],
  ['service', (alias) => `COALESCE(${SERVICE(alias)}, '')`],
  ['routing_fee', (alias) => `${alias}.routing_fee`],
]
const KEY_COLUMNS = KEY_PARTS.map(([column]) => column).join(', ')
const TOTALS = ['requests', 'input_tokens', 'cached_input_tokens', 'output_tokens', 'spent_usdc'] as const

/** Rows the triggers keep: above `ledger_from`, or at most the backfill's cursor (see `usage-rollup-sql.ts`). */
const kept = (alias: string) =>
  `EXISTS (SELECT 1 FROM statement_rollup_state s WHERE ${alias}.id > s.ledger_from OR ${alias}.id <= s.ledger_cursor)`

/** Another spend row `t` of the request of row `alias` on the same statement line, that `rolled` admits. */
function sameLine(alias: string, rolled: string): string {
  return `EXISTS (SELECT 1 FROM ledger_entries t WHERE t.request_tag = ${alias}.request_tag AND t.id <> ${alias}.id AND ${PAID('t')}
    AND t.workspace_id IS ${alias}.workspace_id AND t.seller_peer_id IS ${alias}.seller_peer_id AND t.routing_fee = ${alias}.routing_fee
    AND ${SERVICE('t')} IS ${SERVICE(alias)} AND ${MONTH('t.created_at')} = ${MONTH(`${alias}.created_at`)}
    AND (${rolled}))`
}

function keys(alias: string): string[] {
  return KEY_PARTS.map(([, expression]) => expression(alias))
}

type Total = typeof TOTALS[number]

/** What spend row `alias` adds (`sign` 1) or takes back (-1), counting its request unless `counted` says not. */
function totals(alias: string, counted: string, sign: 1 | -1): Record<Total, string> {
  const s = sign === 1 ? '' : '-'
  return {
    requests: `${s}(CASE WHEN ${alias}.request_tag IS NULL OR NOT ${counted} THEN 1 ELSE 0 END)`,
    input_tokens: `${s}${alias}.input_tokens`,
    cached_input_tokens: `${s}${alias}.cached_input_tokens`,
    output_tokens: `${s}${alias}.output_tokens`,
    spent_usdc: `${s}(-${alias}.amount_usdc)`,
  }
}

/**
 * `INSERT … SELECT` into the rollup, adding `totals` to the row of `keys`. `tail` (FROM and WHERE) completes the
 * SELECT; `grouped` sums many source rows per key (GROUP BY the keys' positions).
 */
function upsert(keys: string[], totals: Record<Total, string>, tail: string, grouped = false): string {
  const values = TOTALS.map((column) => grouped ? `SUM(${totals[column]})` : totals[column])
  return `
    INSERT INTO statement_monthly (${KEY_COLUMNS}, ${TOTALS.join(', ')})
    SELECT ${[...keys, ...values].join(', ')}
    ${tail}
    ${grouped ? `GROUP BY ${keys.map((_, index) => index + 1).join(', ')}` : ''}
    ON CONFLICT (${KEY_COLUMNS}) DO UPDATE SET
      ${TOTALS.map((column) => `${column} = ${column} + excluded.${column}`).join(',\n      ')};`
}

/** A trigger's row: another rolled-up spend row of its request on its line. */
const rolledSibling = (alias: 'NEW' | 'OLD') => sameLine(alias, kept('t'))

const CHANGED = ['workspace_id', 'buyer_identity', 'seller_peer_id', 'model', 'served_model', 'routing_fee', 'created_at', 'kind', 'amount_usdc',
  'input_tokens', 'cached_input_tokens', 'output_tokens', 'request_tag'].map((column) => `OLD.${column} IS NOT NEW.${column}`).join(' OR ')

/** Migration 20: the rollup, its triggers and the backfill's state. */
export function statementRollupMigrationSql(): string {
  return `
  CREATE TABLE statement_monthly (
    workspace_id TEXT NOT NULL,
    month_start INTEGER NOT NULL,
    buyer_identity TEXT NOT NULL,
    seller_peer_id TEXT NOT NULL,
    service TEXT NOT NULL,
    routing_fee INTEGER NOT NULL,
    ${TOTALS.map((column) => `${column} INTEGER NOT NULL DEFAULT 0`).join(',\n    ')},
    PRIMARY KEY (${KEY_COLUMNS})
  ) WITHOUT ROWID;
  -- The shared-wallet check: which workspaces paid from a wallet before a month (GatewayStore.workspacesSpendingFrom).
  CREATE INDEX statement_monthly_buyer_month ON statement_monthly (buyer_identity, month_start, workspace_id)
    WHERE spent_usdc > 0 AND workspace_id <> '';
  CREATE TABLE statement_rollup_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    ledger_from INTEGER NOT NULL,
    ledger_cursor INTEGER NOT NULL
  );
  INSERT INTO statement_rollup_state (id, ledger_from, ledger_cursor) SELECT 1, COALESCE((SELECT MAX(id) FROM ledger_entries), 0), 0;
  CREATE TRIGGER statement_monthly_ledger_insert AFTER INSERT ON ledger_entries WHEN ${PAID('NEW')} AND ${kept('NEW')} BEGIN
    ${upsert(keys('NEW'), totals('NEW', rolledSibling('NEW'), 1), 'WHERE true')}
  END;
  CREATE TRIGGER statement_monthly_ledger_update AFTER UPDATE ON ledger_entries WHEN (${CHANGED}) AND ${kept('OLD')} BEGIN
    ${upsert(keys('OLD'), totals('OLD', rolledSibling('OLD'), -1), `WHERE ${PAID('OLD')}`)}
    ${upsert(keys('NEW'), totals('NEW', rolledSibling('NEW'), 1), `WHERE ${PAID('NEW')}`)}
  END;
  `
}

/**
 * The backfill of ledger rows with ids in `(?, ?]`, grouped into the rollup.
 * A request is counted by its first row in the chunk, unless a row the rollup
 * already has (an earlier chunk's, or one the triggers kept) counts it.
 */
export function statementRollupBackfillSql(): string {
  const rolled = 't.id < b.id OR t.id > (SELECT ledger_from FROM statement_rollup_state WHERE id = 1)'
  return upsert(keys('b'), totals('b', sameLine('b', rolled), 1), `FROM ledger_entries b WHERE b.id > ? AND b.id <= ? AND ${PAID('b')}`, true)
}
