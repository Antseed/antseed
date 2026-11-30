import { describe, expect, it } from 'vitest';
import { jobRequestId, parseJobRequestId } from './api.js';

const TASK = '0b8f9c3e-6a52-4c1f-9d55-2f0f6c1b7a10';

describe('job request IDs', () => {
  it('carry the task UUID and the time the job was accepted', () => {
    const id = jobRequestId(TASK, 1_795_000_000_000);
    expect(id).toMatch(/^[A-Za-z0-9-]{1,128}$/);
    expect(parseJobRequestId(id)).toEqual({ taskUUID: TASK, acceptedAt: 1_795_000_000_000 });
  });

  it.each([TASK, `${TASK}-`, `${TASK}-ZZ`, `${TASK}-!`, 'x'.repeat(40), `not-a-uuid-at-all-0000000000000000000-abc`])('refuse %s', (id) => {
    expect(parseJobRequestId(id)).toBeNull();
  });
});
