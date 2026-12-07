import { Priority, CaseType, Template, Status, Test, Label, User, ConfigurationGroup } from "../tools/commons/types.js";
import { Project } from "../tools/projects/types.js";
import { Run } from "../tools/runs/types.js";
import { Plan } from "../tools/plans/types.js";
import { Attachment, AttachmentItem, AttachmentEntityType } from "../tools/attachments/types.js";
import { Section } from "../tools/sections/types.js";
import { Suite } from "../tools/suites/types.js";
import { SharedStep, SharedStepHistory } from "../tools/shared_steps/types.js";
import { Case, CaseField, CaseHistoryEntry } from "../tools/cases/types.js";
import { Result } from "../tools/results/types.js";
import { isActive } from "../utils/sanitizer.js";
import { TestRailUrl } from "../utils/testrail_url.js";

import * as fs from "fs";
import * as path from "path";

interface PaginatedCasesResponse {
    cases: Case[];
    _links: { next: string | null };
}

interface PaginatedTestsResponse {
    tests: Test[];
    _links: { next: string | null };
}

interface PaginatedSectionsResponse {
    sections: Section[];
    _links?: { next: string | null };
}

const API_INDEX = '/index.php?';
const API_BASE_V2 = `${API_INDEX}/api/v2`;

export interface TestRailClientOptions {
    timeoutMs?: number;
}

interface RequestOptions {
    /** Resolve HTTP 404 as `undefined` instead of throwing. */
    notFound?: 'undefined';
    /** Overrides the default of 3. `0` tries once. */
    maxRetries?: number;
}

export class TestRailClient {
    private baseUrl: string;
    private headers: HeadersInit;
    private auth: string;
    private timeoutMs: number;
    private prioritiesPromise: Promise<Priority[]> | null = null;
    private caseTypesPromise: Promise<CaseType[]> | null = null;
    private caseFieldsPromise: Promise<CaseField[]> | null = null;
    private statusesPromise: Promise<Status[]> | null = null;
    private projectsPromise: Promise<Project[]> | null = null;
    private templatesPromiseMap: Map<string, Promise<Template[]>> = new Map();
    private sectionsPromiseMap: Map<string, Promise<Section>> = new Map();

    constructor(baseUrl: string, email: string, apiKey: string, options?: TestRailClientOptions) {
        this.baseUrl = baseUrl.replace(/\/$/, "");
        const auth = Buffer.from(`${email}:${apiKey}`).toString('base64');
        this.auth = `Basic ${auth}`;
        this.headers = {
            "Content-Type": "application/json",
            "Authorization": this.auth,
        };
        this.timeoutMs = options?.timeoutMs ?? 30_000;
    }

    /**
     * TestRail build reported by `get_version`, for example `"10.9.0.1032"`.
     * Returns `undefined` when the instance does not expose that endpoint (HTTP 404).
     */
    async getApiVersion(): Promise<string | undefined> {
        const body = await this.get<{ version?: unknown } | undefined>(
            `${API_BASE_V2}/get_version`,
            { notFound: 'undefined', maxRetries: 0 },
        );
        const version = body?.version;
        if (typeof version !== 'string') {
            return undefined;
        }
        const trimmed = version.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }

    async getCase(caseId: number): Promise<Case> {
        return this.get<Case>(`${API_BASE_V2}/get_case/${caseId}`);
    }

    async getCaseHistory(caseId: number): Promise<CaseHistoryEntry[]> {
        return this.paginateAll<CaseHistoryEntry>(`${API_BASE_V2}/get_history_for_case/${caseId}`, 'history');
    }

    async getCasesRecursively(projectId: number, sectionId: number, filter?: Record<string, string>, excludedSectionNames?: string[]): Promise<Case[]> {
        // Extract suite_id from filter if present, for getSections call
        const suiteId = filter?.suite_id ? parseInt(filter.suite_id) : undefined;
        const sections = await this.getSections(projectId, suiteId);

        const sectionIds = this.getSubSectionIds(sections, sectionId, excludedSectionNames);

        sectionIds.push(sectionId);

        const promises = sectionIds.map(id => this.getCases(projectId, id, filter));
        const results = await Promise.all(promises);

        return results.flat();
    }

    private getSubSectionIds(sections: Section[], parentId: number, excludedSectionNames?: string[]): number[] {
        const children = sections.filter(s => s.parent_id === parentId);

        const validChildren = children.filter(s => !excludedSectionNames?.includes(s.name));

        let ids = validChildren.map(s => s.id);

        for (const child of validChildren) {
            ids = ids.concat(this.getSubSectionIds(sections, child.id, excludedSectionNames));
        }

        return ids;
    }

    async getCases(projectId: number, sectionId?: number, filter?: Record<string, string>): Promise<Case[]> {
        let url = `${API_BASE_V2}/get_cases/${projectId}`;

        if (sectionId) {
            url += `&section_id=${sectionId}`;
        }

        if (filter) {
            for (const [key, value] of Object.entries(filter)) {
                url += `&${key}=${encodeURIComponent(value)}`;
            }
        }

        return this.paginateAll<Case>(url, 'cases');
    }

    /**
     * Shares one in-flight lookup among concurrent callers. A resolved value stays
     * cached. A rejection is removed so the next call issues a new request.
     */
    private memoize<T>(
        read: () => Promise<T> | null | undefined,
        write: (next: Promise<T> | null) => void,
        factory: () => Promise<T>,
    ): Promise<T> {
        const current = read();
        if (current) {
            return current;
        }

        let promise: Promise<T>;
        promise = factory().catch((error: unknown) => {
            if (read() === promise) {
                write(null);
            }
            throw error;
        });
        write(promise);
        return promise;
    }

    private memoizeMap<T>(map: Map<string, Promise<T>>, key: string, factory: () => Promise<T>): Promise<T> {
        return this.memoize(
            () => map.get(key),
            (next) => {
                if (next) {
                    map.set(key, next);
                } else {
                    map.delete(key);
                }
            },
            factory,
        );
    }

    async getSection(sectionId: number): Promise<Section> {
        const key = sectionId.toString();
        return this.memoizeMap(
            this.sectionsPromiseMap,
            key,
            () => this.get<Section>(`${API_BASE_V2}/get_section/${sectionId}`),
        );
    }

    async getPriorities(): Promise<Priority[]> {
        return this.memoize(
            () => this.prioritiesPromise,
            (promise) => { this.prioritiesPromise = promise; },
            () => this.get<Priority[]>(`${API_BASE_V2}/get_priorities`),
        );
    }

    async getCaseTypes(): Promise<CaseType[]> {
        return this.memoize(
            () => this.caseTypesPromise,
            (promise) => { this.caseTypesPromise = promise; },
            () => this.get<CaseType[]>(`${API_BASE_V2}/get_case_types`),
        );
    }

    async getCaseFields(): Promise<CaseField[]> {
        return this.memoize(
            () => this.caseFieldsPromise,
            (promise) => { this.caseFieldsPromise = promise; },
            () => this.get<CaseField[]>(`${API_BASE_V2}/get_case_fields`),
        );
    }

    async getStatuses(): Promise<Status[]> {
        return this.memoize(
            () => this.statusesPromise,
            (promise) => { this.statusesPromise = promise; },
            () => this.get<Status[]>(`${API_BASE_V2}/get_statuses`),
        );
    }

    async getTemplates(projectId: number): Promise<Template[]> {
        const key = projectId.toString();
        return this.memoizeMap(
            this.templatesPromiseMap,
            key,
            () => this.get<Template[]>(`${API_BASE_V2}/get_templates/${projectId}`),
        );
    }

    async updateCase(caseId: number, fields: Record<string, any>): Promise<Case> {
        return this.post<Case>(`${API_BASE_V2}/update_case/${caseId}`, fields);
    }

    async updateCases(suiteId: number, caseIds: number[], fields: Record<string, any>): Promise<Case[]> {
        const response = await this.post<{ updated_cases: Case[] }>(`${API_BASE_V2}/update_cases/${suiteId}`, {
            case_ids: caseIds,
            ...fields,
        });

        return response.updated_cases;
    }

    async addCase(sectionId: number, fields: Record<string, any>): Promise<Case> {
        return this.post<Case>(`${API_BASE_V2}/add_case/${sectionId}`, fields);
    }

    async addRun(projectId: number, fields: Record<string, any>): Promise<Run> {
        return this.post<Run>(`${API_BASE_V2}/add_run/${projectId}`, fields);
    }

    async updateRun(runId: number, fields: Record<string, any>): Promise<Run> {
        return this.post<Run>(`${API_BASE_V2}/update_run/${runId}`, fields);
    }

    async getSections(projectId: number, suiteId?: number): Promise<Section[]> {
        let url = `${API_BASE_V2}/get_sections/${projectId}`;
        if (suiteId) {
            url += `&suite_id=${suiteId}`;
        }
        return this.paginateAll<Section>(url, 'sections');
    }

    async addSection(projectId: number, data: Record<string, any>): Promise<Section> {
        return this.post<Section>(`${API_BASE_V2}/add_section/${projectId}`, data);
    }

    async updateSection(sectionId: number, data: Record<string, any>): Promise<Section> {
        return this.post<Section>(`${API_BASE_V2}/update_section/${sectionId}`, data);
    }

    async addSuite(projectId: number, data: Record<string, any>): Promise<Suite> {
        return this.post<Suite>(`${API_BASE_V2}/add_suite/${projectId}`, data);
    }

    async updateSuite(suiteId: number, data: Record<string, any>): Promise<Suite> {
        return this.post<Suite>(`${API_BASE_V2}/update_suite/${suiteId}`, data);
    }

    async getSuite(suiteId: number): Promise<Suite> {
        return this.get<Suite>(`${API_BASE_V2}/get_suite/${suiteId}`);
    }

    async getSuites(projectId: number): Promise<Suite[]> {
        const url = `${API_BASE_V2}/get_suites/${projectId}`;
        return this.paginateAll<Suite>(url, 'suites');
    }

    async getRun(runId: number): Promise<Run> {
        return this.get<Run>(`${API_BASE_V2}/get_run/${runId}`);
    }

    async getRuns(projectId: number, filter?: Record<string, string>): Promise<Run[]> {
        let url = `${API_BASE_V2}/get_runs/${projectId}`;
        if (filter) {
            for (const [key, value] of Object.entries(filter)) {
                url += `&${key}=${encodeURIComponent(value)}`;
            }
        }
        return this.paginateAll<Run>(url, 'runs');
    }

    async getPlan(planId: number): Promise<Plan> {
        return this.get<Plan>(`${API_BASE_V2}/get_plan/${planId}`);
    }

    async getPlans(projectId: number, filter?: Record<string, string>): Promise<Plan[]> {
        let url = `${API_BASE_V2}/get_plans/${projectId}`;
        if (filter) {
            for (const [key, value] of Object.entries(filter)) {
                url += `&${key}=${encodeURIComponent(value)}`;
            }
        }
        return this.paginateAll<Plan>(url, 'plans');
    }

    async getResults(testId: number): Promise<Result[]> {
        const url = `${API_BASE_V2}/get_results/${testId}`;
        return this.paginateAll<Result>(url, 'results');
    }

    async getConfigs(projectId: number): Promise<ConfigurationGroup[]> {
        return this.get<ConfigurationGroup[]>(`${API_BASE_V2}/get_configs/${projectId}`);
    }

    async getProject(projectId: number): Promise<Project> {
        return this.get<Project>(`${API_BASE_V2}/get_project/${projectId}`);
    }

    async getProjects(): Promise<Project[]> {
        return this.memoize(
            () => this.projectsPromise,
            (promise) => { this.projectsPromise = promise; },
            () => this.paginateAll<Project>(`${API_BASE_V2}/get_projects`, 'projects'),
        );
    }

    async getLabels(projectId: number): Promise<Label[]> {
        const url = `${API_BASE_V2}/get_labels/${projectId}`;
        return this.paginateAll<Label>(url, 'labels');
    }

    async getTest(testId: number): Promise<Test> {
        return this.get<Test>(`${API_BASE_V2}/get_test/${testId}`);
    }

    async getTests(runId: number, statusId?: number[]): Promise<Test[]> {
        let url = `${API_BASE_V2}/get_tests/${runId}`;

        if (statusId && statusId.length > 0) {
            url += `&status_id=${statusId.join(',')}`;
        }

        return this.paginateAll<Test>(url, 'tests');
    }


    async addResults(runId: number, results: Array<Record<string, any>>): Promise<Result[]> {
        return this.post<Result[]>(`${API_BASE_V2}/add_results/${runId}`, { results });
    }

    async addResultsForCases(runId: number, results: Array<Record<string, any>>): Promise<Result[]> {
        return this.post<Result[]>(`${API_BASE_V2}/add_results_for_cases/${runId}`, { results });
    }

    async addAttachment(entityType: AttachmentEntityType, entityId: number, filePath: string, filename: string): Promise<Attachment> {
        const fileBuffer = await fs.promises.readFile(filePath);
        const blob = new Blob([fileBuffer]);
        const formData = new FormData();
        formData.append('attachment', blob, filename);

        const headers: HeadersInit = {
            'Authorization': this.auth,
        };

        return this._executeRequest<Attachment>('POST', `${API_BASE_V2}/add_attachment_to_${entityType}/${entityId}`, headers, formData);
    }

    async getAttachments(entityType: "case" | "run", entityId: number): Promise<AttachmentItem[]> {
        const url = `${API_BASE_V2}/get_attachments_for_${entityType}/${entityId}`;
        return this.paginateAll<AttachmentItem>(url, 'attachments');
    }

    async getSharedSteps(projectId: number, options?: { refs?: string }): Promise<SharedStep[]> {
        let url = `${API_BASE_V2}/get_shared_steps/${projectId}`;

        if (options?.refs) {
            url += `&refs=${options.refs}`;
        }

        return this.paginateAll<SharedStep>(url, 'shared_steps');
    }

    async getSharedStep(sharedStepId: number): Promise<SharedStep> {
        return this.get<SharedStep>(`${API_BASE_V2}/get_shared_step/${sharedStepId}`);
    }

    async getSharedStepHistory(sharedStepId: number): Promise<SharedStepHistory[]> {
        return this.get<SharedStepHistory[]>(`${API_BASE_V2}/get_shared_step_history/${sharedStepId}`);
    }

    async addSharedStep(projectId: number, data: Record<string, any>): Promise<SharedStep> {
        return this.post<SharedStep>(`${API_BASE_V2}/add_shared_step/${projectId}`, data);
    }

    async updateSharedStep(sharedStepId: number, data: Record<string, any>): Promise<SharedStep> {
        return this.post<SharedStep>(`${API_BASE_V2}/update_shared_step/${sharedStepId}`, data);
    }

    async getAttachment(attachmentId: number | string, outputFilePath: string): Promise<{ file: string; size: number }> {
        const dir = path.dirname(outputFilePath);
        if (dir && !fs.existsSync(dir)) {
            await fs.promises.mkdir(dir, { recursive: true });
        }

        const buffer = await this._executeRequest<Buffer>(
            'GET',
            `${API_BASE_V2}/get_attachment/${attachmentId}`,
            this.headers,
            undefined,
            'buffer'
        );

        await fs.promises.writeFile(outputFilePath, buffer);
        return {
            file: outputFilePath,
            size: buffer.byteLength,
        };
    }

    async deleteCase(caseId: number): Promise<void> {
        return this._executeRequest<void>('POST', `${API_BASE_V2}/delete_case/${caseId}`, this.headers, JSON.stringify({}), 'text');
    }

    async deleteSharedStep(sharedStepId: number): Promise<void> {
        return this._executeRequest<void>('POST', `${API_BASE_V2}/delete_shared_step/${sharedStepId}`, this.headers, JSON.stringify({}), 'text');
    }

    async deleteAttachment(attachmentId: number | string): Promise<void> {
        return this._executeRequest<void>('POST', `${API_BASE_V2}/delete_attachment/${attachmentId}`, this.headers, JSON.stringify({}), 'text');
    }

    async getUsers(projectId?: number): Promise<User[]> {
        const url = projectId
            ? `${API_BASE_V2}/get_users/${projectId}`
            : `${API_BASE_V2}/get_users`;
        const allUsers = await this.paginateAll<User>(url, 'users');
        return allUsers.filter(isActive);
    }

    private async paginateAll<T>(url: string, dataKey: string): Promise<T[]> {
        const allItems: T[] = [];
        let previousFlatPage: string | null = null;
        let page: TestRailUrl | null = TestRailUrl.parse(url).withValidPageLimit();

        while (page) {
            const requestedUrl = page.toString();
            const response: any = await this.get<any>(requestedUrl);

            // Handle older TestRail versions (pre-7.x) that return flat arrays
            // instead of paginated objects like { "suites": [...], "_links": {...} }
            if (Array.isArray(response)) {
                // Some instances return a flat array but still honour `offset`.
                // A full page means there may be more. A short page, an oversized
                // page, or a page identical to the previous one (offset ignored) ends the loop.
                const limit = page.limit();
                const repeated = previousFlatPage !== null
                    && JSON.stringify(response) === previousFlatPage;
                if (!repeated) {
                    allItems.push(...response);
                }
                if (repeated || limit === null || response.length !== limit) {
                    break;
                }
                previousFlatPage = JSON.stringify(response);
                page = page.withOffset(page.offset() + limit);
                continue;
            }

            if (response?.[dataKey] && Array.isArray(response[dataKey])) {
                allItems.push(...response[dataKey]);
            }

            const rawNext = typeof response?._links?.next === 'string' ? response._links.next : '';
            page = page.follow(rawNext, response?.limit, response?.size);
        }

        return allItems;
    }

    private async get<T>(endpoint: string, options?: RequestOptions): Promise<T> {
        return this.executeRequest<T>('GET', endpoint, undefined, options);
    }

    private async post<T>(endpoint: string, data: Record<string, any>): Promise<T> {
        return this.executeRequest<T>('POST', endpoint, data);
    }

    private async executeRequest<T>(
        method: 'GET' | 'POST',
        endpoint: string,
        data?: Record<string, any>,
        options?: RequestOptions,
    ): Promise<T> {
        let jsonData = undefined;
        if (data) {
            jsonData = JSON.stringify(data);
        }

        return this._executeRequest<T>(method, endpoint, this.headers, jsonData, 'json', options);
    }

    private async _executeRequest<T>(
        method: 'GET' | 'POST',
        endpoint: string,
        headers: HeadersInit,
        body?: any,
        responseType: 'json' | 'text' | 'buffer' = 'json',
        options?: RequestOptions,
    ): Promise<T> {
        const url = `${this.baseUrl}${endpoint}`;
        const maxRetries = options?.maxRetries ?? 3;
        const baseDelayMs = 1000;
        let attempt = 0;

        while (attempt <= maxRetries) {
            console.error(`[TestRailClient] Executing ${method} request to ${endpoint}${attempt > 0 ? ` (Attempt ${attempt + 1})` : ''}`);
            const startTime = Date.now();

            const signal = AbortSignal.timeout(this.timeoutMs);

            const params: RequestInit = {
                method,
                headers,
                body,
                signal,
            };

            try {
                const response = await fetch(url, params);
                const duration = Date.now() - startTime;

                console.error(`[TestRailClient] Received ${response.status} ${response.statusText} from ${method} ${endpoint} in ${duration}ms`);

                if (!response.ok) {
                    if (response.status === 404 && options?.notFound === 'undefined') {
                        await response.text().catch(() => undefined);
                        return undefined as T;
                    }

                    if ([429, 500, 502, 503, 504].includes(response.status) && attempt < maxRetries) {
                        let delayMs = baseDelayMs * Math.pow(2, attempt);

                        const retryAfter = response.headers.get('Retry-After');
                        if (retryAfter) {
                            const retryAfterSeconds = parseInt(retryAfter);
                            if (!isNaN(retryAfterSeconds)) {
                                delayMs = retryAfterSeconds * 1000;
                            }
                        }

                        console.error(`[TestRailClient] Rate limited or server error (${response.status}). Retrying in ${delayMs}ms...`);
                        await this.delay(delayMs);
                        attempt++;
                        continue;
                    }

                    let errorMessage = `TestRail API Error: ${response.status} ${response.statusText}`;
                    const errorText = await response.text();
                    errorMessage += ` - ${errorText}`;
                    console.error(`[TestRailClient] Error Details: ${errorMessage}`);
                    throw new Error(errorMessage);
                }

                if (responseType === 'json') {
                    return await response.json() as T;
                } else if (responseType === 'buffer') {
                    const arrayBuffer = await response.arrayBuffer();
                    return Buffer.from(arrayBuffer) as T;
                }

                return await response.text() as T;
            } catch (error: any) {
                const errName = error?.name;
                const errMsg = typeof error?.message === 'string' ? error.message : '';
                const isTimeout = signal.aborted ||
                    errName === 'TimeoutError' ||
                    (signal.reason as any)?.name === 'TimeoutError';

                if (isTimeout) {
                    const timeoutMessage = `TestRail request timed out after ${this.timeoutMs}ms: ${method} ${endpoint}`;
                    console.error(`[TestRailClient] Request Failed: ${method} ${endpoint} - ${timeoutMessage}`);
                    throw new Error(timeoutMessage);
                }

                const networkError = !errMsg.startsWith('TestRail API Error');
                if (networkError && attempt < maxRetries) {
                    const delayMs = baseDelayMs * Math.pow(2, attempt);
                    console.error(`[TestRailClient] Network error (${errMsg}). Retrying in ${delayMs}ms...`);
                    await this.delay(delayMs);
                    attempt++;
                    continue;
                }

                if (networkError) {
                    console.error(`[TestRailClient] Request Failed: ${method} ${endpoint} - ${error.message}`);
                }
                throw error;
            }
        }

        throw new Error(`[TestRailClient] Max retries (${maxRetries}) exceeded for ${method} ${endpoint}`);
    }

    private delay(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}
