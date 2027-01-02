import { useId, useRef, useState } from 'react'
import { Button } from '@antseed/ui'
import type { SellerRecommendation } from '../api/types'
import { GROUP_LABELS, modelList, PREVIEW_COUNT, RECOMMENDATION_GROUPS } from '../lib/seller-recommendations'
import { Icon } from './icons'
import { Badge, CopyButton, Panel } from './ui'
import '../styles/seller.scss'

const DOTS: Record<SellerRecommendation['group'], string> = {
  fix: 'gc-attention', new: 'gc-attention gc-seller-rec__dot--new', improve: 'gc-attention gc-seller-rec__dot--improve',
}

/** What the seller could fix, add or improve: the first few, and everything in place after "See all". */
export function SellerRecommendations({ items }: { items: readonly SellerRecommendation[] }) {
  const [all, setAll] = useState(false)
  const [open, setOpen] = useState<readonly string[]>([])
  const panel = useRef<HTMLDivElement>(null)
  if (items.length === 0) return null

  // Closing would drop the keyboard's place: it goes back to the header link.
  const close = () => { setAll(false); panel.current?.querySelector<HTMLButtonElement>('.gc-seller-recs__toggle')?.focus() }
  const toggle = (id: string) => setOpen((ids) => (ids.includes(id) ? ids.filter((entry) => entry !== id) : [...ids, id]))
  const row = (item: SellerRecommendation) => (
    <Item key={item.id} item={item} badge={!all} open={open.includes(item.id)} onToggle={() => toggle(item.id)} />
  )

  return (
    <div ref={panel} onKeyDown={(event) => { if (event.key === 'Escape' && all) close() }}>
      <Panel title="Recommendations" actions={(
        <Button variant="link" size="sm" className="gc-seller-recs__toggle" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show less' : `See all ${items.length}`}
        </Button>
      )}>
        {!all && <ul className="gc-seller-recs">{items.slice(0, PREVIEW_COUNT).map(row)}</ul>}
        {all && RECOMMENDATION_GROUPS.map((id) => {
          const entries = items.filter((item) => item.group === id)
          if (entries.length === 0) return null
          return (
            <section key={id} className="gc-seller-recs__group" aria-label={GROUP_LABELS[id]}>
              <h3>{GROUP_LABELS[id]} <span className="gc-muted">{entries.length}</span></h3>
              <ul className="gc-seller-recs">{entries.map(row)}</ul>
            </section>
          )
        })}
      </Panel>
    </div>
  )
}

function Item({ item, badge, open, onToggle }: { item: SellerRecommendation; badge: boolean; open: boolean; onToggle: () => void }) {
  const detailId = useId()
  return (
    <li className="gc-seller-rec">
      <button type="button" className="gc-seller-rec__row" aria-expanded={open} aria-controls={open ? detailId : undefined} onClick={onToggle}>
        <span className={DOTS[item.group]} aria-hidden="true" />
        <span className="gc-seller-rec__text">
          <span className="gc-seller-rec__title">{item.title}</span>
          {!badge && <span className="gc-seller-rec__summary">{item.summary}</span>}
        </span>
        {badge && <Badge tone={item.group === 'fix' ? 'warning' : 'neutral'}>{GROUP_LABELS[item.group]}</Badge>}
        <Icon.right size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="gc-seller-rec__detail" id={detailId}>
          {badge && <p>{item.summary}</p>}
          <p>{item.detail}</p>
          <p className="gc-muted">{item.models.length === 1 ? 'Model' : 'Models'}: {modelList(item.models)}</p>
          {item.snippet && <div className="gc-seller-rec__snippet"><code>{item.snippet}</code><CopyButton value={item.snippet} /></div>}
        </div>
      )}
    </li>
  )
}
