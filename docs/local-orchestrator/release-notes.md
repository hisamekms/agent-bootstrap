# Local orchestrator release notes

## Unreleased

- Concierge `draft_goal` and `draft_task` publish the full content schema,
  and a rejected draft names the failing field and constraint without
  repeating the draft. The v2 on-demand Concierge can draft valid Goals
  without `request_planner`.
- The Workflow v2 Concierge uses an operator-only system prompt for Goal
  drafting, state explanations and Workplace hand-offs. Workflow v2 ignores
  `concierge.actions` with a startup notice and does not apply recovery
  grants recorded by earlier v1 sessions.
- Workflow v2 diagnoses eligible Task holds with a one-shot Investigator.
  Workplace shows the evidence and the Conductor's decision. Recovery can
  resume the Executor's WorkSession with feedback, retry the held stage,
  or replace a Planner-created Task within the Goal. Operator guidance appears
  before a follow-up diagnosis on limit holds.
- Investigator supports external Claude authentication through an explicit
  `secretEnv` grant and the shared one-shot containment self-test. Non-secret
  launches use the Investigator's own `egress.Investigator` policy.

- Workflow v2 Executors can checkpoint and ask a question with a single VM
  slot. The Goal's read-only Planner answers routine questions within the
  Task recovery budget. Workplace keeps human hand-offs across restarts and
  records Operator answers from Workplace or the `task-answer` TTY command.
- Task details show the wait target, start time, latest progress, next
  automatic event, and any question, answer or escalation reason.
- Workflow v2 Workplace starts Concierge when the Operator interacts with
  it. The VM stops after configurable idle time and resumes the conversation
  on the next interaction. Workflow v1 retains resident Concierge.
