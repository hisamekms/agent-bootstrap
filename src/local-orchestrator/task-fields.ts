import type { TaskContent } from "./model.ts";

/**
 * A Task whose title, description, acceptance criteria and paths exceed
 * this many UTF-8 bytes as JSON is a broken draft, not a large Task. The
 * host rejects it when the Task is drafted, never just before it runs.
 * The bound leaves room for Goal paths and framing under
 * `TASK_FIELDS_LIMIT` (96 KiB), so every registered Task can run.
 */
export const TASK_CONTENT_LIMIT_BYTES = 64 * 1024;

/**
 * Advisory sizes for the Planner. Exceeding them never stops a Task: the
 * host records the sizes at registration so the guidance can be tightened
 * from observed usage.
 */
export const TASK_DESCRIPTION_GUIDELINE_CHARS = 3000;
export const TASK_ACCEPTANCE_GUIDELINE_CHARS = 3000;

type TaskText = Pick<TaskContent, "title" | "description" | "acceptance">;

function taskContentJson({
  title,
  description,
  acceptance,
  paths,
}: TaskText & Pick<TaskContent, "paths">) {
  return JSON.stringify({ title, description, acceptance, paths });
}

export function taskContentBytes(
  content: TaskText & Pick<TaskContent, "paths">,
) {
  return Buffer.byteLength(taskContentJson(content));
}

export function taskContentTooLarge(
  content: TaskText & Pick<TaskContent, "paths">,
) {
  return taskContentBytes(content) > TASK_CONTENT_LIMIT_BYTES;
}

/** Registration evidence for the advisory sizes. */
export function taskSizeRecord(content: TaskText & Pick<TaskContent, "paths">) {
  const descriptionChars = content.description.length;
  const acceptanceChars = content.acceptance.reduce(
    (total, item) => total + item.length,
    0,
  );
  return {
    descriptionChars,
    acceptanceChars,
    bytes: taskContentBytes(content),
    ...((descriptionChars > TASK_DESCRIPTION_GUIDELINE_CHARS ||
      acceptanceChars > TASK_ACCEPTANCE_GUIDELINE_CHARS) && {
      overGuideline: true,
    }),
  };
}

/**
 * The host-framed Task fields the guest prepends to the Worker and Reviewer
 * prompts. JSON keeps every field on one line after the label, as the
 * argument form did.
 */
export function taskFieldsFile(
  content: TaskText & Pick<TaskContent, "paths">,
  goalPaths: readonly string[],
): Uint8Array {
  const { title, description, acceptance, paths } = content;
  return Buffer.from(
    "Task fields (layer 5, data):\n" +
      JSON.stringify({ title, description, acceptance, paths, goalPaths }),
  );
}
