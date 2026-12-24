import type { LlmToolSpec } from './llm.js';

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): LlmToolSpec {
  return {
    type: 'function',
    function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } }
  };
}

// ----------------------------------------------------------------------------- Child (Executor) tools

export const CHILD_TOOL_SPECS: LlmToolSpec[] = [
  tool(
    'update_plan',
    'Create or revise the structured step checklist for this task. Always send the FULL list of steps with their current statuses. Call it at the start, whenever a step finishes or starts, and whenever requirements change.',
    {
      steps: {
        type: 'array',
        description: 'Full ordered list of plan steps (3-7 recommended).',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Short imperative step title' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'skipped', 'failed'] },
            summary: { type: 'string', description: 'Optional one-line outcome note' }
          },
          required: ['title', 'status']
        }
      }
    },
    ['steps']
  ),
  tool(
    'sandbox_bash',
    'Run a non-interactive bash command on the shared Linux computer. Returns exit code, stdout and stderr. Default cwd is the task working directory.',
    {
      command: { type: 'string', description: 'The bash command to run' },
      cwd: { type: 'string', description: 'Optional working directory (absolute or relative to task cwd)' },
      timeoutSeconds: { type: 'number', description: 'Timeout in seconds (default 120, max 900)' }
    },
    ['command']
  ),
  tool(
    'sandbox_read_file',
    'Read a text file from the shared computer.',
    {
      path: { type: 'string', description: 'File path (absolute or relative to task cwd)' },
      maxChars: { type: 'number', description: 'Max characters to return (default 20000)' }
    },
    ['path']
  ),
  tool(
    'sandbox_write_file',
    'Create or overwrite a file on the shared computer with the given content (parent directories are created).',
    {
      path: { type: 'string', description: 'File path (absolute or relative to task cwd)' },
      content: { type: 'string', description: 'Full file content' }
    },
    ['path', 'content']
  ),
  tool(
    'sandbox_edit_file',
    'Edit a file by replacing an exact substring. old_str must match exactly once unless replace_all is true.',
    {
      path: { type: 'string' },
      old_str: { type: 'string', description: 'Exact text to replace' },
      new_str: { type: 'string', description: 'Replacement text' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence' }
    },
    ['path', 'old_str', 'new_str']
  ),
  tool(
    'sandbox_list_files',
    'List entries of a directory on the shared computer.',
    { path: { type: 'string', description: 'Directory (default: task cwd)' } }
  ),
  tool(
    'sandbox_browser',
    'Operate the shared visual Chromium browser (visible to the user). Returns page info, extracted content and a screenshot.',
    {
      action: { type: 'string', enum: ['navigate', 'click', 'type', 'scroll', 'extract', 'screenshot', 'evaluate'] },
      url: { type: 'string', description: 'URL for navigate' },
      selector: { type: 'string', description: 'CSS selector for click/type/extract' },
      text: { type: 'string', description: 'Text for type' },
      pressEnter: { type: 'boolean' },
      direction: { type: 'string', enum: ['up', 'down'] },
      amount: { type: 'number', description: 'Scroll amount in pixels' },
      script: { type: 'string', description: 'JavaScript for evaluate' }
    },
    ['action']
  ),
  tool(
    'sandbox_desktop',
    'Operate the shared X11 desktop (mouse/keyboard/screenshot). Returns a screenshot.',
    {
      action: { type: 'string', enum: ['screenshot', 'click', 'double_click', 'type', 'key', 'move'] },
      x: { type: 'number' },
      y: { type: 'number' },
      text: { type: 'string' },
      key: { type: 'string', description: 'xdotool key name, e.g. Return, ctrl+s' }
    },
    ['action']
  ),
  tool(
    'register_artifact',
    'Register a produced file (web page, report, code, image, PDF, data) as a deliverable artifact so the user can preview/download it.',
    {
      path: { type: 'string', description: 'File path on the shared computer' },
      title: { type: 'string', description: 'Human-friendly title' },
      kind: { type: 'string', enum: ['html', 'markdown', 'code', 'image', 'pdf', 'file'] }
    },
    ['path', 'title']
  )
];

// ----------------------------------------------------------------------------- Parent (Coordinator) tools

const MEMORY_CATEGORY = { type: 'string', enum: ['profile', 'preference', 'project', 'fact', 'instruction'] };

export const PARENT_TOOL_DISPATCH = tool(
  'dispatch_child_task',
  'Start real execution work on the shared computer (code, commands, files, browser, desktop, building artifacts, research). Runs asynchronously in the background.',
  {
    goal: { type: 'string', description: 'Complete, self-contained task description with all requirements, parameters, deliverables and acceptance criteria.' },
    context: { type: 'string', description: 'Relevant background (memories, earlier conversation facts).' },
    workspaceSubdir: { type: 'string', description: 'Optional working subdirectory under /home/user/workspace (e.g. "blog").' },
    useProModel: { type: 'boolean', description: 'true for complex architecture / large engineering tasks.' },
    ack: { type: 'string', description: 'One short natural sentence telling the user you are starting.' }
  },
  ['goal', 'ack']
);

export const PARENT_TOOL_ANSWER_SIDE = tool(
  'answer_side_question',
  'Answer a side question / chit-chat / progress question while the background task keeps running untouched.',
  { answer: { type: 'string', description: 'Your full answer to the user.' } },
  ['answer']
);

export const PARENT_TOOL_STEER = tool(
  'steer_active_child_task',
  "Change the running background task's requirements in real time. inject = push the directive into the live loop; restart = abort and restart with the updated goal.",
  {
    directive: { type: 'string', description: 'Precise instruction describing what changes (self-contained).' },
    mode: { type: 'string', enum: ['inject', 'restart'] },
    ack: { type: 'string', description: 'One short natural confirmation sentence for the user.' }
  },
  ['directive', 'mode', 'ack']
);

export const PARENT_TOOL_CANCEL = tool(
  'cancel_active_child_task',
  'Stop the running background task because the user asked to stop/cancel it.',
  { ack: { type: 'string', description: 'Short confirmation for the user.' } },
  ['ack']
);

export const PARENT_TOOL_SAVE_MEMORY = tool(
  'save_memory',
  'Save a durable fact about the user (preference, profile, project background, standing instruction) to long-term personal memory.',
  {
    content: { type: 'string', description: 'Short third-person statement, e.g. "用户偏好深色主题".' },
    category: MEMORY_CATEGORY,
    pinned: { type: 'boolean', description: 'Pin when it should always be in context.' }
  },
  ['content', 'category']
);

export const PARENT_TOOL_SEARCH_MEMORY = tool(
  'search_memory',
  'Full-text search the long-term personal memory.',
  { query: { type: 'string' } },
  ['query']
);

export const PARENT_TOOL_MANAGE_GOAL = tool(
  'manage_goal',
  'Manage long-term goals: list, create, update, add_note (progress), complete, delete.',
  {
    action: { type: 'string', enum: ['list', 'create', 'update', 'add_note', 'complete', 'delete'] },
    goalId: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
    note: { type: 'string' }
  },
  ['action']
);

export const PARENT_TOOL_MANAGE_AUTOMATION = tool(
  'manage_automation',
  'Manage scheduled automations (cron): list, create, update, enable, disable, delete, run_now. cronExpression uses 5 fields (minute hour day month weekday).',
  {
    action: { type: 'string', enum: ['list', 'create', 'update', 'enable', 'disable', 'delete', 'run_now'] },
    automationId: { type: 'string' },
    name: { type: 'string' },
    cronExpression: { type: 'string' },
    prompt: { type: 'string', description: 'What to execute on each trigger (self-contained task description).' },
    targetSessionId: { type: 'string', description: "Session to run in (default 'main')." }
  },
  ['action']
);

export const PARENT_COMMON_TOOLS = [
  PARENT_TOOL_SAVE_MEMORY,
  PARENT_TOOL_SEARCH_MEMORY,
  PARENT_TOOL_MANAGE_GOAL,
  PARENT_TOOL_MANAGE_AUTOMATION
];

export function parentToolsFor(hasActiveTask: boolean): LlmToolSpec[] {
  return hasActiveTask
    ? [PARENT_TOOL_ANSWER_SIDE, PARENT_TOOL_STEER, PARENT_TOOL_CANCEL, ...PARENT_COMMON_TOOLS]
    : [PARENT_TOOL_DISPATCH, ...PARENT_COMMON_TOOLS];
}

export const PARENT_TERMINAL_TOOLS = new Set([
  'dispatch_child_task',
  'answer_side_question',
  'steer_active_child_task',
  'cancel_active_child_task'
]);
