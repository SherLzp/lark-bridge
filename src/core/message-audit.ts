import { log } from './logger';

const auditNotices = {
  reply: '飞书内容审核拦截了这条回复，原文未能完整送达。',
  progress: '飞书内容审核拦截了部分进度消息，未能完整显示。',
} as const;
type AudiencePart = keyof typeof auditNotices;

/** Inspect only the provider error envelope, never the outgoing body or SDK request config. */
export function isMessageAuditReject(error: unknown): boolean {
  let cause = error;
  for (let depth = 0; depth < 4 && cause && typeof cause === 'object'; depth++) {
    const err = cause as {
      code?: unknown; message?: unknown; msg?: unknown; cause?: unknown;
      data?: {code?: unknown; msg?: unknown}; response?: {data?: {code?: unknown; msg?: unknown}};
    };
    const data = err.response?.data ?? err.data;
    if ([err.code, data?.code].some(c => c === 230028 || c === '230028' || c === 'content_audit_rejected')) return true;
    if ([data?.msg, err.msg, err.message].some(s => typeof s === 'string' && /not pass the audit/i.test(s))) return true;
    cause = err.cause;
  }
  return false;
}

/** A fixed notice has its own receipt. Never quote the blocked content or retry a rejected notice. */
export function createAuditReporter(send: (text: string) => Promise<void>) {
  const reported = new Set<AudiencePart>();
  return async (part: AudiencePart): Promise<void> => {
    if (reported.has(part)) return;
    reported.add(part);
    log.warn('outbound', 'audit-rejected', { part });
    try { await send(auditNotices[part]); }
    catch { log.warn('outbound', 'audit-notice-undelivered', { part }); }
  };
}
