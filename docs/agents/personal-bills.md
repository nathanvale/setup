# Personal Bills

## Scope

- Use this workflow to understand, plan, pay, or confirm a personal or
  household bill, payment notice, billing renewal, billing account, or
  bill-payment portal.
- Treat related messages, calendar events, reminders, and bill-payment portal
  work as supporting steps. Route non-billing work directly to its owning
  skill.

## Orchestrate

1. Root owns intent, decomposition, route choice, verification, escalation,
   and acceptance.
2. Work solo by default. Delegate only one complete, bounded, fully specified
   unit to a fresh worker with no forked history; request an independent
   review after root verification when Nathan asks or scrutiny would
   materially reduce risk. Model and effort per role come from the harness's
   agent configuration.
3. Use one auxiliary at a time. Use more only when Nathan explicitly requests
   independent parallel reviews and their scopes do not overlap. Make delegated
   work substitute for root work.
4. Give each worker `OBJECTIVE`, `FILES AND OWNERSHIP`, `INTERFACES`,
   `CONSTRAINTS`, `VERIFICATION`, and `RETURN`. Name the exact owned files or
   data, preserve concurrent edits, and require commands plus actual evidence.
5. Give each reviewer the stated goal, accumulated change set, constraints, and
   root verification evidence. Require `ship`, `fix-first`, or `rethink`.
   Treat any correction as invalidating the verdict and use a fresh reviewer
   after re-verification.
6. Treat every agent report as a claim. Root inspects the changed state and
   reruns the completion proof before acceptance.

## Resolve Context

1. Start from the live bill, payment notice, billing correspondence, or
   bill-payment portal. Fetch it through the applicable owning skill, such as
   `gog` (its Gmail commands) for accessible Gmail or the native Harness browser in
   `$HOME/code/my-wiki/wiki/systems/browser-access.md` for a bill-payment portal.
2. Extract exact entity names and stable aliases or relationships, including
   the people, organization, property, owners corporation, manager, billing
   account label, and portal when relevant.
3. Search my-wiki first with the extracted terms, following
   `$HOME/code/my-wiki/AGENTS.md`. When it has no answer, search the vault
   resolved through `$HOME/.config/context/vault.md`, read-only, including
   Area, System, and Organization notes. Verify every indexed result against
   the live file and read only the strong matches needed for the bill.
4. Use durable context for relationships, responsibilities, history, and prior
   decisions. Use the live evidence as current truth for mutable amounts, due
   dates, payment status, terms, and portal state. Surface conflicts instead of
   silently copying either source.
5. Keep credentials, authentication-bearing URLs, full payment identifiers,
   and other secrets out of durable notes.

## Act

1. Route the requested work through the applicable owning skill, such as
   the native Harness browser (`$HOME/code/my-wiki/wiki/systems/browser-access.md`)
   for bill-payment portal work, `gog` for Gmail and calendar work, and
   `draft-message` or the applicable channel skill for messages. Follow that
   skill's procedure and approval rules.
2. Before a consequential action, identify the exact bill, payee, amount,
   payment method, and requested effect, then stop at the owning skill's
   approval checkpoint. A lookup, draft, reminder proposal, availability
   check, or proposed change does not authorize a payment, account creation or
   change, message send, calendar or reminder mutation, or portal submission.

## Finish

1. Complete advice after reporting the live source, matched durable context,
   current bill facts, conflicts, and next safe action.
2. Complete an action only when the owning skill's completion check verifies
   the live result. If identity, amount, due date, authority, or outcome remains
   ambiguous, report it and stop. Do not infer success or retry an unknown
   consequential result.
