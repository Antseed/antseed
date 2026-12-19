import { useState, type ReactNode } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Alert, Button, DataTable, Drawer } from '@antseed/ui'
import { api, isApiError, type RequestQuery } from '../api'
import type { RequestDetail, RequestLogEntry, RequestRouterInfo, ServedSelection } from '../api/types'
import { formatDateTime, formatLatency, formatNumber, formatSpeed, formatUsd } from '../lib/format'
import { qk, usePeers } from '../lib/queries'
import { peerName } from './PeerPicker'
import { costStatus, routerOutcome } from '../lib/usage'
import { healthWarning, pickSummary, selectionFacts } from '../lib/selection'
import { Badge, CodeBlock, DetailList, EmptyState, ErrorAlert, LoadingRows, Mono } from './ui'
import { Icon } from './icons'

export type RequestFilter = RequestQuery

const PAGE_SIZE = 50

export function statusBadge(status: number | null, failed = false) {
  if (status === null) return <Badge tone="info">In flight</Badge>
  if (failed && status < 400) return <Badge tone="danger">{status} · Failed</Badge>
  if (status < 400) return <Badge tone="success">{status}</Badge>
  if (status < 500) return <Badge tone="warning">{status}</Badge>
  return <Badge tone="danger">{status}</Badge>
}

function isFailedEntry(entry: Pick<RequestLogEntry, 'status' | 'errorCode' | 'errorMessage'>): boolean {
  return (entry.status !== null && entry.status >= 400) || Boolean(entry.errorCode || entry.errorMessage)
}

/**
 * Cost of a request; "free" from a free seller, "pending" until the buyer reports its spend, "not recorded" if it never does.
 * A video is charged when its file is downloaded: its create shows that charge (muted), its status checks nothing.
 */
function Cost({ entry }: { entry: RequestLogEntry }) {
  const status = costStatus(entry, Date.now())
  if (status === 'video-charged') {
    return <span className="gc-muted" title="Charged on the request that downloaded this video">{formatUsd(entry.video!.charged)}</span>
  }
  if (status === 'on-delivery') return <span className="gc-muted" title="A video is charged when its finished file is downloaded">on delivery</span>
  if (status === 'not-charged') return <span className="gc-muted" title="A video status check is not charged">—</span>
  if (status === 'free') return <span className="gc-muted" title="Served by a free seller: $0">Free</span>
  if (status === 'pending') return <span className="gc-muted" title="The buyer reports spend a moment after the response">pending</span>
  if (status === 'not-recorded') {
    return <span className="gc-muted" title="No spend was reported for this request: the buyer lost it">not recorded</span>
  }
  return <>{formatUsd(entry.spent)}</>
}

/** A seller by name (its id when it has none, or the peer list is not readable); the full id on hover, or under the name with `full`. */
function SellerName({ peerId, full = false }: { peerId: string; full?: boolean }) {
  const peers = usePeers()
  const name = peerName(peers.data, peerId)
  if (!full) return <span className="gc-ellipsis" title={peerId}>{name}</span>
  return <div className="gc-stack gc-stack--tight"><span>{name}</span><Mono>{peerId}</Mono></div>
}

/** The model asked for, and the one a router picked for it (`levanto-router → opus-5.5`). */
function ModelName({ entry }: { entry: Pick<RequestLogEntry, 'model' | 'servedModel'> }) {
  if (!entry.servedModel) return <>{entry.model ?? '—'}</>
  return <>{entry.model ?? '—'} <span className="gc-muted">→ {entry.servedModel}</span></>
}

function modelTitle(entry: RequestLogEntry): string {
  const model = entry.model ?? 'Request'
  return entry.servedModel ? `${model} → ${entry.servedModel}` : model
}

/** The routing service that ranked a request, by name, with its service and which pick served the request (or failed). */
function RouterDetail({ router, status }: { router: RequestRouterInfo; status: number | null }) {
  const peers = usePeers()
  return (
    <div className="gc-stack gc-stack--tight">
      <span>{peerName(peers.data, router.peerId)}</span>
      <Mono>{router.peerId}</Mono>
      <span className="gc-muted">{router.service ? `${router.service} · ` : ''}{routerOutcome(router.rank, status)}</span>
    </div>
  )
}

/** A routed request's ranking fee; none once its cost is settled means the router charged nothing. */
function RoutingFee({ entry }: { entry: RequestLogEntry }) {
  if (entry.routingSpent) return <>{formatUsd(entry.routingSpent)}</>
  const status = costStatus(entry, Date.now())
  if (status === 'pending') return <span className="gc-muted">pending</span>
  if (status === 'spent' || status === 'free') return <span className="gc-muted" title="The router reported no charge for this ranking">Free</span>
  return <span className="gc-muted">—</span>
}

/** Pretty-prints JSON bodies; anything else is shown as is. */
function formatBody(body: string): string {
  try { return JSON.stringify(JSON.parse(body), null, 2) } catch { return body }
}

function BodyBlock({ title, body }: { title: string; body: string }) {
  return <div className="gc-stack gc-stack--tight"><div className="as-field__label">{title}</div><CodeBlock code={formatBody(body)} /></div>
}

/** The stored request and response bodies, or a note on how to keep them. */
function RequestBodies({ detail }: { detail: RequestDetail }) {
  if (!detail.requestBody && !detail.responseBody) {
    return <p className="gc-fineprint">Bodies are not stored for this request. Turn on content logging under Settings → Observability to keep them.</p>
  }
  return (
    <>
      {detail.requestBody && <BodyBlock title="Request body" body={detail.requestBody} />}
      {detail.responseBody && <BodyBlock title="Response body" body={detail.responseBody} />}
    </>
  )
}

/** Why automatic routing sent the request to its seller: how it was picked, and what the buyer had seen of the seller then. */
function WhySeller({ selection, at }: { selection: ServedSelection; at: number }) {
  const warning = healthWarning(selection, at)
  return (
    <div className="gc-stack gc-stack--tight">
      <span>{pickSummary(selection)}</span>
      <span className="gc-muted">At the time: {selectionFacts(selection).join(' · ')}</span>
      {warning && <span className="gc-muted">{warning}</span>}
    </div>
  )
}

function RequestDetailView({ entry }: { entry: RequestLogEntry }) {
  const detail = useQuery({
    queryKey: qk.request(entry.tag),
    queryFn: () => api.usage.request(entry.tag),
    retry: false,
    staleTime: 60_000,
  })
  // Older gateways have no detail route; the list row still has everything but the bodies.
  const data: RequestLogEntry & Partial<Pick<RequestDetail, 'routeSelection' | 'requestBody' | 'responseBody'>> = detail.data ?? entry
  const missingRoute = isApiError(detail.error) && detail.error.status === 404
  return (
    <>
      {data.errorCode || data.errorMessage ? (
        <Alert tone="danger" title={data.errorCode ?? 'Request failed'}>{data.errorMessage ?? 'No message was returned.'}</Alert>
      ) : null}
      <DetailList items={[
        ['Status', statusBadge(data.status, Boolean(data.errorCode || data.errorMessage))],
        ['Request', <Mono key="p">{data.method} {data.path}</Mono>],
        ['Model', <ModelName key="m" entry={data} />],
        ['Key', data.keyLabel],
        ['End user', data.endUser ?? '—'],
        ...(data.router ? [['Router', <RouterDetail key="r" router={data.router} status={data.status} />] as [string, ReactNode]] : []),
        ['Seller', data.sellerPeerId ? <SellerName key="s" peerId={data.sellerPeerId} full /> : '—'],
        ...(data.routeSelection ? [['Why this seller', <WhySeller key="w" selection={data.routeSelection} at={data.startedAt} />] as [string, ReactNode]] : []),
        ['First token', formatLatency(data.firstTokenMs)],
        ['Speed', formatSpeed(data.tokensPerSecond)],
        ['Duration', data.finishedAt ? formatLatency(data.finishedAt - data.startedAt) : '—'],
        ['Input tokens', formatNumber(data.inputTokens)],
        ['Cached input', formatNumber(data.cachedInputTokens)],
        ['Output tokens', formatNumber(data.outputTokens)],
        ['Cost', <Cost key="c" entry={data} />],
        ...(data.router ? [['Routing fee', <RoutingFee key="f" entry={data} />] as [string, ReactNode]] : []),
        ['Tag', <Mono key="t">{data.tag}</Mono>],
      ]} />
      {detail.isLoading && <LoadingRows rows={2} />}
      {detail.error && !missingRoute ? <ErrorAlert error={detail.error} title="Could not load the bodies" /> : null}
      {detail.data && <RequestBodies detail={detail.data} />}
    </>
  )
}

/** Cursor-paginated request log with a detail drawer; shared by Logs and the key-holder view. */
export function RequestLog({ filter, showKey = true }: { filter: RequestFilter; showKey?: boolean }) {
  const [selected, setSelected] = useState<RequestLogEntry | null>(null)
  const query = useInfiniteQuery({
    queryKey: qk.requests(filter),
    queryFn: ({ pageParam }) => api.usage.requests({ ...filter, before: pageParam ?? undefined, limit: PAGE_SIZE }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextBefore,
    // Refresh while a recent request still waits for its spend.
    refetchInterval: (current) =>
      current.state.data?.pages.some((page) => page.requests.some((row) => costStatus(row, Date.now()) === 'pending')) ? 5_000 : false,
  })

  if (query.isLoading) return <LoadingRows rows={8} />
  if (query.error) return <ErrorAlert error={query.error} onRetry={() => void query.refetch()} />
  const rows = query.data?.pages.flatMap((page) => page.requests) ?? []

  return (
    <>
      <DataTable<RequestLogEntry> label="Request log" rows={rows} rowKey={(row) => row.tag} onRowClick={setSelected}
        rowLabel={(row) => `request ${row.tag}`}
        empty={<EmptyState icon={<Icon.logs size={18} />} title="No requests found" body="Requests appear here as soon as a key is used. Check the filters if you expected some." />}
        columns={[
          { key: 'time', header: 'Time', render: (row) => <span className="gc-nowrap">{formatDateTime(row.startedAt)}</span> },
          ...(showKey ? [{ key: 'key', header: 'Key', secondary: true, render: (row: RequestLogEntry) => row.keyLabel }] : []),
          { key: 'model', header: 'Model', render: (row) => (
            <span className="gc-ellipsis">
              {/* Requests without a model (the model list) show their endpoint, muted. */}
              {row.model ? <ModelName entry={row} /> : <span className="gc-muted">{row.method} {row.path}</span>}
              {isFailedEntry(row) ? <span className="gc-narrow-only"> {statusBadge(row.status, Boolean(row.errorCode || row.errorMessage))}</span> : null}
            </span>
          ) },
          { key: 'seller', header: 'Seller', render: (row) => row.sellerPeerId ? <SellerName peerId={row.sellerPeerId} /> : '—' },
          { key: 'status', header: 'Status', secondary: true, render: (row) => <span title={row.errorMessage ?? undefined}>{statusBadge(row.status, Boolean(row.errorCode || row.errorMessage))}</span> },
          { key: 'firstToken', header: 'First token', align: 'right', secondary: true, optional: true, render: (row) => formatLatency(row.firstTokenMs) },
          { key: 'speed', header: 'Speed', align: 'right', secondary: true, optional: true, render: (row) => formatSpeed(row.tokensPerSecond) },
          { key: 'tokens', header: 'Tokens', align: 'right', secondary: true, render: (row) => `${formatNumber(row.inputTokens)} → ${formatNumber(row.outputTokens)}` },
          { key: 'cost', header: 'Cost', align: 'right', render: (row) => <Cost entry={row} /> },
        ]} />
      {query.hasNextPage && (
        <div className="gc-load-more">
          <Button variant="outline" size="sm" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
            {query.isFetchingNextPage ? 'Loading…' : 'Load older requests'}
          </Button>
        </div>
      )}
      <Drawer isOpen={selected !== null} onClose={() => setSelected(null)} title={selected ? modelTitle(selected) : 'Request'}
        subtitle={selected ? formatDateTime(selected.startedAt) : undefined} eyebrow="Request">
        {selected && <RequestDetailView key={selected.tag} entry={selected} />}
      </Drawer>
    </>
  )
}
