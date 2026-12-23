import { describe, expect, it, vi } from 'vitest';
import { createAuditReporter, isMessageAuditReject } from '../../../src/core/message-audit';

describe('tenant content audit', () => {
  it('recognizes the provider verdict, not arbitrary addresses or generic errors', () => {
    expect(isMessageAuditReject({ cause: { response: { data: { code: 230028 } } } })).toBe(true);
    expect(isMessageAuditReject(new Error('The messages do NOT pass the audit'))).toBe(true);
    expect(isMessageAuditReject({ response: { status: 400, data: { code: 230001, msg: 'invalid format' } } })).toBe(false);
    expect(isMessageAuditReject({ code: 'permission_denied', message: 'permission denied for me@example.org' })).toBe(false);
    expect(isMessageAuditReject({ config: { data: { code: 230028 } } })).toBe(false);
    expect(isMessageAuditReject(new Error('connection timeout'))).toBe(false);
  });

  it('attempts one fixed notice per affected surface, even when the notice itself fails', async () => {
    const send = vi.fn(async () => { throw new Error('notice not accepted'); });
    const report = createAuditReporter(send);
    await Promise.all([report('progress'), report('progress'), report('reply'), report('reply')]);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
