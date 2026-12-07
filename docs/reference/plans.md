---
title: Test Plan Tools
description: TestRail MCP tool for reading test plans — query_plan returns one plan with its entries and runs, or a filtered list of plans for a project.
faq: true
---

# Test plan tools

A TestRail test plan is a container that groups several runs, for example one run per browser or environment configuration. The plan tools are read-only.

| Tool | Mode | Purpose |
| --- | --- | --- |
| [`query_plan`](#query-plan) | `read` | One plan by ID, or a filtered list of plans for a project |

## `query_plan`

Retrieves test plan information.

- **`action: "one"`** — fetch a single plan by `plan_id`. The response has two parts: `plan`, which includes the nested `entries` (each with its `runs`), and `runs`, a flat list of every run across all entries. A plan with no entries returns `entries: []` and `runs: []`.
- **`action: "many"`** — list plans for a `project_id`. Optional filters: `created_after` and `created_before` (UNIX timestamps), `created_by` and `milestone_id` (comma-separated IDs), `is_completed` (`1` for completed, `0` for active), and `limit`. Plans in a list do not include `entries`; call `action: "one"` for those.

Runs inside a plan carry `plan_id`, and, when the plan entry uses configurations, `config` and `config_ids`.

> [!NOTE]
> **`query_run` and plans.** `query_run` with `action: "many"` uses TestRail's `get_runs`, which omits runs that belong to a plan. To find those runs, use `query_plan` with `action: "one"` and read the `runs` list. `query_run` with `action: "one"` works for any run ID, including runs inside a plan.
