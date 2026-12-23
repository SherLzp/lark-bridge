import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentEvent } from '../agent/types';
import { isMessageAuditReject } from '../core/message-audit';
import { markdownPost } from '../card/markdown-post';
import { log } from '../core/logger';
import type { CotClient } from './cot';

/** Complete, explicitly classified commentary gets its own durable chat reply. */
export async function* forwardCommentary(
  events: AsyncIterable<AgentEvent>,
  client: Pick<CotClient, 'request'>,
  runId: string,
  originMessageId: string,
  replyInThread = false,
  onAuditRejected?: () => Promise<void>,
): AsyncIterable<AgentEvent> {
  for await (const evt of events) {
    if (evt.type !== 'text' || !evt.progressId) {
      yield evt;
      continue;
    }
    // The translator ends each message with a blank-line separator so that the
    // final/interruption backlog reads as separate paragraphs. A standalone
    // reply is its own message, so it must not carry those trailing newlines.
    const characters = Array.from(evt.delta.replace(/\n+$/, ''));
    let offset = 0;
    try {
      // Unicode-safe chunks stay well below the provider's serialized byte limit.
      for (; offset < characters.length; offset += 12_000) {
        const uuid = createHash('sha256').update(JSON.stringify([runId, evt.progressId, offset]))
          .digest('hex').slice(0, 40);
        const body = JSON.stringify({
          msg_type: 'post', uuid, reply_in_thread: replyInThread,
          content: JSON.stringify(markdownPost(characters.slice(offset, offset + 12_000).join(''))),
        });
        for (let attempt = 0; ; attempt++) {
          try {
            const receipt = await client.request(
              `/open-apis/im/v1/messages/${encodeURIComponent(originMessageId)}/reply`,
              { method: 'POST', body },
            );
            if (typeof receipt.message_id !== 'string' || !receipt.message_id) {
              throw new Error('commentary reply missing message_id');
            }
            log.info('commentary', 'sent', { progressId: evt.progressId, messageId: receipt.message_id });
            break;
          } catch (err) {
            if (isMessageAuditReject(err) || attempt >= 2 || (err as { retryable?: boolean } | null)?.retryable === false) throw err;
            await delay(attempt === 0 ? 1_000 : 3_000);
          }
        }
      }
      yield { ...evt, delivered: true };
    } catch (err) {
      if (isMessageAuditReject(err)) {
        await onAuditRejected?.();
        continue; // Never fold a policy-rejected chunk back into the final reply.
      }
      log.warn('commentary', 'delivery-failed', {
        progressId: evt.progressId, err: err instanceof Error ? err.message : String(err),
      });
      // Preserve only unconfirmed chunks for the final/interruption reply.
      yield { ...evt, delta: characters.slice(offset).join('') };
    }
  }
}
