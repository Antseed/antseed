import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { Wallet } from 'ethers'
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet, type JWK } from 'jose'
import { GatewayStore } from '../store.js'
import { AuthDb, sha256Hex } from './db.js'
import { SoftwarePasskey, startHarness, type Harness } from './test-helpers.js'

let harness: Harness | null = null
let dataDir: string | null = null
afterEach(async () => {
  await harness?.close()
  harness = null
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
  dataDir = null
})

function realStore(): (now: () => number) => GatewayStore {
  dataDir = mkdtempSync(join(tmpdir(), 'antseed-auth-'))
  const dir = dataDir
  return (now) => new GatewayStore(dir, now)
}

describe('console auth against the real GatewayStore', () => {
  it('claims the console, signs in, and accepts store-issued management tokens and invites', async () => {
    harness = await startHarness({ makeStore: realStore() })
    const store = harness.store as unknown as GatewayStore
    const browser = harness.browser()

    const token = harness.auth.createSetupLink().split('#')[1]!
    const setup = await browser.request('POST', '/auth/setup', { token, email: 'owner@example.com' })
    assert.equal(setup.status, 200, JSON.stringify(setup.body))
    const passkey = new SoftwarePasskey()
    const options = await browser.request('POST', '/auth/passkey/register/options', { enrollment: setup.body.enrollment })
    const registered = await browser.request('POST', '/auth/passkey/register/verify', {
      enrollment: setup.body.enrollment, response: passkey.register(options.body, `http://${browser.host}`),
    })
    assert.equal(registered.status, 200, JSON.stringify(registered.body))
    assert.equal(registered.body.me.member.orgRole, 'owner')
    assert.ok(registered.body.me.workspaces.some((entry: { workspace: { isDefault: boolean } }) => entry.workspace.isDefault))
    assert.throws(() => harness!.auth.createSetupLink())

    const { secret, token: adminToken } = store.createAdminToken({ label: 'CI', scope: 'admin', createdBy: null })
    const principal = await harness.auth.authenticate({ headers: { authorization: `Bearer ${secret}` }, socket: { remoteAddress: '127.0.0.1' } } as never)
    assert.deepEqual(principal, { kind: 'token', tokenId: adminToken.id, scope: 'admin' })

    const invite = store.createInvite({ label: 'Dana', email: 'dana@example.com', orgRole: 'member', workspaces: [], expiresAt: harness.clock.now + 3_600_000, createdBy: null })
    const enrollment = await harness.browser().request('POST', '/auth/invite', { token: invite.token })
    assert.equal(enrollment.status, 200)
    assert.equal(enrollment.body.label, 'Dana')

    const key = store.createKey({ label: 'CI key', buyerIdentity: 'default', limits: { daily: null, weekly: null, monthly: 2_000_000, total: null }, expiresAt: null } as never)
    const keyLogin = await harness.browser().request('POST', '/auth/api-key', { key: key.secret })
    assert.equal(keyLogin.status, 200, JSON.stringify(keyLogin.body))
    assert.equal(keyLogin.body.me.key.workspaceId, key.key.workspaceId)
    assert.equal(keyLogin.body.me.key.limits.monthly, '2.000000')
  })

  it('a new invite link cancels sign-ups started from the old one, even one written after it; a sign-in method marks the member joined', async () => {
    harness = await startHarness({ makeStore: realStore() })
    const store = harness.store as unknown as GatewayStore
    const browser = harness.browser()

    const first = store.createInvite({ label: 'Noor', email: null, orgRole: 'member', workspaces: [], expiresAt: harness.clock.now + 3_600_000, createdBy: null })
    const stale = await browser.request('POST', '/auth/invite', { token: first.token })
    assert.equal(stale.status, 200)
    // The CLI replaces the invite on its own database connection.
    const cli = new GatewayStore(dataDir!, () => harness!.clock.now)
    const resent = cli.reissueInvite(first.invite.memberId, { expiresAt: harness.clock.now + 3_600_000, createdBy: null })!
    cli.close()
    // A sign-up from the old link whose ticket was written just after the replacement (the request checked the
    // old invite first): it stays bound to the old invite, so it cannot use the new one.
    const late = new AuthDb(store.database, () => harness!.clock.now).createEnrollment(first.invite.memberId, sha256Hex(first.token))

    const wallet = Wallet.createRandom()
    const signUp = async (enrollment: string) => {
      const message = (await browser.request('POST', '/auth/wallet/nonce', { address: wallet.address })).body.message
      return browser.request('POST', '/auth/wallet/verify', { message, signature: await wallet.signMessage(message), enrollment })
    }
    const refused = await signUp(stale.body.enrollment)
    assert.equal(refused.status, 400, JSON.stringify(refused.body))
    const lateRefused = await signUp(late)
    assert.equal(lateRefused.status, 400, JSON.stringify(lateRefused.body))
    assert.equal(lateRefused.body.error.code, 'invite_expired')
    assert.equal(store.getMember(first.invite.memberId)!.status, 'invited')
    assert.equal(store.getMember(first.invite.memberId)!.joinedAt, null)

    const fresh = await browser.request('POST', '/auth/invite', { token: resent.token })
    assert.equal(fresh.status, 200)
    const accepted = await signUp(fresh.body.enrollment)
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
    const joined = store.getMember(first.invite.memberId)!
    assert.equal(joined.status, 'active')
    assert.notEqual(joined.joinedAt, null)
  })

  it('a ticket from an invite adds no sign-in method once that invite is used or cancelled', async () => {
    harness = await startHarness({ makeStore: realStore() })
    const store = harness.store as unknown as GatewayStore
    const browser = harness.browser()
    const signUp = async (enrollment: string) => {
      const wallet = Wallet.createRandom()
      const message = (await browser.request('POST', '/auth/wallet/nonce', { address: wallet.address })).body.message
      return browser.request('POST', '/auth/wallet/verify', { message, signature: await wallet.signMessage(message), enrollment })
    }
    const credentials = (memberId: string) => store.database.prepare('SELECT COUNT(*) AS n FROM auth_credentials WHERE member_id = ?').get(memberId) as { n: number }

    // Two tickets from one link: the first uses the invite, the second then finds it used.
    const used = store.createInvite({ label: 'Ola', email: null, orgRole: 'member', workspaces: [], expiresAt: harness.clock.now + 3_600_000, createdBy: null })
    const first = (await browser.request('POST', '/auth/invite', { token: used.token })).body.enrollment
    const second = (await browser.request('POST', '/auth/invite', { token: used.token })).body.enrollment
    assert.equal((await signUp(first)).status, 200)
    const late = await signUp(second)
    assert.equal(late.status, 400, JSON.stringify(late.body))
    assert.equal(late.body.error.code, 'invite_expired')
    assert.equal(credentials(used.invite.memberId).n, 1)

    // Disabled, then the invite cancelled: the member stays, and the ticket adds nothing.
    const cancelled = store.createInvite({ label: 'Pia', email: null, orgRole: 'member', workspaces: [], expiresAt: harness.clock.now + 3_600_000, createdBy: null })
    const ticket = (await browser.request('POST', '/auth/invite', { token: cancelled.token })).body.enrollment
    store.setMemberStatus(cancelled.invite.memberId, 'disabled')
    store.deleteInvite(cancelled.invite.id)
    const refused = await signUp(ticket)
    assert.equal(refused.status, 400, JSON.stringify(refused.body))
    assert.equal(credentials(cancelled.invite.memberId).n, 0)
  })

  it('says why an invite or API key did not work', async () => {
    harness = await startHarness({ makeStore: realStore() })
    const store = harness.store as unknown as GatewayStore
    const browser = harness.browser()

    // The invite stays open until a sign-in method is registered, then it is used.
    const used = store.createInvite({ label: 'Eli', email: null, orgRole: 'member', workspaces: [], expiresAt: harness.clock.now + 3_600_000, createdBy: null })
    assert.equal((await browser.request('POST', '/auth/invite', { token: used.token })).status, 200)
    const reopened = await browser.request('POST', '/auth/invite', { token: used.token })
    assert.equal(reopened.status, 200, 'opening the link again before signing up works')
    assert.equal(store.getMember(used.invite.memberId)!.status, 'invited')
    const wallet = Wallet.createRandom()
    const message = (await browser.request('POST', '/auth/wallet/nonce', { address: wallet.address })).body.message
    const enrolled = await browser.request('POST', '/auth/wallet/verify', { message, signature: await wallet.signMessage(message), enrollment: reopened.body.enrollment })
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body))
    assert.equal(store.getMember(used.invite.memberId)!.status, 'active')
    assert.notEqual(store.getInvite(used.invite.id)!.usedAt, null)
    const again = await browser.request('POST', '/auth/invite', { token: used.token })
    assert.equal(again.body.error.code, 'invite_used')

    const expired = store.createInvite({ label: 'Fay', email: null, orgRole: 'member', workspaces: [], expiresAt: harness.clock.now - 1, createdBy: null })
    assert.equal((await browser.request('POST', '/auth/invite', { token: expired.token })).body.error.code, 'invite_expired')
    assert.equal((await browser.request('POST', '/auth/invite', { token: 'not-a-token' })).body.error.code, 'invalid_token')

    const limits = { daily: null, weekly: null, monthly: null, total: null }
    const revoked = store.createKey({ label: 'old', buyerIdentity: 'default', limits, expiresAt: null } as never)
    store.revokeKey(revoked.key.id)
    assert.equal((await browser.request('POST', '/auth/api-key', { key: revoked.secret })).body.error.code, 'key_revoked')
    const lapsed = store.createKey({ label: 'lapsed', buyerIdentity: 'default', limits, expiresAt: harness.clock.now - 1 } as never)
    assert.equal((await browser.request('POST', '/auth/api-key', { key: lapsed.secret })).body.error.code, 'key_expired')
    assert.equal((await browser.request('POST', '/auth/api-key', { key: 'antseed_nope' })).body.error.code, 'invalid_key')
  })

  it('auto-joins an allowed domain through Cloudflare Access using the store invite path', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256')
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'cf1', alg: 'RS256' } as JWK] })
    harness = await startHarness({
      makeStore: realStore(),
      env: { ANTSEED_CF_ACCESS_TEAM_DOMAIN: 'myteam.cloudflareaccess.com', ANTSEED_CF_ACCESS_AUD: 'aud-1', ANTSEED_OIDC_ALLOWED_DOMAINS: 'acme.example' },
      authOptions: { cloudflareAccessKeys: jwks },
    })
    const assertion = await new SignJWT({ email: 'new@acme.example' }).setProtectedHeader({ alg: 'RS256', kid: 'cf1' })
      .setIssuer('https://myteam.cloudflareaccess.com').setAudience('aud-1').setSubject('s').setIssuedAt().setExpirationTime('5m').sign(privateKey)
    const me = await harness.browser().request('GET', '/auth/me', undefined, { 'cf-access-jwt-assertion': assertion })
    assert.equal(me.status, 200, JSON.stringify(me.body))
    assert.equal(me.body.me.member.email, 'new@acme.example')
    assert.equal(me.body.me.member.status, 'active')
    assert.deepEqual(me.body.me.workspaces.map((entry: { role: string; workspace: { isDefault: boolean } }) => [entry.workspace.isDefault, entry.role]), [[true, 'member']])
  })
})
