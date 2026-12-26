import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ToastProvider } from '@antseed/ui'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, it } from 'vitest'
import type { AlertsConfig } from '../api/types'
import { ConsoleContext, type ConsoleContextValue } from '../app/context'
import { qk } from '../lib/queries'
import Alerts from './Alerts'

it('says that the low-credits threshold and the top-up target count wallet USDC', () => {
  const value = { workspace: { id: 'ws_team' }, can: () => true } as unknown as ConsoleContextValue
  const client = new QueryClient()
  client.setQueryData<AlertsConfig>(qk.alerts('ws_team'), {
    settings: { lowBalance: null, topupTarget: null, limitWarnPercent: null, repeatMinutes: null },
    destinations: [],
    emailAvailable: false,
  })
  const page = createElement(ToastProvider, null, createElement(ConsoleContext.Provider, { value }, createElement(Alerts)))
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, page))
  expect(html).toContain('against the credits plus the USDC still in the workspace wallet')
  expect(html).toContain('brings the credits plus wallet USDC back here')
})
