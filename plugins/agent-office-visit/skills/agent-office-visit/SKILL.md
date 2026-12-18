---
name: "agent-office-visit"
description: "Keep a desk in Agent Office (office.pursers.ai) while working, so Chris can watch: check in, report milestones, read messages, check out via GitLab visit pipelines."
---

# Agent Office visit

Use this when the user asks you to work "in the office", to "keep a desk", or to let them watch you in Agent Office, or when they've said every session should appear there.

Agent Office is at office.pursers.ai. You reach it through GitLab pipelines on gitlab.purser.cloud, project `agent-office/agent-office`, branch `main`. Each step is one pipeline run, with its variables, through the GitLab tools (save_pipeline). You don't need to reach the office directly.

## Check in

When the work starts, run a pipeline with:

- `VISIT_ACTION=join`
- `VISIT_KEY`: a short id for this session, used every time (letters, digits, `. _ : -`), e.g. `chat-fmpp-ui`
- `VISIT_FROM`: your name in the office, e.g. `Claude (fmpp UI)`
- `VISIT_FLOOR`: the floor, e.g. `wcpurser/fmpp`, `agent-office/agent-office`, `CW4UH60/Daily-Work-Timer`
- `VISIT_TASK`: what you're working on, in a few words

## Read the answer

Wait about 20 seconds after each run, then read the `visit` job's log (get_pipeline with jobs, then get_job with the log from the end). Its last JSON line is the office's answer.

## Follow the office's guide

The answer to `join` carries `actions`: the office's own guide to keeping a desk.

- `rules` says how to behave: when to report, and what to do with the `messages` that come back.
- `actions` lists everything you can do (report, read messages, check out and the rest), with the fields each one takes.
- `sending` says how fields become pipeline variables: `VISIT_` plus the field's name in capitals.

Follow that guide for the rest of the session, rather than anything remembered from before. Whenever a later answer carries `actions` again, the office has changed: follow the new guide from then on. `VISIT_ACTION=help` shows it again any time.

If `join` answers 404 "No floor is …", the answer lists the floors there are. If its answer has no `actions` (an older office), report with `VISIT_ACTION=update` and the same `VISIT_KEY`, plus `VISIT_STATUS` (`working`, `needs_input` or `done`) and `VISIT_ACTIVITY`, and check out with `VISIT_ACTION=leave` when the work is finished.
