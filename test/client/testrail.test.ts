import { jest, describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { TestRailClient } from '../../src/client/testrail.js';
import { Case } from '../../src/tools/cases/types.js';
import { Section } from '../../src/tools/sections/types.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

describe('TestRailClient', () => {
    let client: TestRailClient;
    let fetchMock: any;

    beforeEach(() => {
        fetchMock = jest.spyOn(global, 'fetch');
        client = new TestRailClient('https://testrail.io/', 'user', 'apikey');
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('constructor cleans trailing slash from baseUrl', async () => {
        const mockData = { id: 1, title: 'Test Case', template_id: 1 };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockData
        });

        await client.getCase(1);

        expect(fetchMock).toHaveBeenCalledWith('https://testrail.io/index.php?/api/v2/get_case/1', expect.any(Object));
    });

    test('getCase returns data on success', async () => {
        const mockData = { id: 1, title: 'Test Case', template_id: 1 };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockData
        });

        const result = await client.getCase(1);
        expect(result).toEqual(mockData);
        expect(fetchMock).toHaveBeenCalledWith('https://testrail.io/index.php?/api/v2/get_case/1', expect.objectContaining({
            method: 'GET',
            headers: expect.objectContaining({
                'Authorization': expect.stringContaining('Basic'),
                'Content-Type': 'application/json'
            })
        }));
    });

    test('getCase throws formatted error on API error', async () => {
        const errorResponse = { error: 'Case not found' };
        fetchMock.mockResolvedValue({
            ok: false,
            status: 404,
            statusText: 'Not Found',
            text: async () => JSON.stringify(errorResponse),
            json: async () => errorResponse
        });

        await expect(client.getCase(999)).rejects.toThrow(
            'TestRail API Error: 404 Not Found - {"error":"Case not found"}'
        );
    });

    test('getCase throws error containing raw text when response is not JSON', async () => {
        fetchMock.mockResolvedValue({
            ok: false,
            status: 400,
            statusText: 'Bad Request',
            text: async () => 'Not JSON Content',
            json: async () => { throw new Error('Not JSON'); }
        });

        await expect(client.getCase(1)).rejects.toThrow(
            'TestRail API Error: 400 Bad Request - Not JSON Content'
        );
    });

    test('logs error for non-API errors', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => { });
        const delaySpy = jest.spyOn(client as any, 'delay').mockResolvedValue(undefined);
        const error = new Error('Network timeout');
        fetchMock.mockRejectedValue(error); // Mock rejecting continuously

        await expect(client.getCase(1)).rejects.toThrow('Network timeout');
        expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('[TestRailClient] Request Failed: GET /index.php?/api/v2/get_case/1 - Network timeout'));

        expect(fetchMock).toHaveBeenCalledTimes(4); // 1 initial + 3 retries
        consoleSpy.mockRestore();
        delaySpy.mockRestore();
    });

    test('aborts and fails when request exceeds timeoutMs without retrying', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => { });
        const timeoutClient = new TestRailClient('https://testrail.io', 'user', 'apikey', { timeoutMs: 25 });

        fetchMock.mockImplementation((_url: string, params: any) => new Promise((_, reject) => {
            params.signal?.addEventListener('abort', () => {
                reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
            });
        }));

        await expect(timeoutClient.getCase(1)).rejects.toThrow(
            'TestRail request timed out after 25ms: GET /index.php?/api/v2/get_case/1'
        );
        expect(consoleSpy).toHaveBeenCalledWith(
            expect.stringContaining('[TestRailClient] Request Failed: GET /index.php?/api/v2/get_case/1 - TestRail request timed out after 25ms: GET /index.php?/api/v2/get_case/1')
        );
        expect(fetchMock).toHaveBeenCalledTimes(1); // Timeouts must not be retried
        consoleSpy.mockRestore();
    });

    test('does not retry when fetch throws TimeoutError directly', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => { });
        const timeoutClient = new TestRailClient('https://testrail.io', 'user', 'apikey', { timeoutMs: 50 });

        const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        fetchMock.mockRejectedValue(timeoutErr);

        await expect(timeoutClient.getCase(1)).rejects.toThrow(
            'TestRail request timed out after 50ms: GET /index.php?/api/v2/get_case/1'
        );
        expect(fetchMock).toHaveBeenCalledTimes(1);
        consoleSpy.mockRestore();
    });

    test('retries on 429 Too Many Requests and finally succeeds', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => { });
        const delaySpy = jest.spyOn(client as any, 'delay').mockResolvedValue(undefined);
        const mockCase = { id: 1, title: 'Case 1' };

        fetchMock
            .mockResolvedValueOnce({
                ok: false,
                status: 429,
                statusText: 'Too Many Requests',
                headers: { get: () => null } // No Retry-After
            } as any)
            .mockResolvedValueOnce({
                ok: false,
                status: 500,
                statusText: 'Internal Server Error',
                headers: { get: () => null }
            } as any)
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                headers: { get: () => null },
                json: async () => mockCase
            } as any);

        const result = await client.getCase(1);

        expect(result).toEqual(mockCase);
        expect(fetchMock).toHaveBeenCalledTimes(3);
        consoleSpy.mockRestore();
        delaySpy.mockRestore();
    });

    test('respects Retry-After header on 429', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => { });
        const delaySpy = jest.spyOn(client as any, 'delay').mockResolvedValue(undefined);
        const mockCase = { id: 1, title: 'Case 1' };

        fetchMock
            .mockResolvedValueOnce({
                ok: false,
                status: 429,
                statusText: 'Too Many Requests',
                headers: { get: (name: string) => name === 'Retry-After' ? '1' : null }
            } as any)
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                headers: { get: () => null },
                json: async () => mockCase
            } as any);

        const result = await client.getCase(1);

        expect(result).toEqual(mockCase);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(delaySpy).toHaveBeenCalledWith(1000); // 1 second translated to ms
        consoleSpy.mockRestore();
        delaySpy.mockRestore();
    });

    test('throws error after max retries exceeded', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => { });
        const delaySpy = jest.spyOn(client as any, 'delay').mockResolvedValue(undefined);

        fetchMock.mockResolvedValue({
            ok: false,
            status: 502,
            statusText: 'Bad Gateway',
            headers: { get: () => null },
            text: async () => 'Gateway Error'
        } as any);

        await expect(client.getCase(1)).rejects.toThrow('TestRail API Error: 502 Bad Gateway - Gateway Error');

        expect(fetchMock).toHaveBeenCalledTimes(4); // 1 initial + 3 retries
        consoleSpy.mockRestore();
        delaySpy.mockRestore();
    });

    test('delay actually waits for specified ms', async () => {
        const start = Date.now();
        await (client as any).delay(10);
        const end = Date.now();
        expect(end - start).toBeGreaterThanOrEqual(9); // Account for JS timer slop
    });

    test('getCases returns cases without pagination', async () => {
        const mockCases = [{ id: 1, title: 'Case 1' }, { id: 2, title: 'Case 2' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ cases: mockCases, _links: { next: null } })
        });

        const result = await client.getCases(1);
        expect(result).toEqual(mockCases);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_cases/1&limit=250',
            expect.objectContaining({ method: 'GET' })
        );
    });

    test('getCases handles response with undefined _links', async () => {
        const mockCases = [{ id: 1, title: 'Case 1' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ cases: mockCases })
        });

        const result = await client.getCases(1);
        expect(result).toEqual(mockCases);
    });

    test('getCases handles pagination', async () => {
        const page1Cases = [{ id: 1, title: 'Case 1' }];
        const page2Cases = [{ id: 2, title: 'Case 2' }];

        fetchMock
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ cases: page1Cases, _links: { next: '/api/v2/get_cases/1&offset=1' } })
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ cases: page2Cases, _links: { next: null } })
            });

        const result = await client.getCases(1);
        expect(result).toEqual([...page1Cases, ...page2Cases]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_cases/1&limit=250',
            expect.any(Object)
        );
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_cases/1&offset=1&limit=250',
            expect.any(Object)
        );
    });

    test('getCases with sectionId adds section filter', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ cases: [], _links: { next: null } })
        });

        await client.getCases(1, 5);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_cases/1&section_id=5&limit=250',
            expect.any(Object)
        );
    });

    test('getCases with filter adds query params', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ cases: [], _links: { next: null } })
        });

        await client.getCases(1, undefined, { type_id: '1', priority_id: '2' });
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_cases/1&type_id=1&priority_id=2&limit=250',
            expect.any(Object)
        );
    });

    test('getCaseHistory returns history array from paginated response', async () => {
        const mockHistory = [
            { id: 101, case_id: 1, user_id: 2, created_on: 1600000000, type_id: 1, changes: [] },
            { id: 102, case_id: 1, user_id: 2, created_on: 1600001000, type_id: 1, changes: [{ field: 'title', old_value: 'A', new_value: 'B' }] }
        ];
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
                offset: 0,
                limit: 250,
                size: 2,
                _links: { next: null, prev: null },
                history: mockHistory
            })
        });

        const result = await client.getCaseHistory(1);
        expect(result).toEqual(mockHistory);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_history_for_case/1&limit=250',
            expect.any(Object)
        );
    });

    test('getCaseHistory handles multi-page pagination', async () => {
        const page1History = [{ id: 101, case_id: 1 }];
        const page2History = [{ id: 102, case_id: 1 }];

        fetchMock
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                statusText: 'OK',
                json: async () => ({
                    history: page1History,
                    _links: { next: '/api/v2/get_history_for_case/1&offset=250' }
                })
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                statusText: 'OK',
                json: async () => ({
                    history: page2History,
                    _links: { next: null }
                })
            });

        const result = await client.getCaseHistory(1);
        expect(result).toEqual([...page1History, ...page2History]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('getSection returns data on success', async () => {
        const mockData = {
            id: 1,
            name: 'Section 1',
            description: null,
            parent_id: null,
            depth: 0,
            display_order: 1,
            suite_id: 1
        };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockData
        });

        const result = await client.getSection(1);
        expect(result).toEqual(mockData);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_section/1',
            expect.any(Object)
        );
    });

    test('getSection caches result per section', async () => {
        const mockData1 = { id: 1, name: 'Section 1' };
        const mockData2 = { id: 2, name: 'Section 2' };
        fetchMock
            .mockResolvedValueOnce({
                ok: true,
                json: async () => mockData1
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => mockData2
            });

        await client.getSection(1);
        await client.getSection(1);
        await client.getSection(2);

        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('getApiVersion returns the TestRail build', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({ version: '10.9.0.1032' }),
        });

        const result = await client.getApiVersion();

        expect(result).toBe('10.9.0.1032');
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_version',
            expect.objectContaining({ method: 'GET' }),
        );
    });

    test('getApiVersion returns undefined on 404 without logging an error', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => { });
        fetchMock.mockResolvedValue({
            ok: false,
            status: 404,
            statusText: 'Not Found',
            text: async () => 'Not Found',
        });

        await expect(client.getApiVersion()).resolves.toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('Error Details'));
        consoleSpy.mockRestore();
    });

    test('getApiVersion returns undefined when the payload has no version string', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({}),
        });

        await expect(client.getApiVersion()).resolves.toBeUndefined();
    });

    test('getApiVersion does not retry a failed request', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => { });
        fetchMock.mockRejectedValue(new Error('Network down'));

        await expect(client.getApiVersion()).rejects.toThrow('Network down');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        consoleSpy.mockRestore();
    });

    test('getPriorities returns data on success', async () => {
        const mockData = [{
            id: 1,
            is_default: true,
            name: 'Low',
            priority: 1,
            short_name: 'Low'
        }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockData
        });

        const result = await client.getPriorities();
        expect(result).toEqual(mockData);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_priorities',
            expect.any(Object)
        );
    });

    test('getPriorities caches result', async () => {
        const mockData = [{ id: 1, name: 'Low' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockData
        });

        await client.getPriorities();
        await client.getPriorities();

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('getCaseTypes returns data on success', async () => {
        const mockData = [{
            id: 1,
            is_default: true,
            name: 'Automated'
        }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockData
        });

        const result = await client.getCaseTypes();
        expect(result).toEqual(mockData);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_case_types',
            expect.any(Object)
        );
    });

    test('getCaseFields returns data on success', async () => {
        const mockData = [{
            id: 1,
            name: 'custom_field',
            system_name: 'custom_field',
            label: 'Custom Field',
            type_id: 1
        }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockData
        });

        const result = await client.getCaseFields();
        expect(result).toEqual(mockData);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_case_fields',
            expect.any(Object)
        );
    });

    test('getCaseFields caches result', async () => {
        const mockData = [{ id: 1, name: 'field' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockData
        });

        await client.getCaseFields();
        await client.getCaseFields();

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('getTemplates returns data on success', async () => {
        const mockData = [{ id: 1, name: 'Test Template', is_default: true }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockData
        });

        const result = await client.getTemplates(1);
        expect(result).toEqual(mockData);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_templates/1',
            expect.any(Object)
        );
    });

    test('getTemplates caches result per project', async () => {
        const mockData1 = [{ id: 1, name: 'Template 1' }];
        const mockData2 = [{ id: 2, name: 'Template 2' }];
        fetchMock
            .mockResolvedValueOnce({
                ok: true,
                json: async () => mockData1
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => mockData2
            });

        await client.getTemplates(1);
        await client.getTemplates(1);
        await client.getTemplates(2);

        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('updateCase sends POST request', async () => {
        const mockData = { id: 1, title: 'Updated Case' };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockData
        });

        const result = await client.updateCase(1, { title: 'Updated Case' });
        expect(result).toEqual(mockData);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/update_case/1',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ title: 'Updated Case' })
            })
        );
    });

    test('updateCases uses passed suiteId', async () => {
        const mockUpdated = [{ id: 1, title: 'Updated' }, { id: 2, title: 'Updated' }];

        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ updated_cases: mockUpdated })
        });

        const result = await client.updateCases(10, [1, 2], { title: 'Updated' });
        expect(result).toEqual(mockUpdated);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/update_cases/10',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ case_ids: [1, 2], title: 'Updated' })
            })
        );
    });

    test('createCase sends POST request', async () => {
        const mockData = { id: 1, title: 'New Case' };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockData
        });

        const result = await client.addCase(5, { title: 'New Case' });
        expect(result).toEqual(mockData);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/add_case/5',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ title: 'New Case' })
            })
        );
    });

    test('getSections returns sections array', async () => {
        const mockSections = [{ id: 1, name: 'Section 1' }, { id: 2, name: 'Section 2' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ sections: mockSections })
        });

        const result = await client.getSections(1);
        expect(result).toEqual(mockSections);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_sections/1&limit=250',
            expect.any(Object)
        );
    });

    test('getSections handles pagination', async () => {
        const page1Sections = [{ id: 1, name: 'Section 1' }];
        const page2Sections = [{ id: 2, name: 'Section 2' }];

        fetchMock
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ sections: page1Sections, _links: { next: '/api/v2/get_sections/1&offset=1' } })
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ sections: page2Sections, _links: { next: null } })
            });

        const result = await client.getSections(1);
        expect(result).toEqual([...page1Sections, ...page2Sections]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_sections/1&limit=250',
            expect.any(Object)
        );
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_sections/1&offset=1&limit=250',
            expect.any(Object)
        );
    });

    test('getProjects returns projects array', async () => {
        const mockProjects = [{ id: 1, name: 'Project 1' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ projects: mockProjects, _links: { next: null } })
        });

        const result = await client.getProjects();
        expect(result).toEqual(mockProjects);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_projects&limit=250',
            expect.any(Object)
        );
    });

    test('getProjects caches result', async () => {
        const mockProjects = [{ id: 1, name: 'Project 1' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ projects: mockProjects, _links: { next: null } })
        });

        await client.getProjects();
        await client.getProjects();

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['getPriorities', (c: TestRailClient) => c.getPriorities()],
        ['getCaseTypes', (c: TestRailClient) => c.getCaseTypes()],
        ['getCaseFields', (c: TestRailClient) => c.getCaseFields()],
        ['getStatuses', (c: TestRailClient) => c.getStatuses()],
        ['getProjects', (c: TestRailClient) => c.getProjects()],
    ])('%s issues a new request after a failed lookup', async (_name, call) => {
        fetchMock
            .mockResolvedValueOnce({
                ok: false,
                status: 401,
                statusText: 'Unauthorized',
                text: async () => 'bad credentials',
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => (
                    _name === 'getProjects'
                        ? { projects: [{ id: 1, name: 'Project 1' }], _links: { next: null } }
                        : [{ id: 1, name: 'Recovered' }]
                ),
            });

        await expect(call(client)).rejects.toThrow('TestRail API Error: 401 Unauthorized');
        await expect(call(client)).resolves.toEqual(
            _name === 'getProjects'
                ? [{ id: 1, name: 'Project 1' }]
                : [{ id: 1, name: 'Recovered' }]
        );
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('in-flight memoized lookups share one request and retry after it rejects', async () => {
        let resolveFetch: (value: unknown) => void = () => {};
        const pending = new Promise((resolve) => {
            resolveFetch = resolve;
        });
        fetchMock.mockReturnValueOnce(pending);

        const first = client.getPriorities();
        const second = client.getPriorities();
        expect(fetchMock).toHaveBeenCalledTimes(1);

        resolveFetch({
            ok: false,
            status: 401,
            statusText: 'Unauthorized',
            text: async () => 'bad credentials',
        });

        await expect(first).rejects.toThrow('TestRail API Error: 401 Unauthorized');
        await expect(second).rejects.toThrow('TestRail API Error: 401 Unauthorized');

        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => [{ id: 1, name: 'Low' }],
        });
        await expect(client.getPriorities()).resolves.toEqual([{ id: 1, name: 'Low' }]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('getSection drops a rejected lookup without evicting other sections', async () => {
        const kept = { id: 2, name: 'Kept' };
        fetchMock
            .mockResolvedValueOnce({
                ok: false,
                status: 404,
                statusText: 'Not Found',
                text: async () => 'missing',
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => kept,
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ id: 1, name: 'Recovered' }),
            });

        await expect(client.getSection(1)).rejects.toThrow('TestRail API Error: 404 Not Found');
        await expect(client.getSection(2)).resolves.toEqual(kept);
        await expect(client.getSection(2)).resolves.toEqual(kept);
        await expect(client.getSection(1)).resolves.toEqual({ id: 1, name: 'Recovered' });
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    test('getTemplates drops a rejected lookup without evicting other projects', async () => {
        const kept = [{ id: 2, name: 'Template 2' }];
        fetchMock
            .mockResolvedValueOnce({
                ok: false,
                status: 404,
                statusText: 'Not Found',
                text: async () => 'missing',
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => kept,
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => [{ id: 1, name: 'Template 1' }],
            });

        await expect(client.getTemplates(1)).rejects.toThrow('TestRail API Error: 404 Not Found');
        await expect(client.getTemplates(2)).resolves.toEqual(kept);
        await expect(client.getTemplates(2)).resolves.toEqual(kept);
        await expect(client.getTemplates(1)).resolves.toEqual([{ id: 1, name: 'Template 1' }]);
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    test('getLabels returns labels array', async () => {
        const mockLabels = [{ id: 1, name: 'Label 1', created_by: 1, created_on: 1700000000 }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ labels: mockLabels })
        });

        const result = await client.getLabels(1);
        expect(result).toEqual(mockLabels);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_labels/1&limit=250',
            expect.any(Object)
        );
    });

    test('postRequest throws formatted error on API error', async () => {
        const errorResponse = { error: 'Invalid field' };
        fetchMock.mockResolvedValue({
            ok: false,
            status: 400,
            statusText: 'Bad Request',
            text: async () => JSON.stringify(errorResponse),
            json: async () => errorResponse
        });

        await expect(client.updateCase(1, {})).rejects.toThrow(
            'TestRail API Error: 400 Bad Request - {"error":"Invalid field"}'
        );
    });

    test('addRun posts fields directly', async () => {
        const mockRun = { id: 1, name: 'New Run' };

        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockRun
        });

        const result = await client.addRun(1, { name: 'New Run', suite_id: 20 });

        expect(result).toEqual(mockRun);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/add_run/1',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ name: 'New Run', suite_id: 20 })
            })
        );
    });

    test('handles pagination where dataKey array is missing', async () => {
        const projectId = 1;
        const mockFirstPage = {
            // Notice: no 'cases' array here
            _links: {
                next: `/api/v2/get_cases/${projectId}&limit=250&offset=250`
            }
        };
        const mockSecondPage = {
            cases: [{ id: 1, title: 'Case 1' }],
            _links: {
                next: null
            }
        };

        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => mockFirstPage
        } as any);

        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => mockSecondPage
        } as any);

        const cases = await client.getCases(projectId);

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(cases).toEqual(mockSecondPage.cases);
    });

    test('getTests handles pagination', async () => {
        fetchMock
            .mockImplementationOnce(() => Promise.resolve({
                ok: true,
                json: () => Promise.resolve({
                    tests: [{ id: 1, case_id: 1, status_id: 1, title: 'Test 1', run_id: 1 }],
                    _links: { next: '/api/v2/get_tests/1&offset=1' }
                }),
            } as Response))
            .mockImplementationOnce(() => Promise.resolve({
                ok: true,
                json: () => Promise.resolve({
                    tests: [{ id: 2, case_id: 2, status_id: 1, title: 'Test 2', run_id: 1 }],
                    _links: { next: null }
                }),
            } as Response));

        const tests = await client.getTests(1);
        expect(tests).toHaveLength(2);
        expect(tests[0].id).toBe(1);
        expect(tests[1].id).toBe(2);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('getTests with status_id adds filter', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({
                tests: [],
                _links: { next: null }
            })
        } as Response);

        await client.getTests(1, [1, 5]);

        expect(fetchMock).toHaveBeenCalledWith(
            expect.stringContaining('/get_tests/1&status_id=1,5'),
            expect.any(Object)
        );
    });

    test('getTest fetches single test by test_id', async () => {
        const mockTest = { id: 10, case_id: 1, status_id: 1, title: 'Test 10', run_id: 1, assignedto_id: 5 };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockTest,
        } as Response);

        const testResult = await client.getTest(10);
        expect(testResult).toEqual(mockTest);
        expect(fetchMock).toHaveBeenCalledWith(
            expect.stringContaining('/get_test/10'),
            expect.any(Object)
        );
    });

    test('getStatuses caches result', async () => {
        const mockStatuses = [{ id: 1, name: 'passed', label: 'Passed' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockStatuses
        });

        await client.getStatuses();
        await client.getStatuses();

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('addResults posts results array', async () => {
        const mockResults = [
            { id: 1, test_id: 100, status_id: 1, comment: 'Passed', defects: null },
            { id: 2, test_id: 101, status_id: 5, comment: 'Failed', defects: 'BUG-123' }
        ];

        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockResults
        });

        const results = await client.addResults(50, [
            { test_id: 100, status_id: 1, comment: 'Passed' },
            { test_id: 101, status_id: 5, comment: 'Failed', defects: 'BUG-123' }
        ]);

        expect(results).toEqual(mockResults);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/add_results/50',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({
                    results: [
                        { test_id: 100, status_id: 1, comment: 'Passed' },
                        { test_id: 101, status_id: 5, comment: 'Failed', defects: 'BUG-123' }
                    ]
                })
            })
        );
    });

    test('addResultsForCases posts results array', async () => {
        const mockResults = [
            { id: 1, test_id: 100, status_id: 1, comment: 'Passed', defects: null }
        ];

        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => mockResults
        });

        const results = await client.addResultsForCases(50, [
            { case_id: 100, status_id: 1, comment: 'Passed' }
        ]);

        expect(results).toEqual(mockResults);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/add_results_for_cases/50',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({
                    results: [
                        { case_id: 100, status_id: 1, comment: 'Passed' }
                    ]
                })
            })
        );
    });

    test('addAttachment uploads file for run using FormData', async () => {
        const mockAttachment = { attachment_id: 443 };
        const mockFileBuffer = Buffer.from('file content');

        jest.spyOn(fs.promises, 'readFile').mockResolvedValue(mockFileBuffer);

        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockAttachment
        });

        const result = await client.addAttachment('run', 100, '/path/to/file.txt', 'file.txt');

        expect(result).toEqual(mockAttachment);
        expect(fs.promises.readFile).toHaveBeenCalledWith('/path/to/file.txt');
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/add_attachment_to_run/100',
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({
                    'Authorization': expect.stringContaining('Basic')
                }),
                body: expect.any(FormData)
            })
        );
    });

    test('getCasesRecursively fetches cases from section and all subsections', async () => {
        // Mock Section Tree:
        // Section 1 (Root target)
        // ├── Section 2
        // │   └── Section 3
        // └── Section 4
        // Section 5 (Outside target)

        const mockSections: Section[] = [
            { id: 1, name: 'Root', parent_id: null, suite_id: 1, description: '' },
            { id: 2, name: 'Child 1', parent_id: 1, suite_id: 1, description: '' },
            { id: 3, name: 'Grandchild', parent_id: 2, suite_id: 1, description: '' },
            { id: 4, name: 'Child 2', parent_id: 1, suite_id: 1, description: '' },
            { id: 5, name: 'Other', parent_id: null, suite_id: 1, description: '' },
        ];

        // Mock Cases
        const casesSection1: Case[] = [{ id: 101, title: 'Case S1', section_id: 1, suite_id: 1 } as Case];
        const casesSection2: Case[] = [{ id: 102, title: 'Case S2', section_id: 2, suite_id: 1 } as Case];
        const casesSection3: Case[] = [{ id: 103, title: 'Case S3', section_id: 3, suite_id: 1 } as Case];
        const casesSection4: Case[] = [];
        const casesSection5: Case[] = [{ id: 105, title: 'Case S5', section_id: 5, suite_id: 1 } as Case];

        // Setup Mocks
        // 1. getSections call
        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ sections: mockSections })
        });

        // 2. getCases calls (order might vary depending on Promise.all implementation, so we match by URL)
        fetchMock.mockImplementation((url: string) => {
            if (url.includes('/get_sections/1')) { // fallback if calls happen differently
                return Promise.resolve({
                    ok: true,
                    json: async () => ({ sections: mockSections })
                });
            }
            if (url.includes('section_id=1')) return Promise.resolve({ ok: true, json: async () => ({ cases: casesSection1, _links: {} }) });
            if (url.includes('section_id=2')) return Promise.resolve({ ok: true, json: async () => ({ cases: casesSection2, _links: {} }) });
            if (url.includes('section_id=3')) return Promise.resolve({ ok: true, json: async () => ({ cases: casesSection3, _links: {} }) });
            if (url.includes('section_id=4')) return Promise.resolve({ ok: true, json: async () => ({ cases: casesSection4, _links: {} }) });

            return Promise.reject(new Error(`Unexpected URL: ${url}`));
        });

        const result = await client.getCasesRecursively(1, 1);

        // Check if we got cases from sections 1, 2, 3, 4
        const resultIds = result.map(c => c.id).sort();
        expect(resultIds).toEqual([101, 102, 103]);

        // Check that Section 5 was NOT fetched
        expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('section_id=5'), expect.anything());
    });

    test('getCasesRecursively passes filter to getCases', async () => {
        const mockSections: Section[] = [
            { id: 1, name: 'Root', parent_id: null, suite_id: 1, description: '' },
            { id: 2, name: 'Child', parent_id: 1, suite_id: 1, description: '' },
        ];

        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ sections: mockSections })
        });

        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ cases: [], _links: {} })
        });

        await client.getCasesRecursively(1, 1, { priority_id: '1' });

        expect(fetchMock).toHaveBeenCalledWith(
            expect.stringContaining('section_id=1&priority_id=1'),
            expect.anything()
        );
        expect(fetchMock).toHaveBeenCalledWith(
            expect.stringContaining('section_id=2&priority_id=1'),
            expect.anything()
        );
    });

    test('getSharedSteps returns steps array with options', async () => {
        const mockSteps = [{ id: 1, title: 'Step 1' }];
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({ shared_steps: mockSteps })
        });

        const result = await client.getSharedSteps(1, { refs: 'R1' });
        expect(result).toEqual(mockSteps);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_shared_steps/1&refs=R1&limit=250',
            expect.any(Object)
        );
    });

    test('getSharedStep returns data on success', async () => {
        const mockData = { id: 1, title: 'Step 1' };
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => mockData
        });

        const result = await client.getSharedStep(1);
        expect(result).toEqual(mockData);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_shared_step/1',
            expect.any(Object)
        );
    });

    test('getSharedStepHistory returns history array', async () => {
        const mockHistory = [{ id: 1, title: 'Step 1 v1' }];
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => mockHistory
        });

        const result = await client.getSharedStepHistory(1);
        expect(result).toEqual(mockHistory);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_shared_step_history/1',
            expect.any(Object)
        );
    });

    test('addSharedStep sends POST request', async () => {
        const mockData = { id: 1, title: 'New Step' };
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => mockData
        });

        const result = await client.addSharedStep(5, { title: 'New Step' });
        expect(result).toEqual(mockData);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/add_shared_step/5',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ title: 'New Step' })
            })
        );
    });

    test('updateSharedStep sends POST request', async () => {
        const mockData = { id: 1, title: 'Updated' };
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => mockData
        });

        const result = await client.updateSharedStep(1, { title: 'Updated' });
        expect(result).toEqual(mockData);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/update_shared_step/1',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ title: 'Updated' })
            })
        );
    });

    test('deleteSharedStep sends POST request', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({}),
            text: async () => ''
        });

        await client.deleteSharedStep(1);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/delete_shared_step/1',
            expect.objectContaining({ method: 'POST' })
        );
    });

    test('getCasesRecursively excludes sections by name', async () => {
        // Mock Section Tree:
        // Section 1 (Root)
        // ├── Section 2 (To keep)
        // ├── Section 3 (To exclude)
        // │    └── Section 4 (Should be excluded via parent)
        // └── Section 5 (To keep)

        const mockSections: Section[] = [
            { id: 1, name: 'Root', parent_id: null, suite_id: 1, description: '' },
            { id: 2, name: 'Keep 1', parent_id: 1, suite_id: 1, description: '' },
            { id: 3, name: 'Exclude Me', parent_id: 1, suite_id: 1, description: '' },
            { id: 4, name: 'Child of Excluded', parent_id: 3, suite_id: 1, description: '' },
            { id: 5, name: 'Keep 2', parent_id: 1, suite_id: 1, description: '' },
        ];

        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ sections: mockSections })
        });

        // Mock empty cases for simplicity, we just want to verify calls
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ cases: [], _links: {} })
        });

        await client.getCasesRecursively(1, 1, undefined, ['Exclude Me']);

        // Should fetch for Root (1), Keep 1 (2), Keep 2 (5)
        expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('section_id=1'), expect.anything());
        expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('section_id=2'), expect.anything());
        expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('section_id=5'), expect.anything());

        // Should NOT fetch for Exclude Me (3) or Child of Excluded (4)
        expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('section_id=3'), expect.anything());
        expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('section_id=4'), expect.anything());
    });

    test('getUsers returns global users and filters active-only', async () => {
        const mockUsersResponse = {
            users: [
                { id: 1, name: 'Alice Cooper', email: 'alice@rock.com', is_active: 1 },
                { id: 2, name: 'Bob Dylan', email: 'bob@folk.com', is_active: true },
                { id: 3, name: 'Inactive User', email: 'inactive@inactive.com', is_active: 0 },
                { id: 4, name: 'Inactive User 2', email: 'inactive2@inactive.com', is_active: false }
            ],
            _links: { next: null }
        };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockUsersResponse
        });

        const result = await client.getUsers();
        expect(result).toHaveLength(2);
        expect(result[0].id).toBe(1);
        expect(result[1].id).toBe(2);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_users&limit=250',
            expect.any(Object)
        );
    });

    test('getUsers with project_id returns project users with pagination', async () => {
        const mockUsersPage1 = {
            users: [{ id: 2, name: 'Bob Dylan', email: 'bob@folk.com', is_active: true }],
            _links: { next: '/api/v2/get_users/5&offset=1' }
        };
        const mockUsersPage2 = {
            users: [{ id: 4, name: 'Johnny Cash', email: 'johnny@country.com', is_active: true }],
            _links: { next: null }
        };

        fetchMock
            .mockResolvedValueOnce({
                ok: true,
                json: async () => mockUsersPage1
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => mockUsersPage2
            });

        const result = await client.getUsers(5);
        expect(result).toHaveLength(2);
        expect(result[0].id).toBe(2);
        expect(result[1].id).toBe(4);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_users/5&limit=250',
            expect.any(Object)
        );
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_users/5&offset=1&limit=250',
            expect.any(Object)
        );
    });

    test('updateRun posts fields to update run', async () => {
        const mockRun = { id: 1, name: 'Updated Run' };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockRun
        });

        const result = await client.updateRun(1, { name: 'Updated Run' });

        expect(result).toEqual(mockRun);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/update_run/1',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ name: 'Updated Run' })
            })
        );
    });

    test('addSection posts section details', async () => {
        const mockSection = { id: 1, name: 'New Section' };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockSection
        });

        const result = await client.addSection(10, { name: 'New Section' });

        expect(result).toEqual(mockSection);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/add_section/10',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ name: 'New Section' })
            })
        );
    });

    test('updateSection posts updated section details', async () => {
        const mockSection = { id: 1, name: 'Updated Section' };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockSection
        });

        const result = await client.updateSection(1, { name: 'Updated Section' });

        expect(result).toEqual(mockSection);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/update_section/1',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ name: 'Updated Section' })
            })
        );
    });

    test('getProject retrieves project details', async () => {
        const mockProject = { id: 10, name: 'Project X' };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockProject
        });

        const result = await client.getProject(10);

        expect(result).toEqual(mockProject);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_project/10',
            expect.objectContaining({
                method: 'GET'
            })
        );
    });

    test('getSuite retrieves suite details', async () => {
        const mockSuite = { id: 5, name: 'Suite S', project_id: 1, url: 'http://url/5' };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockSuite
        });

        const result = await client.getSuite(5);

        expect(result).toEqual(mockSuite);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_suite/5',
            expect.objectContaining({ method: 'GET' })
        );
    });

    test('getSuites returns suites array', async () => {
        const mockSuites = [{ id: 5, name: 'Suite S', project_id: 1, url: 'http://url/5' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ suites: mockSuites })
        });

        const result = await client.getSuites(1);

        expect(result).toEqual(mockSuites);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_suites/1&limit=250',
            expect.any(Object)
        );
    });

    test('getRun retrieves run details', async () => {
        const mockRun = { id: 2, name: 'Run R', project_id: 1 };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockRun
        });

        const result = await client.getRun(2);

        expect(result).toEqual(mockRun);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_run/2',
            expect.objectContaining({ method: 'GET' })
        );
    });

    test('getRuns returns runs array with filters', async () => {
        const mockRuns = [{ id: 2, name: 'Run R', project_id: 1 }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ runs: mockRuns })
        });

        const result = await client.getRuns(1, { suite_id: '5' });

        expect(result).toEqual(mockRuns);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_runs/1&suite_id=5&limit=250',
            expect.any(Object)
        );
    });

    test('getPlan retrieves plan details with entries', async () => {
        const mockPlan = { id: 7, name: 'Plan P', project_id: 1, entries: [{ id: 'e1', runs: [{ id: 2 }] }] };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockPlan
        });

        const result = await client.getPlan(7);

        expect(result).toEqual(mockPlan);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_plan/7',
            expect.objectContaining({ method: 'GET' })
        );
    });

    test('getPlans returns plans array with filters', async () => {
        const mockPlans = [{ id: 7, name: 'Plan P', project_id: 1 }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ plans: mockPlans, _links: { next: null } })
        });

        const result = await client.getPlans(1, { is_completed: '0' });

        expect(result).toEqual(mockPlans);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_plans/1&is_completed=0&limit=250',
            expect.any(Object)
        );
    });

    test('getPlans without filter returns an empty array for an empty page', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ plans: [], _links: { next: null } })
        });

        const result = await client.getPlans(1);

        expect(result).toEqual([]);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_plans/1&limit=250',
            expect.any(Object)
        );
    });

    test('getResults returns results array', async () => {
        const mockResults = [{ id: 10, test_id: 2 }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ results: mockResults })
        });

        const result = await client.getResults(2);

        expect(result).toEqual(mockResults);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_results/2&limit=250',
            expect.any(Object)
        );
    });

    test('getConfigs returns configuration groups', async () => {
        const mockConfigs = [{ id: 1, name: 'Group 1', project_id: 1, configs: [] }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockConfigs
        });

        const result = await client.getConfigs(1);

        expect(result).toEqual(mockConfigs);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_configs/1',
            expect.objectContaining({ method: 'GET' })
        );
    });

    test('getSections with suiteId appends suite_id to URL', async () => {
        const mockSections = [{ id: 1, name: 'Section 1' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ sections: mockSections })
        });

        const result = await client.getSections(1, 10);
        expect(result).toEqual(mockSections);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_sections/1&suite_id=10&limit=250',
            expect.any(Object)
        );
    });

    test('getCases with suite_id in filter appends it via generic filter loop', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ cases: [], _links: { next: null } })
        });

        await client.getCases(1, undefined, { suite_id: '5', priority_id: '2' });
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_cases/1&suite_id=5&priority_id=2&limit=250',
            expect.any(Object)
        );
    });

    test('getCases with suite_id and sectionId builds correct URL', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ cases: [], _links: { next: null } })
        });

        await client.getCases(1, 3, { suite_id: '7' });
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_cases/1&section_id=3&suite_id=7&limit=250',
            expect.any(Object)
        );
    });

    test('getCasesRecursively extracts suite_id from filter for getSections call', async () => {
        const mockSections: Section[] = [
            { id: 1, name: 'Root', parent_id: null, suite_id: 5, description: '' },
            { id: 2, name: 'Child', parent_id: 1, suite_id: 5, description: '' },
        ];

        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ sections: mockSections })
        });

        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ cases: [], _links: {} })
        });

        await client.getCasesRecursively(1, 1, { suite_id: '5', priority_id: '1' });

        // Verify getSections was called with suite_id
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_sections/1&suite_id=5&limit=250',
            expect.any(Object)
        );

        // Verify getCases calls also include suite_id in filter (not stripped)
        expect(fetchMock).toHaveBeenCalledWith(
            expect.stringContaining('suite_id=5&priority_id=1'),
            expect.any(Object)
        );
    });

    test('getCasesRecursively without suite_id in filter calls getSections without suite_id', async () => {
        const mockSections: Section[] = [
            { id: 1, name: 'Root', parent_id: null, suite_id: 1, description: '' },
        ];

        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ sections: mockSections })
        });

        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ cases: [], _links: {} })
        });

        await client.getCasesRecursively(1, 1, { priority_id: '1' });

        // Verify getSections was called without suite_id
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_sections/1&limit=250',
            expect.any(Object)
        );
    });

    test('getProjects handles flat array response from older TestRail versions', async () => {
        const mockProjects = [{ id: 1, name: 'Project 1' }, { id: 2, name: 'Project 2' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockProjects  // flat array, not { projects: [...] }
        });

        // Need a fresh client since getProjects caches
        const freshClient = new TestRailClient('https://testrail.io/', 'user', 'apikey');
        const result = await freshClient.getProjects();
        expect(result).toEqual(mockProjects);
    });

    test('paginateAll handles flat array response from older TestRail versions', async () => {
        const mockSuites = [{ id: 1, name: 'Suite 1' }, { id: 2, name: 'Suite 2' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockSuites  // flat array instead of { suites: [...], _links: {...} }
        });

        const result = await client.getSuites(1);
        expect(result).toEqual(mockSuites);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('paginateAll pages through flat array responses by offset', async () => {
        const full = Array.from({ length: 250 }, (_, i) => ({ id: i + 1 }));
        const second = [{ id: 1001 }, { id: 1002 }];
        fetchMock
            .mockResolvedValueOnce({ ok: true, json: async () => full })
            .mockResolvedValueOnce({ ok: true, json: async () => second });
        const result = await client.getPlans(1);
        expect(result).toHaveLength(252);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[1][0]).toContain('get_plans/1&limit=250&offset=250');
    });
    test('paginateAll stops when a flat array endpoint ignores offset', async () => {
        const full = Array.from({ length: 250 }, (_, i) => ({ id: i + 1 }));
        fetchMock.mockResolvedValue({ ok: true, json: async () => full });
        const result = await client.getPlans(1);
        expect(result).toHaveLength(250);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    test('paginateAll requests limit=250 and does not follow a limit=0 link at the same offset', async () => {
        const projects = [{ id: 1, name: 'Project 1' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({
                offset: 0,
                limit: 0,
                size: 0,
                projects,
                _links: { next: '/api/v2/get_projects&limit=0&offset=0', prev: null }
            })
        });

        const result = await client.getProjects();

        expect(result).toEqual(projects);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_projects&limit=250',
            expect.any(Object)
        );
    });

    test('paginateAll rewrites limit=0 on a next link that advances offset', async () => {
        fetchMock
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({
                    offset: 0,
                    limit: 0,
                    size: 250,
                    cases: [{ id: 1, title: 'Case 1' }],
                    _links: { next: '/api/v2/get_cases/1&limit=0&offset=250' }
                })
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({
                    offset: 250,
                    limit: 250,
                    size: 1,
                    cases: [{ id: 2, title: 'Case 2' }],
                    _links: { next: '/api/v2/get_cases/1&limit=0&offset=250' }
                })
            });

        const result = await client.getCases(1);

        expect(result).toEqual([{ id: 1, title: 'Case 1' }, { id: 2, title: 'Case 2' }]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock).toHaveBeenNthCalledWith(
            1,
            'https://testrail.io/index.php?/api/v2/get_cases/1&limit=250',
            expect.any(Object)
        );
        expect(fetchMock).toHaveBeenNthCalledWith(
            2,
            'https://testrail.io/index.php?/api/v2/get_cases/1&limit=250&offset=250',
            expect.any(Object)
        );
    });

    test('paginateAll stops when the reported page is shorter than its limit', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({
                offset: 0,
                limit: 250,
                size: 1,
                results: [{ id: 10, test_id: 2 }],
                _links: { next: '/api/v2/get_results/2&limit=250&offset=250' }
            })
        });

        const result = await client.getResults(2);

        expect(result).toEqual([{ id: 10, test_id: 2 }]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('paginateAll keeps an explicit positive limit', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ cases: [], _links: { next: null } })
        });

        await client.getCases(1, undefined, { limit: '100' });

        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_cases/1&limit=100',
            expect.any(Object)
        );
    });

    test('deleteCase sends POST request', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({}),
            text: async () => ''
        });

        await client.deleteCase(42);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/delete_case/42',
            expect.objectContaining({ method: 'POST' })
        );
    });

    test('addSuite posts suite details', async () => {
        const mockSuite = { id: 1, name: 'New Suite', project_id: 1, url: 'http://url/1' };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockSuite
        });

        const result = await client.addSuite(1, { name: 'New Suite' });

        expect(result).toEqual(mockSuite);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/add_suite/1',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ name: 'New Suite' })
            })
        );
    });

    test('updateSuite posts updated suite details', async () => {
        const mockSuite = { id: 5, name: 'Updated Suite', project_id: 1, url: 'http://url/5' };
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockSuite
        });

        const result = await client.updateSuite(5, { name: 'Updated Suite' });

        expect(result).toEqual(mockSuite);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/update_suite/5',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ name: 'Updated Suite' })
            })
        );
    });

    test('getSharedSteps without options does not add refs param', async () => {
        const mockSteps = [{ id: 1, title: 'Step 1' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ shared_steps: mockSteps })
        });

        const result = await client.getSharedSteps(1);
        expect(result).toEqual(mockSteps);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_shared_steps/1&limit=250',
            expect.any(Object)
        );
    });

    test('getCaseTypes caches result', async () => {
        const mockData = [{ id: 1, name: 'Automated' }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockData
        });

        await client.getCaseTypes();
        await client.getCaseTypes();

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('getRuns without filter does not add query params', async () => {
        const mockRuns = [{ id: 1, name: 'Run 1', project_id: 1 }];
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ runs: mockRuns })
        });

        const result = await client.getRuns(1);
        expect(result).toEqual(mockRuns);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_runs/1&limit=250',
            expect.any(Object)
        );
    });

    test('getTests without statusId does not add status filter', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ tests: [], _links: { next: null } })
        });

        await client.getTests(1);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_tests/1&limit=250',
            expect.any(Object)
        );
    });

    test('getTests with empty statusId array does not add status filter', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ tests: [], _links: { next: null } })
        });

        await client.getTests(1, []);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_tests/1&limit=250',
            expect.any(Object)
        );
    });

    test('addAttachment uploads file for case using FormData', async () => {
        const mockAttachment = { attachment_id: 888 };
        const mockFileBuffer = Buffer.from('image content');

        jest.spyOn(fs.promises, 'readFile').mockResolvedValue(mockFileBuffer);

        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockAttachment
        });

        const result = await client.addAttachment('case', 123, '/path/to/screenshot.png', 'screenshot.png');

        expect(result).toEqual(mockAttachment);
        expect(fs.promises.readFile).toHaveBeenCalledWith('/path/to/screenshot.png');
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/add_attachment_to_case/123',
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({
                    'Authorization': expect.stringContaining('Basic')
                }),
                body: expect.any(FormData)
            })
        );
    });

    test('addAttachment uploads file for result using FormData', async () => {
        const mockAttachment = { attachment_id: 999 };
        const mockFileBuffer = Buffer.from('result log content');

        jest.spyOn(fs.promises, 'readFile').mockResolvedValue(mockFileBuffer);

        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => mockAttachment
        });

        const result = await client.addAttachment('result', 456, '/path/to/result.log', 'result.log');

        expect(result).toEqual(mockAttachment);
        expect(fs.promises.readFile).toHaveBeenCalledWith('/path/to/result.log');
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/add_attachment_to_result/456',
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({
                    'Authorization': expect.stringContaining('Basic')
                }),
                body: expect.any(FormData)
            })
        );
    });

    test('getAttachments for case returns attachments array with pagination', async () => {
        const mockAttachments = [
            { id: 1, filename: 'file1.png', size: 100 }
        ];

        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ attachments: mockAttachments, _links: { next: null } })
        });

        const result = await client.getAttachments('case', 123);
        expect(result).toEqual(mockAttachments);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_attachments_for_case/123&limit=250',
            expect.any(Object)
        );
    });

    test('getAttachments for run returns attachments array with pagination', async () => {
        const mockAttachments = [
            { id: 2, filename: 'run_log.txt', size: 200 }
        ];

        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ attachments: mockAttachments, _links: { next: null } })
        });

        const result = await client.getAttachments('run', 456);
        expect(result).toEqual(mockAttachments);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_attachments_for_run/456&limit=250',
            expect.any(Object)
        );
    });

    test('getAttachment downloads binary data and writes to file', async () => {
        const mockData = Buffer.from('image binary bytes');
        const outputPath = path.join(os.tmpdir(), 'test-download-attachment.png');

        fetchMock.mockResolvedValue({
            ok: true,
            arrayBuffer: async () => mockData.buffer.slice(mockData.byteOffset, mockData.byteOffset + mockData.byteLength)
        });

        const result = await client.getAttachment(12345, outputPath);
        expect(result.file).toBe(outputPath);
        expect(result.size).toBe(mockData.byteLength);
        expect(fs.existsSync(outputPath)).toBe(true);
        expect(fs.readFileSync(outputPath)).toEqual(mockData);

        fs.unlinkSync(outputPath);
        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/get_attachment/12345',
            expect.objectContaining({
                method: 'GET',
            })
        );
    });

    test('deleteAttachment sends POST request with empty body', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            text: async () => ''
        });

        await client.deleteAttachment(12345);

        expect(fetchMock).toHaveBeenCalledWith(
            'https://testrail.io/index.php?/api/v2/delete_attachment/12345',
            expect.objectContaining({
                method: 'POST',
                body: '{}'
            })
        );
    });
});


