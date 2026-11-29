import { describe, expect, it } from 'vitest';
import { classifyRunwarePoll, jobRequestId, parseJobRequestId, runwareErrorReason, serviceTag } from './api.js';

const TASK = '0b8f9c3e-6a52-4c1f-9d55-2f0f6c1b7a10';

describe('job request IDs', () => {
  it('carry the task UUID and the time the job was accepted', () => {
    const id = jobRequestId(TASK, 1_795_000_000_000, 'bytedance/seedance-2.5/text-to-video');
    expect(id).toMatch(/^[A-Za-z0-9-]{1,128}$/);
    expect(parseJobRequestId(id)).toEqual({ taskUUID: TASK, acceptedAt: 1_795_000_000_000, serviceTag: serviceTag('bytedance/seedance-2.5/text-to-video') });
    expect(serviceTag('a')).not.toBe(serviceTag('b'));
  });

  it.each([TASK, `${TASK}-`, `${TASK}-ZZ`, `${TASK}-!`, `${TASK}-abc`, `${TASK}-abc-xyz12345`, 'x'.repeat(40), `not-a-uuid-at-all-0000000000000000000-abc`])('refuse %s', (id) => {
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
    expect(classifyRunwarePoll(400, { errors: [{ code: 'taskNotFound', status: 'error', taskUUID: TASK }] }, TASK)).toEqual({ state: 'failed', reason: 'Runware no longer has this job' });
    expect(classifyRunwarePoll(200, { data: [], errors: [{ code: 'timeoutProvider', status: 'error', message: 'The provider timed out.', taskUUID: TASK }] }, TASK))
      .toEqual({ state: 'failed', reason: 'The provider timed out.' });
    for (const code of ['', '   ', undefined, 42]) {
      expect(classifyRunwarePoll(200, { data: [], errors: [{ code, taskUUID: TASK }] }, TASK)).toEqual({ state: 'unavailable' });
    }
    expect(classifyRunwarePoll(400, { errors: [{ code: 'insufficientCredits', taskUUID: TASK }] }, TASK)).toEqual({ state: 'unavailable' });
    for (const status of [401, 403, 408, 429, 503]) {
      expect(classifyRunwarePoll(status, { errors: [{ code: 'timeoutProvider', taskUUID: TASK }] }, TASK)).toEqual({ state: 'unavailable' });
    }
  });
});
