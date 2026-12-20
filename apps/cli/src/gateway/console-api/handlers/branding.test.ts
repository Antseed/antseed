import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FakeConsoleAuth, addActiveMember, call, memberPrincipal, startConsole, tempDataDir, testDeps } from '../test-support.js'
import { coreConsoleRegistrars } from './index.js'

/** A 1×1 PNG. */
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const SVG = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')}`
const NONE = { name: null, logo: null, logoDark: null }

async function harness() {
  const { dir, store, cleanup } = tempDataDir()
  const auth = new FakeConsoleAuth()
  const owner = store.createOwner({ label: 'Owner', email: null })
  const member = addActiveMember(store, 'Member', { orgRole: 'member', workspaces: [], createdBy: owner.id })
  auth.as('owner', memberPrincipal(store, owner.id))
  auth.as('member', memberPrincipal(store, member.id))
  const server = await startConsole(testDeps(store, dir), auth, coreConsoleRegistrars)
  return {
    store,
    read: () => call(server.port, 'GET', '/console/api/branding'),
    save: (body: unknown, who?: string) => call(server.port, 'PUT', '/console/api/settings/branding', { ...(who ? { who } : {}), body }),
    close: async () => { await server.close(); cleanup() },
  }
}

test('org admins set the branding, anyone reads it without a session, and clearing it restores the default', async () => {
  const h = await harness()
  try {
    assert.deepEqual((await h.read()).body, NONE)
    const branding = { name: 'Example Co', logo: PNG, logoDark: SVG }
    assert.equal((await h.save(branding)).status, 401)
    assert.equal((await h.save(branding, 'member')).status, 403)
    assert.deepEqual((await h.read()).body, NONE)

    const saved = await h.save({ ...branding, name: '  Example Co ' }, 'owner')
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    assert.deepEqual(saved.body, branding)
    const read = await h.read()
    assert.equal(read.status, 200)
    assert.deepEqual(read.body, branding)
    assert.deepEqual(h.store.listAudit({ action: 'settings.branding.update' }).entries[0]?.details, { name: 'Example Co', logo: true, logoDark: true }, 'images stay out of the audit log')

    assert.equal((await h.save(NONE, 'owner')).status, 200)
    assert.deepEqual((await h.read()).body, NONE)
  } finally {
    await h.close()
  }
})

test('branding refuses remote, oversized, mislabeled and non-image logos, long names, and a logo without a name', async () => {
  const h = await harness()
  try {
    const png = Buffer.from(PNG.split(',')[1]!, 'base64')
    // Bytes after the image's end are ignored by decoders.
    const dataUrl = (bytes: number) => `data:image/png;base64,${Buffer.concat([png, Buffer.alloc(bytes - png.length)]).toString('base64')}`
    for (const body of [
      { name: 'Example Co', logo: 'https://example.com/logo.png' },
      { name: 'Example Co', logo: 'data:text/html;base64,PGI+' },
      { name: 'Example Co', logo: 'data:image/svg+xml,<svg/>' },
      { name: 'Example Co', logo: dataUrl(256 * 1024 + 1) },
      { name: 'Example Co', logo: 7 },
      { name: 'Example Co', logo: `data:image/png;base64,${Buffer.from('not an image').toString('base64')}` },
      { name: 'Example Co', logo: `data:image/png;base64,${png.subarray(0, 8).toString('base64')}` },
      { name: 'Example Co', logo: `data:image/png;base64,${png.subarray(0, 40).toString('base64')}` },
      { name: 'Example Co', logo: PNG.replace('image/png', 'image/jpeg') },
      { name: 'Example Co', logo: PNG.replace('image/png', 'image/webp') },
      { name: 'Example Co', logo: PNG.replace('image/png', 'image/svg+xml') },
      { name: 'Example Co', logoDark: PNG },
      { name: 'x'.repeat(41) },
      { logo: PNG },
    ]) {
      assert.equal((await h.save(body, 'owner')).status, 400, JSON.stringify(body).slice(0, 80))
    }
    assert.deepEqual((await h.read()).body, NONE)
    assert.equal((await h.save({ name: 'Example Co', logo: dataUrl(256 * 1024) }, 'owner')).status, 200)
  } finally {
    await h.close()
  }
})
