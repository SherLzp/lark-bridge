import { vi, type Mock } from 'vitest';
import type { LarkChannel } from '@larksuite/channel';

export const TASK_GUID = '83912691-2e43-47fc-94a4-d512e03984fa';

export interface SdkAttachment { guid: string; name: string; size: number; url?: string }
interface SdkComment { id: string; content: string; creator: { type: string; id: string }; created_at?: string }
interface SdkTask {
  guid: string; summary: string; description: string; status: string; agent_task_status: number;
  creator: { type: string; id: string };
  members: { type: string; id: string; role: string }[];
  reminders?: unknown[];
  repeat_rule?: string;
  attachments?: SdkAttachment[];
}
interface TaskSdkFixture {
  raw: LarkChannel['rawClient'];
  task: SdkTask;
  get: Mock<() => Promise<{ code: number; data: { task: SdkTask } }>>;
  patch: Mock<(args: { data: { task: object } }) => Promise<{ code: number; data: { task: SdkTask } }>>;
  comment: Mock<() => Promise<{ code: number; data: object }>>;
  request: Mock<() => Promise<{ code: number; data: object }>>;
  comments: SdkComment[];
  files: Map<string, SdkAttachment>;
  subtaskFiles: SdkAttachment[];
  uploadedFiles: Buffer[];
}

export function taskSdk(): TaskSdkFixture {
  const task: SdkTask = {
    guid: TASK_GUID,
    summary: 'A task',
    description: 'Do the requested work',
    status: 'todo',
    agent_task_status: 1,
    creator: { type: 'user', id: 'ou_owner' },
    members: [{ type: 'app', id: 'cli_test', role: 'assignee' }],
  };
  const patch = vi.fn(async ({ data }: { data: { task: object } }) => {
    Object.assign(task, data.task);
    return { code: 0, data: { task: structuredClone(task) } };
  });
  const comment = vi.fn(async () => ({ code: 0, data: {} }));
  const get = vi.fn(async () => ({ code: 0, data: { task: structuredClone(task) } }));
  const request = vi.fn(async () => ({ code: 0, data: {} }));
  const comments: SdkComment[] = [];
  const files = new Map<string, SdkAttachment>();
  const subtaskFiles: SdkAttachment[] = [];
  const uploadedFiles: Buffer[] = [];
  const raw = {
    domain: 'https://open.feishu.cn',
    formatPayload: async (payload: object) => ({ ...payload, headers: {} }),
    httpInstance: { request },
    application: { application: { get: async () => ({ code: 0, data: { app: { owner: { owner_id: 'ou_owner' } } } }) } },
    task: { v2: {
      task: { get, patch },
      taskSubtask: { list: async () => ({ code: 0, data: { items: subtaskFiles.length ? [
        { guid: '83912691-2e43-47fc-94a4-d512e03984fb', summary: 'Child', status: 'todo', attachments: subtaskFiles },
      ] : [] } }) },
      attachment: {
        get: async ({ path }: { path: { attachment_guid: string } }) => ({ code: 0, data: { attachment: files.get(path.attachment_guid) } }),
        upload: async ({ data }: { data: { file: AsyncIterable<Buffer> } }) => {
          const chunks: Buffer[] = []; for await (const chunk of data.file) chunks.push(chunk);
          uploadedFiles.push(Buffer.concat(chunks));
          return { code: 0, data: {} };
        },
      },
      comment: {
        create: comment,
        list: async () => ({ code: 0, data: { items: structuredClone(comments) } }),
        get: async ({ path }: { path: { comment_id: string } }) => ({ code: 0, data: { comment: structuredClone(comments.find((c) => c.id === path.comment_id)) } }),
      },
    } },
  } as unknown as LarkChannel['rawClient'];
  return { raw, task, get, patch, comment, request, comments, files, subtaskFiles, uploadedFiles };
}
