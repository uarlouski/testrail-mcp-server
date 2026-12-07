import { z } from "zod";
import { RunSchema } from "../runs/types.js";

export const PlanEntrySchema = z.object({
    id: z.string(),
    name: z.string(),
    suite_id: z.number().nullable().optional(),
    runs: z.array(RunSchema).optional().default([]),
});

export const PlanSchema = z.object({
    id: z.number(),
    name: z.string(),
    description: z.string().nullable(),
    project_id: z.number(),
    milestone_id: z.number().nullable(),
    is_completed: z.boolean(),
    passed_count: z.number(),
    blocked_count: z.number(),
    untested_count: z.number(),
    retest_count: z.number(),
    failed_count: z.number(),
    url: z.string(),
    entries: z.array(PlanEntrySchema).optional(),
});

export type Plan = z.infer<typeof PlanSchema>;

export const GetOnePlanSchema = z.object({
    action: z.literal("one").describe("Retrieve a single test plan by ID, including its entries and runs"),
    plan_id: z.number().int().describe("The ID of the test plan"),
});

export const GetManyPlansSchema = z.object({
    action: z.literal("many").describe("Retrieve all test plans for a project (entries are not included; use action 'one' for those)"),
    project_id: z.number().int().describe("The ID of the project"),
    created_after: z.number().int().optional().describe("Only return plans created after this UNIX timestamp"),
    created_before: z.number().int().optional().describe("Only return plans created before this UNIX timestamp"),
    created_by: z.string().optional().describe("Comma-separated list of creator user IDs to filter by"),
    is_completed: z.number().int().min(0).max(1).optional().describe("Filter by completion status (1 for completed, 0 for active)"),
    milestone_id: z.string().optional().describe("Comma-separated list of milestone IDs to filter by"),
    limit: z.number().int().positive().max(250).optional().describe("Page size used when requesting plans (max 250, the TestRail server cap)"),
});
