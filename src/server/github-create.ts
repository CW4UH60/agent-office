// Making things from the boards: a new issue, and a new label in the repository. Both go through the
// same `gh` runner as the rest of github.ts, so a GitLab floor answers them too (gitlab-actions.ts).
import type { GhLabel } from '../shared/protocol.js';

type Run = (args: string[]) => Promise<string>;

/** Opens an issue. Resolves to its number and where it is. */
export async function createIssue(run: Run, title: string, body: string, labels: string[]): Promise<{ number: number; url: string }> {
  // -f sends each value as a plain string: no @file reading, no {owner} filling in.
  const fields = ['-f', `title=${title}`, ...(body ? ['-f', `body=${body}`] : []), ...labels.flatMap((l) => ['-f', `labels[]=${l}`])];
  const made = JSON.parse(await run(['api', '--method', 'POST', 'repos/{owner}/{repo}/issues', ...fields, '--jq', '{number, url: .html_url}']));
  const number = Number(made.number);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error("The issue was opened, but the answer didn't say its number");
  return { number, url: String(made.url ?? '') };
}

/** Makes a label. `color` is six hex digits, with or without the #. Resolves to the label as the repository has it. */
export async function createLabel(run: Run, name: string, color: string, description: string): Promise<GhLabel> {
  const fields = ['-f', `name=${name}`, '-f', `color=${color.replace(/^#/, '').toLowerCase()}`, ...(description ? ['-f', `description=${description}`] : [])];
  let made: any;
  try {
    made = JSON.parse(await run(['api', '--method', 'POST', 'repos/{owner}/{repo}/labels', ...fields, '--jq', '{name, color, description}']));
  } catch (err) {
    // GitHub's answer to a name that's taken is only "Validation Failed".
    if (/validation failed|already[_ ]exists|has already been taken/i.test((err as Error).message)) throw new Error(`There's already a label named “${name}”, or its name isn't one that can be used`);
    throw err;
  }
  return { name: String(made.name ?? name), color: `#${String(made.color ?? color).replace(/^#/, '')}`, description: made.description || undefined };
}
