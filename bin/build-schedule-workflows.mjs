import { bundleWorkflowCode } from '@temporalio/worker';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const bundle = await bundleWorkflowCode({ workflowsPath: fileURLToPath(new URL('../src/scheduler/workflows.ts', import.meta.url)) });
await writeFile(new URL('../dist/schedule-workflows.cjs', import.meta.url), bundle.code);
