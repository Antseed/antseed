import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { RoutingPolicy } from '../api/types'
import { draftToPolicy, emptyDraft, withTeeLevel, type PolicyDraft } from '../lib/policy'
import { redundantTeeLevel } from '../lib/tee'

// No DOM here: the editor is called as a function, so its hooks answer with their first value.
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useMemo: (make: () => unknown) => make(),
  useState: (initial: unknown) => [initial, () => undefined],
}))
vi.mock('../lib/queries', () => ({ useBuyerLimits: () => ({ data: undefined }), modelsFromPeers: () => [] }))
vi.mock('../app/context', () => ({ useConsole: () => ({ viewer: {} }) }))
vi.mock('../lib/nav', () => ({ canOpen: () => false }))
const { PolicyEditor } = await import('./PolicyEditor')

function elements(node: ReactNode): ReactElement<{ children?: ReactNode; onClick?: () => void }>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return []
  return [node, ...elements(node.props.children)]
}

function removeButton(value: PolicyDraft, parent: RoutingPolicy | null) {
  const onChange = vi.fn<(next: PolicyDraft) => void>()
  const tree = PolicyEditor({ value, onChange, lists: [], parent })
  return { onChange, button: elements(tree).find((element) => element.props.children === 'Remove it') }
}

describe('a policy\'s own TEE level', () => {
  it('can be removed once the levels above ask for as much', () => {
    for (const [own, parent] of [['sealed', 'sealed'], ['sealed', 'private'], ['private', 'private']] as const) {
      const draft = { ...withTeeLevel(emptyDraft(), own), minTrustScore: '40' }
      const { button, onChange } = removeButton(draft, { teeLevel: parent })
      expect(button, `${own} under ${parent}`).toBeDefined()
      button!.props.onClick!()
      expect(draftToPolicy(onChange.mock.calls[0]![0])).toEqual({ minTrustScore: 40 })
    }
  })

  it('has nothing to remove when it is stricter than the levels above, or not set', () => {
    expect(removeButton(withTeeLevel(emptyDraft(), 'private'), { teeLevel: 'sealed' }).button).toBeUndefined()
    expect(removeButton(withTeeLevel(emptyDraft(), 'sealed'), null).button).toBeUndefined()
    expect(removeButton(emptyDraft(), { teeLevel: 'private' }).button).toBeUndefined()
  })

  it('reads requireTee alone, as saved before the levels, as Sealed', () => {
    expect(redundantTeeLevel({ requireTee: true, teeLevel: '' }, 'sealed')).toBe('sealed')
    expect(redundantTeeLevel({ requireTee: true, teeLevel: '' }, 'none')).toBeNull()
  })
})
