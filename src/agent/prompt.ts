export type BridgePromptSource = 'im' | 'card' | 'comment' | 'schedule';

export interface BridgePromptMention {
  openId?: string;
  name?: string;
  isBot?: boolean;
}

export interface BridgePromptContext {
  chatId: string;
  chatType: string;
  senderId: string;
  senderName?: string;
  /** Whether the sender is a human user or another bot ('app' sender). */
  senderType?: 'user' | 'bot';
  /** The bridge bot's own open_id — "this id is you" for self-identification. */
  botOpenId?: string;
  /** Accounts @-mentioned in the triggering message(s), deduped across the batch. */
  mentions?: BridgePromptMention[];
  threadId?: string;
  messageIds?: string[];
  source: BridgePromptSource;
}

export interface BridgePromptQuotedMessage {
  messageId: string;
  senderId: string;
  senderName?: string;
  createdAt?: string;
  rawContentType: string;
  content: string;
}

export interface BridgePromptInteractiveCard {
  messageId?: string;
  content: unknown;
}

/**
 * A prior message in the same Feishu topic, supplied as read-only context when
 * the bot is first pulled into a topic it hasn't been part of. Distinct from
 * `quotedMessages` (an explicit reply-quote): this is the topic's upstream
 * conversation the bot would otherwise be blind to.
 */
export interface BridgePromptTopicMessage {
  messageId: string;
  senderId: string;
  senderName?: string;
  senderType?: 'user' | 'bot';
  createdAt?: string;
  rawContentType: string;
  content: string;
}

export interface BridgePromptComment {
  commentScopeId: string;
  isWholeDocument: boolean;
  docsLink?: string;
  question: string;
  quote?: string;
}

export type BridgePromptAttachment = BridgePromptLocalAttachment | BridgePromptStoredAttachment;

interface BridgePromptLocalAttachment {
  path: string;
  kind: string;
  hash?: string;
  size?: number;
  mime?: string;
  sourceMessageId?: string;
  requiredness?: 'required' | 'optional';
  decision?: 'accepted' | 'rejected' | 'skipped';
  rejectionReason?: string;
}

export interface BridgePromptStoredAttachment {
  kind: 'file' | 'audio' | 'video';
  storage: 'lark-message';
  sourceMessageId: string;
  sourceFileKey: string;
  originalName?: string;
  requiredness: 'optional';
  decision: 'deferred';
}

export interface BuildAgentPromptInput {
  context: BridgePromptContext;
  instructions?: string[];
  userInput: string;
  topicContext?: BridgePromptTopicMessage[];
  quotedMessages?: BridgePromptQuotedMessage[];
  interactiveCards?: BridgePromptInteractiveCard[];
  comment?: BridgePromptComment;
  attachments?: BridgePromptAttachment[];
}

const GROUP_DELIVERY_RULE = '群里发起的任务，即使只有一位用户，确认、文件和结果也默认留在原群或原话题。'
  + '经用户授权用工具发送时，优先用 lark-cli im +messages-reply 回复 bridge_context.messageIds 中对应的触发消息；'
  + '话题内回复时带 --reply-in-thread。'
  + '没有触发消息时，发到 bridge_context.chatId，保留原话题。'
  + '“发给我”不等于“私信我”：用户未明确要求私发时，不用 senderId 或 --user-id 作投递目标。'
  + '原会话发不出，就在那里说明并请用户另选方式，不自动私发。授权链接等敏感内容仍按原私聊规则处理。';

export function buildAgentPrompt(input: BuildAgentPromptInput): string {
  const instructions = input.context.chatType === 'group'
    ? [...(input.instructions ?? []), GROUP_DELIVERY_RULE]
    : input.instructions;
  const sections = [
    promptSection('bridge_context', input.context),
    instructions?.length
      ? promptSection('bridge_instructions', instructions)
      : undefined,
    input.topicContext && input.topicContext.length > 0
      ? promptSection('topic_context', input.topicContext)
      : undefined,
    input.quotedMessages && input.quotedMessages.length > 0
      ? promptSection('quoted_messages', input.quotedMessages)
      : undefined,
    input.interactiveCards && input.interactiveCards.length > 0
      ? promptSection('interactive_cards', input.interactiveCards)
      : undefined,
    input.comment ? promptSection('comment_context', input.comment) : undefined,
    promptSection('user_input', {
      text: input.userInput,
      ...(input.attachments && input.attachments.length > 0
        ? { attachments: input.attachments }
        : {}),
    }),
  ];

  return sections.filter(Boolean).join('\n\n');
}

export function promptSection(tag: string, value: unknown): string {
  return `<${tag}>\n${safeJsonStringify(value)}\n</${tag}>`;
}

export function safeJsonStringify(value: unknown): string {
  return (JSON.stringify(value) ?? 'null')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
