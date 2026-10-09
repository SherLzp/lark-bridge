import { vi, type Mock } from 'vitest';
import type { LarkChannel } from '@larksuite/channel';

export const TASK_GUID = '83912691-2e43-47fc-94a4-d512e03984fa';

interface SdkTask {
  guid: string; summary: string; description: string; status: string; agent_task_status: number;
  creator: { type: string; id: string };
  members: { type: string; id: string; role: string }[];
}
interface TaskSdkFixture {
  raw: LarkChannel['rawClient'];
  task: SdkTask;
  get: Mock<() => Promise<{ code: number; data: { task: SdkTask } }>>;
  patch: Mock<(args: { data: { task: object } }) => Promise<{ code: number; data: { task: SdkTask } }>>;
  comment: Mock<() => Promise<{ code: number; data: object }>>;
  request: Mock<() => Promise<{ code: number; data: object }>>;
}

export function taskSdk(): TaskSdkFixture {
  const task = {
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
  const raw = {
    domain: 'https://open.feishu.cn',
    formatPayload: async (payload: object) => ({ ...payload, headers: {} }),
    httpInstance: { request },
    application: { application: { get: async () => ({ code: 0, data: { app: { owner: { owner_id: 'ou_owner' } } } }) } },
    task: { v2: {
      task: { get, patch },
      taskSubtask: { list: async () => ({ code: 0, data: { items: [] } }) },
      comment: {
        create: comment,
        list: async () => ({ code: 0, data: { items: [] } }),
      },
    } },
  } as unknown as LarkChannel['rawClient'];
  return { raw, task, get, patch, comment, request };
}
