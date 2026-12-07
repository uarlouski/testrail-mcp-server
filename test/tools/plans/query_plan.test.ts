import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { queryPlanTool } from '../../../src/tools/plans/query_plan.js';
import { TestRailClient } from '../../../src/client/testrail.js';
import { Plan } from '../../../src/tools/plans/types.js';

describe('query_plan tool', () => {
    let mockClient: jest.Mocked<TestRailClient>;
    let getPlanMock: jest.Mock<(planId: number) => Promise<Plan>>;
    let getPlansMock: jest.Mock<(projectId: number, filter?: Record<string, string>) => Promise<Plan[]>>;

    const makeRun = (id: number, planId: number) => ({
        id,
        name: `Run ${id}`,
        description: null,
        suite_id: 1,
        project_id: 1,
        is_completed: false,
        passed_count: 1,
        blocked_count: 0,
        untested_count: 2,
        retest_count: 0,
        failed_count: 0,
        url: `http://url/r/${id}`,
        plan_id: planId,
        config: 'Chrome',
        config_ids: [3],
    });

    const mockPlan: Plan = {
        id: 5,
        name: 'Plan 1',
        description: null,
        project_id: 1,
        milestone_id: null,
        is_completed: false,
        passed_count: 2,
        blocked_count: 0,
        untested_count: 4,
        retest_count: 0,
        failed_count: 0,
        url: 'http://url/p/5',
        entries: [
            { id: 'a', name: 'Entry A', suite_id: 1, runs: [makeRun(11, 5), makeRun(12, 5)] },
            { id: 'b', name: 'Entry B', suite_id: 2, runs: [makeRun(13, 5)] },
        ],
    };

    beforeEach(() => {
        getPlanMock = jest.fn<(planId: number) => Promise<Plan>>().mockResolvedValue(mockPlan);
        getPlansMock = jest.fn<(projectId: number, filter?: Record<string, string>) => Promise<Plan[]>>()
            .mockResolvedValue([{ ...mockPlan, entries: undefined }]);
        mockClient = { getPlan: getPlanMock, getPlans: getPlansMock } as unknown as jest.Mocked<TestRailClient>;
    });

    test('exports correct tool definition', () => {
        expect(queryPlanTool.name).toBe('query_plan');
        expect(queryPlanTool.mode).toBe('read');
        expect(queryPlanTool.parameters.payload).toBeDefined();
    });

    test('action "one" returns nested entries and a flat runs list', async () => {
        const result = await queryPlanTool.handler({ payload: { action: 'one', plan_id: 5 } }, mockClient);

        expect(mockClient.getPlan).toHaveBeenCalledWith(5);
        expect(mockClient.getPlans).not.toHaveBeenCalled();
        expect(result.plan.id).toBe(5);
        expect(result.plan.entries).toHaveLength(2);
        expect(result.runs.map((r: any) => r.id)).toEqual([11, 12, 13]);
        expect(result.runs[0].plan_id).toBe(5);
        expect(result.runs[0].config).toBe('Chrome');
    });

    test('action "one" returns an empty runs list when the plan has no entries', async () => {
        getPlanMock.mockResolvedValue({ ...mockPlan, entries: [] });

        const result = await queryPlanTool.handler({ payload: { action: 'one', plan_id: 5 } }, mockClient);

        expect(result.plan.entries).toEqual([]);
        expect(result.runs).toEqual([]);
    });

    test('action "one" returns an empty runs list when entries are missing or an entry has no runs', async () => {
        getPlanMock.mockResolvedValue({ ...mockPlan, entries: undefined });
        const missing = await queryPlanTool.handler({ payload: { action: 'one', plan_id: 5 } }, mockClient);
        expect(missing.runs).toEqual([]);

        getPlanMock.mockResolvedValue({ ...mockPlan, entries: [{ id: 'a', name: 'E' } as any] });
        const noRuns = await queryPlanTool.handler({ payload: { action: 'one', plan_id: 5 } }, mockClient);
        expect(noRuns.runs).toEqual([]);
    });

    test('action "many" lists plans without filters', async () => {
        const result = await queryPlanTool.handler({ payload: { action: 'many', project_id: 1 } }, mockClient);

        expect(mockClient.getPlans).toHaveBeenCalledWith(1, {});
        expect(mockClient.getPlan).not.toHaveBeenCalled();
        expect(result.plans).toHaveLength(1);
        expect(result.plans[0].id).toBe(5);
    });

    test('action "many" returns an empty list when the project has no plans', async () => {
        getPlansMock.mockResolvedValue([]);

        const result = await queryPlanTool.handler({ payload: { action: 'many', project_id: 1 } }, mockClient);

        expect(result.plans).toEqual([]);
    });

    test('action "many" passes filters as strings and drops null or undefined values', async () => {
        await queryPlanTool.handler({
            payload: {
                action: 'many',
                project_id: 1,
                created_after: 100,
                created_by: '1,2',
                is_completed: 0,
                milestone_id: null as any,
                limit: undefined,
            }
        }, mockClient);

        expect(mockClient.getPlans).toHaveBeenCalledWith(1, {
            created_after: '100',
            created_by: '1,2',
            is_completed: '0',
        });
    });
});
