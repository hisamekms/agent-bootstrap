# Local orchestrator release notes

## Unreleased

- Workflow v2 Executors can checkpoint and ask a question with a single VM
  slot. The Goal's read-only Planner answers routine questions within the
  Task recovery budget. Workplace keeps human hand-offs across restarts and
  records Operator answers from Workplace or the `task-answer` TTY command.
- Task details show the wait target, start time, latest progress, next
  automatic event, and any question, answer or escalation reason.
- Workflow v2 Workplace starts Concierge when the Operator interacts with
  it. The VM stops after configurable idle time and resumes the conversation
  on the next interaction. Workflow v1 retains resident Concierge.
