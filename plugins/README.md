# Plugins

Claude plugins that belong with the office, kept here so a change to the office and to what its
agents are told about it go through the same review.

## agent-office-visit

The skill an agent (Claude in a chat, Claude Code anywhere) uses to keep a desk in the office. It
says only how to check in through a `visit` pipeline and how to read the answer. Everything else
(what each action does, which variables it takes, when to report, what to do with messages) is the
office's own guide, which the office sends with the answer to `join` and again to any visitor that
hasn't seen the latest one. That guide lives in [`src/server/visit-actions.ts`](../src/server/visit-actions.ts):
a new action or rule goes there, and every visitor follows it as soon as the office is deployed,
including the ones already checked in.

So the skill needs changing only when checking in itself changes: the project, the pipeline, or the
`join` variables. When it does, edit [`agent-office-visit/skills/agent-office-visit/SKILL.md`](agent-office-visit/skills/agent-office-visit/SKILL.md)
here, and once that's merged an organization admin uploads the `agent-office-visit` folder again in
claude.ai's organization plugin settings, which syncs it to everyone's sessions.
