import assert from 'node:assert/strict';
import {test} from 'node:test';
import {skillFetchEvent} from './skillFetchEvent.ts';

const env = {GA4_MEASUREMENT_ID: 'G-TEST', GA4_API_SECRET: 'secret'};

test('a tagged fetch becomes one skill_fetch event, with its tag as a parameter and as the ad_tag user property, and the session fields Realtime needs', () => {
  const call = skillFetchEvent('tee-fog', env, 'client-1', null, 1767000000)!;
  const url = new URL(call.url);
  assert.equal(url.origin + url.pathname, 'https://www.google-analytics.com/mp/collect');
  assert.equal(url.searchParams.get('measurement_id'), 'G-TEST');
  assert.equal(url.searchParams.get('api_secret'), 'secret');
  assert.deepEqual(JSON.parse(call.body), {
    client_id: 'client-1',
    user_properties: {ad_tag: {value: 'tee-fog'}},
    events: [{name: 'skill_fetch', params: {skill_tag: 'tee-fog', session_id: 1767000000, engagement_time_msec: 1}}],
  });
});

test('nothing is sent without GA4 configured', () => {
  assert.equal(skillFetchEvent('tee-fog', {}, 'c', null), null);
  assert.equal(skillFetchEvent('tee-fog', {GA4_MEASUREMENT_ID: 'G-TEST'}, 'c', null), null);
});

test('nothing is sent for a tag the homepage never makes', () => {
  for (const tag of ['Tee-Fog', 'tee--fog', '-tee', 'a'.repeat(41), '', 'tee fog', '%2e%2e']) {
    assert.equal(skillFetchEvent(tag, env, 'c', null), null, tag);
  }
});

test('ad_tag fits GA4\'s 36-character user property value, skill_tag keeps the whole tag', () => {
  const tag = 'a'.repeat(40);
  const body = JSON.parse(skillFetchEvent(tag, env, 'c', null)!.body);
  assert.equal(body.user_properties.ad_tag.value, 'a'.repeat(36));
  assert.equal(body.events[0].params.skill_tag, tag);
});

test('without a session id given, the session is a numeric timestamp', () => {
  const {session_id} = JSON.parse(skillFetchEvent('tee-fog', env, 'c', null)!.body).events[0].params;
  assert.ok(Number.isInteger(session_id) && session_id > 1_700_000_000, String(session_id));
});

test('the User-Agent goes along as ua, cut to GA4\'s 100-character parameter value, and is left out when there is none', () => {
  const ua = `opencode/1.0 ${'x'.repeat(120)}`;
  const params = (userAgent: string | null) => JSON.parse(skillFetchEvent('tee-fog', env, 'c', userAgent, 1767000000)!.body).events[0].params;
  assert.deepEqual(params(ua), {skill_tag: 'tee-fog', ua: ua.slice(0, 100), session_id: 1767000000, engagement_time_msec: 1});
  assert.equal(params('curl/8.7.1').ua, 'curl/8.7.1');
  assert.equal('ua' in params(null), false);
  assert.equal('ua' in params(''), false);
});
