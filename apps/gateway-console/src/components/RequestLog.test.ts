import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { statusBadge } from './RequestLog'

describe('RequestLog statusBadge', () => {
  it('renders interrupted streams as failed danger badges even if an error is attached to a 2xx status', () => {
    const failed502 = renderToStaticMarkup(statusBadge(502))
    expect(failed502).toContain('danger')
    expect(failed502).toContain('502')

    const failed200 = renderToStaticMarkup(statusBadge(200, true))
    expect(failed200).toContain('danger')
    expect(failed200).not.toContain('success')
  })
})
