# Local orchestrator

Status: proposed (2026-11-23). See [ADR 0001](adr-0001-local-orchestrator.md).

Stage 1 evidence is recorded in the [Concierge PoC](front-poc.md) and the
[Concierge live runs](stage1-live.md).
The [Stage 2–3 live runs](stage23-live.md) cover Task decomposition,
execution, review, integration, and branch export.

| Stage | Content                                                                                                         |
| ----- | --------------------------------------------------------------------------------------------------------------- |
| 1     | Concierge (VM, vsock, read-only mount, session continuation), Planner, approval CLI, Goal and Task registration |
| 2     | Executor and Reviewer on the existing Worker and Reviewer paths, plus the distributed tests in D8               |
| 3     | Integration and the full end-to-end cycle. Start dagq-lite development on it.                                   |
| 4     | Researcher with public-internet policy, and replanning                                                          |

- Start an audited Concierge session in a VM with a read-only, host-refreshed base snapshot at `/repo/current` and Host API access over vsock, and resume it with `--continue`.
- From the Concierge, draft Goal and Task proposals for human review. The Planner starts automatically once the Goal is approved and its Goal dependencies are satisfied. Planner Tasks follow scope and delegation rules.
- Approve or reject eligible proposals from the workplace panel. With the operator CLI, confirm by typing the first 12 hex digits of the digest and list recorded audit events with `events`.
