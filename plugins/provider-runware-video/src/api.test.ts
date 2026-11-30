import { describe, expect, it } from 'vitest';
import { accountTag, classifyRunwareCreate, classifyRunwarePoll, isUnavailablePollStatus, jobRequestId, parseJobRequestId, runwareErrorReason, serviceTag } from './api.js';

const TASK = '0b8f9c3e-6a52-4c1f-9d55-2f0f6c1b7a10';

describe('job request IDs', () => {
  it('carry the task UUID, the time the job was accepted, and tags of its service and Runware account', () => {
    const account = accountTag('seller-secret');
    const id = jobRequestId(TASK, 1_795_000_000_000, 'bytedance/seedance-2.5/text-to-video', account);
    expect(id).toMatch(/^[A-Za-z0-9-]{1,128}$/);
    expect(parseJobRequestId(id)).toEqual({ taskUUID: TASK, acceptedAt: 1_795_000_000_000, serviceTag: serviceTag('bytedance/seedance-2.5/text-to-video'), accountTag: account });
    expect(serviceTag('a')).not.toBe(serviceTag('b'));
    // The tag names neither the key nor the account.
    expect(account).toMatch(/^[0-9a-f]{8}$/);
    expect(accountTag('other-key')).not.toBe(account);
  });

  it.each([TASK, `${TASK}-`, `${TASK}-ZZ`, `${TASK}-!`, `${TASK}-abc`, `${TASK}-abc-xyz12345`, `${TASK}-abc-0123abcd`, `${TASK}-abc-0123abcd-xyz12345`, 'x'.repeat(40), `not-a-uuid-at-all-0000000000000000000-abc`])('refuse %s', (id) => {
    expect(parseJobRequestId(id)).toBeNull();
  });
});

describe('runwareErrorReason', () => {
  it('drops account links, then falls back to the code', () => {
    expect(runwareErrorReason({ code: 'insufficientCredits', message: 'Insufficient credits, please add your credit card and top-up your balance at https://my.runware.ai/wallet' })).toBe('Insufficient credits');
    expect(runwareErrorReason({ code: 'invalidDuration', message: 'Invalid value for duration.' })).toBe('Invalid value for duration.');
    expect(runwareErrorReason({ code: 'timeoutProvider' })).toBe('timeoutProvider');
    expect(runwareErrorReason(undefined)).toBeUndefined();
  });
});

describe('runwareErrorReason on a long message', () => {
  it('cleans and caps it quickly, link or not', () => {
    const started = performance.now();
    expect(runwareErrorReason({ code: 'x', message: 'a'.repeat(1_000_000) })).toHaveLength(500);
    expect(runwareErrorReason({ code: 'x', message: `${'b '.repeat(400_000)}, see https://my.runware.ai/wallet` })).toHaveLength(500);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('classifyRunwarePoll', () => {
  const entry = (status: string, extra: object = {}) => ({ data: [{ taskType: 'videoInference', taskUUID: TASK, status, ...extra }] });

  it('reads where the job stands', () => {
    expect(classifyRunwarePoll(200, { data: [] }, TASK)).toEqual({ state: 'queued' });
    expect(classifyRunwarePoll(200, entry('processing'), TASK)).toEqual({ state: 'processing' });
    expect(classifyRunwarePoll(200, entry('success', { videoURL: 'https://vm.runware.ai/v.mp4' }), TASK)).toEqual({ state: 'succeeded', videoURL: 'https://vm.runware.ai/v.mp4' });
    expect(classifyRunwarePoll(200, entry('success', { videoURL: 'http://vm.runware.ai/v.mp4' }), TASK)).toEqual({ state: 'succeeded' });
    expect(classifyRunwarePoll(200, entry('mystery'), TASK)).toEqual({ state: 'unavailable' });
  });

  it('keeps a job open on a task error that is not Runware\'s documented failure, a rate limit among them', () => {
    expect(classifyRunwarePoll(200, { data: [], errors: [{ code: 'tooManyRequests', message: 'Slow down.', taskUUID: TASK }] }, TASK)).toEqual({ state: 'unavailable' });
    expect(classifyRunwarePoll(200, { data: [], errors: [{ code: 'tooManyRequests', status: 'error', taskUUID: TASK }] }, TASK)).toEqual({ state: 'unavailable' });
    expect(classifyRunwarePoll(400, { errors: [{ code: 'somethingNew', message: 'Unclear.', taskUUID: TASK }] }, TASK)).toEqual({ state: 'unavailable' });
  });

  it('keeps a job open when a temporary or account error comes beside a task\'s own failure', () => {
    for (const code of ['serviceUnavailable', 'tooManyRequests', 'insufficientCredits']) {
      expect(classifyRunwarePoll(200, { data: [], errors: [{ code }, { code: 'taskNotFound', status: 'error', taskUUID: TASK }] }, TASK)).toEqual({ state: 'unavailable' });
    }
  });

  it('ends a job only on an error that names it with a code', () => {
    expect(classifyRunwarePoll(400, { errors: [{ code: 'taskNotFound', status: 'error', taskUUID: TASK }] }, TASK)).toEqual({ state: 'failed', reason: 'Runware no longer has this job', lost: true });
    expect(classifyRunwarePoll(200, { data: [], errors: [{ code: 'timeoutProvider', status: 'error', message: 'The provider timed out.', taskUUID: TASK }] }, TASK))
      .toEqual({ state: 'failed', reason: 'The provider timed out.', lost: false });
    for (const code of ['', '   ', undefined, 42]) {
      expect(classifyRunwarePoll(200, { data: [], errors: [{ code, taskUUID: TASK }] }, TASK)).toEqual({ state: 'unavailable' });
    }
    expect(classifyRunwarePoll(400, { errors: [{ code: 'insufficientCredits', taskUUID: TASK }] }, TASK)).toEqual({ state: 'unavailable' });
    for (const status of [401, 403, 408, 429, 503]) {
      expect(classifyRunwarePoll(status, { errors: [{ code: 'timeoutProvider', taskUUID: TASK }] }, TASK)).toEqual({ state: 'unavailable' });
    }
  });
});

describe('classifyRunwareCreate', () => {
  const ack = { data: [{ taskType: 'videoInference', taskUUID: TASK }] };
  it.each([
    [200, ack, { outcome: 'accepted' }],
    [401, null, { outcome: 'key_refused' }],
    [429, null, { outcome: 'rate_limited' }],
    [200, { errors: [{ code: 'invalidDuration' }, { code: 'invalidApiKey' }] }, { outcome: 'key_refused' }],
    [400, { errors: [{ code: 'insufficientCredits' }] }, { outcome: 'out_of_credit' }],
    [200, { errors: [{ code: 'tooManyRequests' }] }, { outcome: 'rate_limited' }],
    [400, { errors: [{ code: 'invalidDuration', message: 'Invalid value for duration.' }] }, { outcome: 'refused', status: 400, reason: 'Invalid value for duration.' }],
    [200, { errors: [{ code: 'invalidDuration' }] }, { outcome: 'refused', status: 400, reason: 'invalidDuration' }],
    [422, null, { outcome: 'refused', status: 422, reason: 'Runware answered HTTP 422' }],
    [408, null, { outcome: 'unclear' }],
    [400, { errors: [{ code: 'serviceUnavailable' }] }, { outcome: 'unclear' }],
    [502, null, { outcome: 'unclear' }],
    [200, { data: [] }, { outcome: 'unclear' }],
    [403, null, { outcome: 'not_taken' }],
  ] as const)('reads HTTP %i %j', (status, body, outcome) => {
    expect(classifyRunwareCreate(status, body as Record<string, unknown> | null, TASK)).toEqual(outcome);
  });

  it('reads a poll status that says nothing about the job without its body', () => {
    for (const status of [401, 403, 408, 429, 500, 503]) expect(isUnavailablePollStatus(status)).toBe(true);
    for (const status of [200, 400, 404]) expect(isUnavailablePollStatus(status)).toBe(false);
  });
});
