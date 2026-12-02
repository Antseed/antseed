/**
 * Purchase statements: per month, what the workspace bought from which
 * sellers, with the settlement transactions that paid them and the money
 * that came in, as a printable document a finance team can keep with its
 * books. The workspace's billing details name the buyer on it. It is a record
 * of purchases, not an invoice: sellers are paid directly from the credits
 * and issue none.
 */
import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Badge, Button, DataTable, EmptyState, Logo, Modal, Panel, Switch, TextAreaField, TextField } from '@antseed/ui'
import { api, errorMessage } from '../api'
import type { BillingProfile, BillingProfileInput, PurchaseStatement, StatementSummary, StatementSupplier } from '../api/types'
import { useConsole } from '../app/context'
import { Icon } from '../components/icons'
import { Mono, QueryView } from '../components/ui'
import { csvCell } from '../lib/csv'
import { formatNumber, formatUsd, shortId } from '../lib/format'
import { useConsoleMutation } from '../lib/mutations'
import { qk, useChain, useStatus } from '../lib/queries'
import { href, linkHandler, navigate } from '../lib/router'

const statementPath = (period: string) => `wallet/statements/${period}`
const depositPath = (txHash: string) => `wallet/deposits/${txHash}`
/** Settlement transactions listed per seller on the page; the CSV has every one. */
const LISTED_SETTLEMENTS = 8
/** This viewer's choice of model details on statements (a convenience, kept in the browser). */
const DETAILS_KEY = 'gc.statement.details'

/** "October 2026". */
function monthName(period: string): string {
  const [year, month] = period.split('-').map(Number)
  return new Date(Date.UTC(year!, month! - 1, 1)).toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
}

const utcDate = (epochMs: number) => new Date(epochMs).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

/** "12.34" (more decimals only for amounts under a cent). */
function usdc(amount: string): string {
  const value = Number(amount)
  return value !== 0 && Math.abs(value) < 0.01 ? value.toFixed(6).replace(/0+$/, '') : value.toFixed(2)
}

function supplierName(supplier: StatementSupplier): string {
  if (supplier.name) return supplier.name
  return supplier.peerId ? `Seller ${shortId(supplier.peerId)}` : 'Unknown seller'
}

function serviceLabel(line: StatementSupplier['lines'][number]): string {
  if (line.kind === 'routing') return `Routing fee${line.service ? ` (${line.service})` : ''}`
  return line.service ?? 'Unknown model'
}

/** Requests and tokens of a provider's purchases (a routing fee is not a request). */
function supplierUsage(supplier: StatementSupplier) {
  return supplier.lines.reduce((sum, line) => ({
    requests: sum.requests + (line.kind === 'routing' ? 0 : line.requests),
    inputTokens: sum.inputTokens + line.inputTokens,
    cachedInputTokens: sum.cachedInputTokens + line.cachedInputTokens,
    outputTokens: sum.outputTokens + line.outputTokens,
  }), { requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 })
}

/**
 * The statement as CSV, for importing into bookkeeping software: one purchase
 * line per provider, or with `details` one per provider and model; every
 * settlement and deposit either way.
 */
function statementCsv(statement: PurchaseStatement, details: boolean): string {
  const rows: Array<Array<string | number>> = [['reference', 'period', 'type', 'seller', 'seller_address', 'service', 'requests', 'input_tokens', 'cached_input_tokens', 'output_tokens', 'amount_usdc', 'tx_hash', 'date_utc']]
  for (const supplier of statement.suppliers) {
    if (!details && supplier.lines.length) {
      const usage = supplierUsage(supplier)
      rows.push([statement.reference, statement.period, 'purchase', supplierName(supplier), supplier.peerId, '',
        usage.requests, usage.inputTokens, usage.cachedInputTokens, usage.outputTokens, supplier.total, '', ''])
    }
    for (const line of details ? supplier.lines : []) {
      rows.push([statement.reference, statement.period, line.kind === 'routing' ? 'routing_fee' : 'purchase', supplierName(supplier), supplier.peerId, line.service ?? '',
        line.requests, line.inputTokens, line.cachedInputTokens, line.outputTokens, line.amount, '', ''])
    }
    for (const settlement of supplier.settlements ?? []) {
      rows.push([statement.reference, statement.period, statement.sharedWallet ? 'wallet_settlement' : 'settlement', supplierName(supplier), supplier.peerId, '', '', '', '', '', settlement.amount, settlement.txHash, new Date(settlement.time).toISOString()])
    }
  }
  for (const deposit of statement.funding.deposits) {
    rows.push([statement.reference, statement.period, 'deposit', '', '', '', '', '', '', '', deposit.amount, deposit.txHash, new Date(deposit.time).toISOString()])
  }
  return `${rows.map((row) => row.map(csvCell).join(',')).join('\n')}\n`
}

function downloadCsv(statement: PurchaseStatement, details: boolean): void {
  const url = URL.createObjectURL(new Blob([statementCsv(statement, details)], { type: 'text/csv' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `${statement.reference}.csv`
  link.click()
  URL.revokeObjectURL(url)
}

function useBillingProfile(workspaceId: string) {
  return useQuery({ queryKey: qk.billingProfile(workspaceId), queryFn: () => api.wallet.billingProfile(workspaceId) })
}

const EMPTY_PROFILE: BillingProfileInput = { companyName: '', address: '', country: '', vatNumber: '', registrationNumber: '', notes: '' }

function BillingModal({ isOpen, workspaceId, profile, onClose }: { isOpen: boolean; workspaceId: string; profile: BillingProfile | null; onClose: () => void }) {
  const [draft, setDraft] = useState<BillingProfileInput>(EMPTY_PROFILE)
  useEffect(() => {
    if (isOpen) setDraft(profile ? { ...EMPTY_PROFILE, ...profile, vatNumber: profile.vatNumber ?? '', registrationNumber: profile.registrationNumber ?? '', notes: profile.notes ?? '' } : EMPTY_PROFILE)
  }, [isOpen, profile])
  const field = (key: keyof BillingProfileInput) => ({
    value: draft[key] ?? '',
    onChange: (event: { target: { value: string } }) => setDraft((current) => ({ ...current, [key]: event.target.value })),
  })
  const invalidate = [qk.billingProfile(workspaceId), qk.statements(workspaceId)]
  const save = useConsoleMutation({
    mutationFn: () => api.wallet.setBillingProfile(workspaceId, { ...draft, vatNumber: draft.vatNumber?.trim() || null, registrationNumber: draft.registrationNumber?.trim() || null, notes: draft.notes?.trim() || null }),
    invalidate,
    toast: 'Billing details saved',
    onSuccess: onClose,
  })
  const remove = useConsoleMutation({
    mutationFn: () => api.wallet.deleteBillingProfile(workspaceId),
    invalidate,
    toast: 'Billing details removed',
    onSuccess: onClose,
  })
  // One change at a time: a save still in flight must not land after a removal.
  const busy = save.isPending || remove.isPending
  const ready = draft.companyName.trim() && draft.address.trim()
  return (
    <Modal isOpen={isOpen} onClose={onClose} size="sm" title="Billing details"
      subtitle="The company this workspace buys for, printed on its purchase statements. Statements already final keep the details they were issued with.">
      <div className="gc-stack">
        <TextField label="Company name" placeholder="Example B.V." maxLength={200} {...field('companyName')} />
        <TextAreaField label="Address" placeholder={'Street and number\nPostal code and city'} rows={3} maxLength={500} {...field('address')} />
        <TextField label="Country (optional)" maxLength={100} {...field('country')} />
        <TextField label="Tax ID (optional)" hint="VAT, GST, EIN or any other number, printed as entered." maxLength={50} spellCheck={false} {...field('vatNumber')} />
        <TextField label="Company registration number (optional)" maxLength={50} {...field('registrationNumber')} />
        <TextAreaField label="Additional details (optional)" hint="Anything else for your books, such as a PO number, cost centre or contact." rows={3} maxLength={1000} {...field('notes')} />
        {save.error || remove.error ? <p className="gc-warn">{errorMessage(save.error ?? remove.error)}</p> : null}
        <div className="gc-actions">
          {profile && <Button variant="ghost" onClick={() => remove.mutate()} disabled={busy}>Remove</Button>}
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={() => save.mutate()} disabled={busy || !ready}>{save.isPending ? 'Saving…' : 'Save'}</Button>
        </div>
      </div>
    </Modal>
  )
}

/** The Purchase statements panel on Wallet & Funding. */
export function StatementsPanel({ workspaceId }: { workspaceId: string }) {
  const statements = useQuery({ queryKey: qk.statements(workspaceId), queryFn: () => api.wallet.statements(workspaceId) })
  const profile = useBillingProfile(workspaceId)
  const [editing, setEditing] = useState(false)
  return (
    <section id="gc-statements" className="gc-anchor">
      <Panel flush title="Purchase statements" description="What this workspace bought each month, from which providers, with the payments on Base that paid them. A month's statement is final a day after the month ends."
        actions={<Button size="sm" variant="outline" onClick={() => setEditing(true)}>Billing details</Button>}>
        {profile.data === null && (
          <p className="gc-override gc-statements__notice">
            <span className="gc-attention" aria-hidden="true" />
            Add <button type="button" className="gc-link-button" onClick={() => setEditing(true)}>billing details</button> to name your company on the statements. A month stays a draft until they are set.
          </p>
        )}
        <QueryView query={statements}>
          {(list) => (
            <DataTable<StatementSummary> label="Purchase statements" rows={list} rowKey={(entry) => entry.period}
              rowLabel={(entry) => `statement for ${monthName(entry.period)}`}
              onRowClick={(entry) => navigate(statementPath(entry.period))}
              empty={<EmptyState icon={<Icon.wallet size={18} />} title="No purchases yet" body="A statement is listed for every month from the workspace's first paid request." />}
              columns={[
                { key: 'month', header: 'Month', render: (entry) => <a className="gc-link" href={href(statementPath(entry.period))} onClick={linkHandler(statementPath(entry.period))}>{monthName(entry.period)}</a> },
                { key: 'purchases', header: 'Purchases', align: 'right', render: (entry) => formatUsd(entry.purchases) },
                { key: 'status', header: 'Status', render: (entry) => (entry.status === 'final' ? <Badge tone="success">Final</Badge> : <Badge>Draft</Badge>) },
                { key: 'reference', header: 'Reference', secondary: true, render: (entry) => <Mono>{entry.reference}</Mono> },
              ]} />
          )}
        </QueryView>
      </Panel>
      <BillingModal isOpen={editing} workspaceId={workspaceId} profile={profile.data ?? null} onClose={() => setEditing(false)} />
    </section>
  )
}

/** Why a statement shows no settlements (`settlements: null`). */
const UNLISTED_SETTLEMENTS = 'Settlements not available: the chain explorer has not listed this month\'s payments yet. They appear here once it has; each one can also be looked up by the workspace wallet on the network.'
/** Why a draft shows no settlements yet: the explorer is still listing them (`settlementsPending`). */
const LOADING_SETTLEMENTS = 'Loading this month\'s settlements from the chain explorer; they appear here in a moment.'

/** Whether part of the statement is still being read (`settlementsPending`, `fundingPending`): it is shown, never saved. */
function loading(statement: PurchaseStatement | undefined): boolean {
  return Boolean(statement?.settlementsPending || statement?.fundingPending)
}

function unlistedSettlements(statement: PurchaseStatement): string {
  return statement.settlementsPending ? LOADING_SETTLEMENTS : UNLISTED_SETTLEMENTS
}

/** "3 · 120.00 USDC": a provider's settlements this month, or why there are none to show. */
function paidLabel(supplier: StatementSupplier, statement: PurchaseStatement): string {
  if (supplier.settlements === null) return statement.settlementsPending ? 'Loading…' : 'Not available'
  if (supplier.settlements.length === 0) return '—'
  const paid = supplier.settlements.reduce((sum, settlement) => sum + Number(settlement.amount), 0)
  return `${supplier.settlements.length} · ${usdc(paid.toFixed(6))} USDC`
}

/** One line per provider: the statement without model details. */
function SupplierSummary({ statement, network }: { statement: PurchaseStatement; network: string }) {
  return (
    <>
      <div className="gc-statement__table">
        <table>
          <thead>
            <tr><th>Provider</th><th>Requests</th><th>Settlements this month</th><th>USDC</th></tr>
          </thead>
          <tbody>
            {statement.suppliers.map((supplier, index) => (
              <tr key={supplier.peerId || index}>
                <td className="gc-statement__provider">
                  <strong>{index + 1}. {supplierName(supplier)}</strong>
                  <span><Mono>{supplier.peerId ? shortId(supplier.peerId, 8, 6) : '—'}</Mono>{supplier.verificationLinks.map((link) => ` · ${link.label}`).join('')}</span>
                </td>
                <td>{supplier.lines.length ? formatNumber(supplierUsage(supplier).requests) : '—'}</td>
                <td>{paidLabel(supplier, statement)}</td>
                <td>{usdc(supplier.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="gc-statement__note gc-muted">
        Settlements are payments on {network} from the workspace's credits
        {statement.sharedWallet ? `, from a wallet shared with ${statement.sharedWallet} other workspace${statement.sharedWallet === 1 ? '' : 's'}, so they also pay for their purchases` : ''}.
        {' '}With model details on, each provider's models and settlement transactions are listed; the CSV export lists every settlement.
        {statement.suppliers.some((supplier) => supplier.settlements === null) && ` ${unlistedSettlements(statement)}`}
      </p>
    </>
  )
}

function Supplier({ supplier, index, statement, network, txLink }: { supplier: StatementSupplier; index: number; statement: PurchaseStatement; network: string; txLink: (hash: string, label?: string) => React.ReactNode }) {
  const [all, setAll] = useState(false)
  const settlements = supplier.settlements ?? []
  const shown = all ? settlements : settlements.slice(0, LISTED_SETTLEMENTS)
  return (
    <section className="gc-statement__supplier">
      <div className="gc-statement__supplier-head">
        <div>
          <strong>{index + 1}. {supplierName(supplier)}</strong>
          <div><Mono>{supplier.peerId || '—'}</Mono></div>
        </div>
        <div className="gc-statement__claims">
          {supplier.verificationLinks.length
            ? supplier.verificationLinks.map((link) => <span key={link.href}><Badge tone="success">Verified {link.kind}</Badge> {link.label}</span>)
            : <span className="gc-muted">No verified identity</span>}
        </div>
      </div>
      {supplier.lines.length === 0 ? (
        <p className="gc-muted">No purchases this month: the settlements below pay for purchases of an earlier month.</p>
      ) : (
      <div className="gc-statement__table">
        <table>
          <thead>
            <tr><th>Service</th><th>Requests</th><th>Input tokens</th><th>Cached input</th><th>Output tokens</th><th>USDC</th></tr>
          </thead>
          <tbody>
            {supplier.lines.map((line) => (
              <tr key={`${line.kind}:${line.service}`}>
                <td><Mono>{serviceLabel(line)}</Mono></td>
                <td>{line.kind === 'routing' ? '—' : formatNumber(line.requests)}</td>
                <td>{formatNumber(line.inputTokens)}</td>
                <td>{formatNumber(line.cachedInputTokens)}</td>
                <td>{formatNumber(line.outputTokens)}</td>
                <td>{usdc(line.amount)}</td>
              </tr>
            ))}
            <tr className="gc-statement__subtotal">
              <td colSpan={5}>Subtotal {supplierName(supplier)}</td>
              <td>{usdc(supplier.total)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      )}
      <div className="gc-statement__proof">
        {supplier.settlements === null
          ? <span className="gc-muted">{unlistedSettlements(statement)}</span>
          : settlements.length === 0
            ? <span className="gc-muted">No settlement on {network} this month: what was bought is settled with the provider's next settlement.</span>
            : (
              <>
                <span className="gc-muted">
                  {statement.sharedWallet
                    ? `Paid on ${network} from a wallet shared with ${statement.sharedWallet} other workspace${statement.sharedWallet === 1 ? '' : 's'}, ${settlements.length} settlement${settlements.length === 1 ? '' : 's'} this month, also paying for their purchases:`
                    : `Paid on ${network}, ${settlements.length} settlement${settlements.length === 1 ? '' : 's'} this month:`}
                </span>
                {shown.map((settlement) => <span key={settlement.txHash}>{utcDate(settlement.time)} · {usdc(settlement.amount)} USDC · {txLink(settlement.txHash, shortId(settlement.txHash, 10, 8))}</span>)}
                {settlements.length > shown.length && (
                  <button type="button" className="gc-link-button gc-no-print" onClick={() => setAll(true)}>Show all {settlements.length}</button>
                )}
                {settlements.length > shown.length && <span className="gc-print-only gc-muted">and {settlements.length - shown.length} more, listed in the CSV export.</span>}
              </>
            )}
      </div>
    </section>
  )
}

/**
 * The printable statement of one month (`/console/wallet/statements/<YYYY-MM>`).
 * "Print or save as PDF" uses the browser's print dialog; print styles leave
 * only the document on the page.
 */
export function StatementPage({ period }: { period: string }) {
  const { workspace } = useConsole()
  const statement = useQuery({
    queryKey: qk.statement(workspace.id, period),
    queryFn: () => api.wallet.statement(workspace.id, period),
    // The gateway answers before the explorer has listed a large month's settlements, or before a deposit check ends; it keeps reading them.
    refetchInterval: (query) => (loading(query.state.data) ? 3_000 : false),
  })
  const chain = useChain()
  const status = useStatus()
  const [editing, setEditing] = useState(false)
  const profile = useBillingProfile(workspace.id)
  const explorer = chain.data?.explorerUrl ?? null
  const txLink = (hash: string, label?: string) => (explorer
    ? <a className="gc-link" href={`${explorer.replace(/\/$/, '')}/tx/${hash}`} target="_blank" rel="noreferrer"><Mono>{label ?? hash}</Mono></a>
    : <Mono>{label ?? hash}</Mono>)
  const gatewayAddress = (status.data?.publicUrl ?? window.location.origin).replace(/^https?:\/\//, '')
  const network = chain.data?.name ?? 'Base'
  const [details, setDetails] = useState(() => {
    try { return localStorage.getItem(DETAILS_KEY) === '1' } catch { return false }
  })
  const showDetails = (on: boolean) => {
    setDetails(on)
    try { localStorage.setItem(DETAILS_KEY, on ? '1' : '0') } catch { /* storage unavailable */ }
  }
  return (
    <div className="gc-page">
      <div className="gc-inline gc-no-print">
        <Button variant="ghost" size="sm" leadingIcon={<Icon.left size={14} />} onClick={() => navigate('wallet')}>Wallet & Funding</Button>
      </div>
      <QueryView query={statement}>
        {(doc) => (
          <>
            {doc.status === 'open' && (
              <p className="gc-override gc-no-print">
                <span className="gc-attention" aria-hidden="true" />
                {doc.buyer === null
                  ? <>Draft: add <button type="button" className="gc-link-button" onClick={() => setEditing(true)}>billing details</button> to name your company; the statement is final a day after the month ends.</>
                  : <>Draft: the figures can still change. The statement is final a day after the month ends.</>}
              </p>
            )}
            <article className="gc-doc gc-statement" aria-label="Purchase statement">
              <header className="gc-doc__head">
                <div>
                  <h1 className="gc-doc__title">Purchase statement{doc.status === 'open' ? ' (draft)' : ''}</h1>
                  <p className="gc-doc__ref">{doc.reference} · {monthName(doc.period)}</p>
                </div>
                <Logo />
              </header>

              <div className="gc-statement__parties">
                <div>
                  <h2 className="gc-statement__label">Buyer</h2>
                  {doc.buyer
                    ? (
                      <>
                        <strong>{doc.buyer.companyName}</strong>
                        <div className="gc-statement__address">{doc.buyer.address}</div>
                        {doc.buyer.country && <div>{doc.buyer.country}</div>}
                        <dl className="gc-statement__kv">
                          {doc.buyer.vatNumber && <><dt>Tax ID</dt><dd><Mono>{doc.buyer.vatNumber}</Mono></dd></>}
                          {doc.buyer.registrationNumber && <><dt>Registration</dt><dd><Mono>{doc.buyer.registrationNumber}</Mono></dd></>}
                        </dl>
                        {doc.buyer.notes && <div className="gc-statement__notes">{doc.buyer.notes}</div>}
                      </>
                    )
                    : <span className="gc-muted">No billing details yet.</span>}
                </div>
                <div>
                  <h2 className="gc-statement__label">Statement</h2>
                  <dl className="gc-statement__kv">
                    <dt>Period</dt><dd>{utcDate(doc.from)} – {utcDate(doc.to - 1)} (UTC)</dd>
                    <dt>{doc.status === 'final' ? 'Issued' : 'Generated'}</dt><dd>{utcDate(doc.issuedAt ?? doc.generatedAt)}</dd>
                    <dt>Issued by</dt><dd>The buyer's own Antseed gateway, <Mono>{gatewayAddress}</Mono></dd>
                    <dt>Workspace</dt><dd>{doc.workspace.name}</dd>
                    <dt>Workspace wallet</dt><dd>{doc.workspace.wallet ? <Mono>{doc.workspace.wallet}</Mono> : '—'}</dd>
                    <dt>Currency</dt><dd>USDC on {network} (1 USDC = 1 USD)</dd>
                  </dl>
                </div>
              </div>

              <div className="gc-statement__summary">
                <div><span>Purchases</span><strong>{usdc(doc.total)} USDC</strong></div>
                <div><span>Requests</span><strong>{formatNumber(doc.requests)}</strong></div>
                <div><span>Providers</span><strong>{doc.suppliers.filter((supplier) => supplier.lines.length).length}</strong></div>
              </div>

              <h2 className="gc-statement__heading">Purchases by provider</h2>
              {doc.suppliers.length === 0
                // Settlements paying earlier months add their providers here once read.
                ? <p className="gc-muted">No paid requests this month.{doc.settlementsPending && ` ${LOADING_SETTLEMENTS}`}</p>
                : details
                  ? doc.suppliers.map((supplier, index) => <Supplier key={supplier.peerId || index} supplier={supplier} index={index} statement={doc} network={network} txLink={txLink} />)
                  : <SupplierSummary statement={doc} network={network} />}
              <div className="gc-statement__total">
                <span>Total purchases, {monthName(doc.period)}</span>
                <span>{usdc(doc.total)} USDC</span>
              </div>

              <div className="gc-statement__boxes">
                <section>
                  <h2 className="gc-statement__label">Tax</h2>
                  <dl className="gc-statement__kv">
                    <dt>Tax charged by providers</dt><dd>None</dd>
                    <dt>Purchases before tax</dt><dd><strong>{usdc(doc.total)} USDC</strong></dd>
                  </dl>
                  <p>The providers charged no VAT or sales tax. Any tax the buyer owes on these purchases, such as an EU reverse charge, is the buyer's to account for. Confirm the treatment with your tax advisor.</p>
                </section>
                <section>
                  <h2 className="gc-statement__label">Money in this month</h2>
                  {doc.fundingPending && <p className="gc-muted">Checking the workspace's latest deposits; any from this month appear here in a moment.</p>}
                  {doc.funding.deposits.length === 0
                    ? !doc.fundingPending && <p className="gc-muted">No deposits this month.</p>
                    : (
                      <ul className="gc-doc__sources">
                        {doc.funding.deposits.map((deposit) => (
                          <li key={deposit.txHash}>
                            {utcDate(deposit.time)} · {usdc(deposit.amount)} USDC · <a className="gc-link" href={href(depositPath(deposit.txHash))} onClick={linkHandler(depositPath(deposit.txHash))}>{deposit.reference}</a><br />{txLink(deposit.txHash, shortId(deposit.txHash, 10, 8))}
                          </li>
                        ))}
                      </ul>
                    )}
                  <dl className="gc-statement__kv">
                    <dt>Deposited</dt><dd>{usdc(doc.funding.total)} USDC</dd>
                    <dt>Relay fees</dt><dd>{usdc(doc.funding.relayFees)} USDC</dd>
                  </dl>
                  <p className="gc-muted">Each deposit has its own deposit confirmation. As recorded on {utcDate(doc.funding.asOf)}: a transfer is recorded once it moves into the credits, so one made late in the month can be added later.</p>
                </section>
              </div>

              <footer className="gc-doc__foot">
                <p><strong>What this document is.</strong> A record of AI services the buyer bought on the Antseed network during the month, prepared by the buyer's own gateway from its request ledger and the payment records on {network}. It is not an invoice: each provider is an independent operator on the network, paid directly from the workspace's prepaid credits, and did not issue one.</p>
                <p><strong>How to check it.</strong> Every payment to a provider is a settlement transaction on {network}, listed under that provider, and every deposit is a transaction to the workspace wallet; anyone can look them up. Settlements can land after the request they pay for, so a month's settlements need not add up to its purchases. The protocol fee is deducted from the provider's payout and is included in the amounts above, not charged on top.</p>
                <p><Mono>{doc.reference} · generated {new Date(doc.generatedAt).toISOString().replace('T', ' ').slice(0, 16)} UTC</Mono></p>
              </footer>
            </article>
            <div className="gc-inline gc-inline--wrap gc-no-print">
              <Switch checked={details} onChange={showDetails} label="Model details" />
              {/* A saved copy never updates: not while settlements or deposits are being read, or it would look like a month without them. */}
              <Button leadingIcon={<Icon.download size={14} />} onClick={() => window.print()} disabled={loading(doc)}>Print or save as PDF</Button>
              <Button variant="outline" leadingIcon={<Icon.download size={14} />} onClick={() => downloadCsv(doc, details)} disabled={loading(doc)}>Download CSV</Button>
              {doc.status === 'open' && <Button variant="outline" onClick={() => setEditing(true)}>Billing details</Button>}
              {loading(doc) && <span className="gc-muted">The PDF and CSV are ready once the statement has loaded.</span>}
            </div>
          </>
        )}
      </QueryView>
      <BillingModal isOpen={editing} workspaceId={workspace.id} profile={profile.data ?? null} onClose={() => setEditing(false)} />
    </div>
  )
}

