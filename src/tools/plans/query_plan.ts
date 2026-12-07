import { z } from "zod";
import { TestRailClient } from "../../client/testrail.js";
import { ToolDefinition } from "../../types/custom.js";
import { PlanSchema, GetOnePlanSchema, GetManyPlansSchema } from "./types.js";
import { handleQuery } from "../../utils/query_handler.js";

const parameters = {
    payload: z.discriminatedUnion("action", [
        GetOnePlanSchema,
        GetManyPlansSchema,
    ]).describe("The payload containing the action ('one' or 'many') and corresponding parameters"),
};

export const queryPlanTool: ToolDefinition<typeof parameters, TestRailClient> = {
    name: "query_plan",
    mode: "read",
    description: "Retrieve a single test plan (with its entries and a flat list of its runs) or all test plans for a project in TestRail. Set payload.action to 'one' or 'many' to specify the operation. Runs that belong to a plan are not returned by query_run with action 'many'.",
    parameters,
    handler: async (args, client) => {
        return handleQuery(
            args.payload,
            async (p) => {
                const plan = PlanSchema.parse(await client.getPlan(p.plan_id));
                return {
                    plan,
                    runs: (plan.entries ?? []).flatMap(e => e.runs),
                };
            },
            async (p) => {
                const { project_id, action, ...filters } = p;
                const cleanFilters: Record<string, string> = {};
                for (const [key, value] of Object.entries(filters)) {
                    if (value !== undefined && value !== null) {
                        cleanFilters[key] = value.toString();
                    }
                }
                const plans = await client.getPlans(project_id, cleanFilters);
                return {
                    plans: plans.map(pl => PlanSchema.parse(pl)),
                };
            }
        );
    }
};
