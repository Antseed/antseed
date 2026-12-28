import assert from 'node:assert/strict';
import {test} from 'node:test';
import {liveEventName, skillFetchEvent} from './skillFetchEvent.ts';

const env = {GA4_MEASUREMENT_ID: 'G-TEST', GA4_API_SECRET: 'secret'};

test('a tagged fetch becomes one skill_fetch event with its tag', () => {
  const call = skillFetchEvent('tee-fog', env, 'client-1')!;
  const url = new URL(call.url);
  assert.equal(url.origin + url.pathname, 'https://www.google-analytics.com/mp/collect');
  assert.equal(url.searchParams.get('measurement_id'), 'G-TEST');
  assert.equal(url.searchParams.get('api_secret'), 'secret');
  assert.deepEqual(JSON.parse(call.body), {client_id: 'client-1', events: [
    {name: 'skill_fetch', params: {skill_tag: 'tee-fog'}},
    {name: 'sf_tee_fog', params: {skill_tag: 'tee-fog'}},
  ]});
});

test('nothing is sent without GA4 configured', () => {
  assert.equal(skillFetchEvent('tee-fog', {}, 'c'), null);
  assert.equal(skillFetchEvent('tee-fog', {GA4_MEASUREMENT_ID: 'G-TEST'}, 'c'), null);
});

test('nothing is sent for a tag the homepage never makes', () => {
  for (const tag of ['Tee-Fog', 'tee--fog', '-tee', 'a'.repeat(41), '', 'tee fog', '%2e%2e']) {
    assert.equal(skillFetchEvent(tag, env, 'c'), null, tag);
  }
});

test('the live event name carries the tag and fits GA4', () => {
  assert.equal(liveEventName('free-pie-post'), 'sf_free_pie_post');
  const long = liveEventName('a'.repeat(40));
  assert.equal(long.length, 40);
  assert.match(long, /^[a-z0-9_]+$/);
});
