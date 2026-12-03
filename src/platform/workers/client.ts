import { now, watchClock } from './clock';
import { assertPayload, isPriority, isWorkerMessage, WorkerHostError } from './envelope';
import { cpuGovernor, workerPermitCounts } from './governor';
import { reportWorkerOwnedBytes, workerStopped } from './lifecycle';
import { dropKeptCopy, helloTimedOut, startFailure } from './script';
import { chunkFailureOf, type ChunkLoadError } from '../chunkLoad';
import type { ClientState, ContainedPort, CpuPermit, MainMessage, Priority, RequestOptions, WorkerClient, WorkerMessage, WorkerSpec } from './envelope';

const benchmarkPerf = __BME_BENCH__ ? await import('./perf') : null;

const clients = new Map<string, Client>();
const silence = [20000, 20000, 60000, 60000];
const backoff = [0, 250, 1000, 4000];
const failedRetryMs = [1_000, 5_000, 30_000, 120_000];
const failureMemoryMs = 600_000;
const helloMs = 10_000;
const spawnPendingMs = 20_000;
const marker = 'bme-worker-host-v1';

// What a person reads when a request fails: these messages reach the screen through every notice that says why
// ("Bio textbook.pdf was not saved: bme-worker-host-v1: Worker hung."), so the host's own reason goes to the console
// instead, once per crash or failure, beside the worker's name.
function plainText(name: string, reason: string): string {
    switch (name) {
        case 'Cancelled': return 'The work was cancelled.';
        case 'Deadline': return 'The work took too long and was stopped.';
        case 'WorkerRestarted': return 'A background task restarted before this work began.';
        case 'Protocol': return 'A background task gave an answer the app could not use.';
        case 'WorkerFailed': return /crashes in/.test(reason) ? 'A background task kept stopping.'
            : /hello|alive|liveness|protocol mismatch/i.test(reason) ? 'A background task could not be started.'
                : 'A background task could not keep running.';
        default: return reason === 'Worker hung' ? 'A background task stopped responding and was restarted.'
            : 'A background task stopped unexpectedly and was restarted.';
    }
}

type Job = {
    id: number;
    op: string;
    args: unknown;
    options: RequestOptions;
    phase: 'queued' | 'sent' | 'running' | 'settled';
    perfAsked?: number;
    perfPosted?: number;
    perfGeneration?: number;
    deadline?: number;
    deadlineTimer?: ReturnType<typeof setTimeout>;
    started: number;
    heard: number;
    paused: boolean;
    admitted: boolean;
    bootstrap?: number;
    permit?: CpuPermit;
    admission?: object;
    abort?: () => void;
    retired: boolean;
    replyProcessing: boolean;
    retirement: Promise<void>;
    resolveRetired(): void;
    resolve(value: unknown): void;
    reject(error: WorkerHostError): void;
};

type Connection = {
    generation: number;
    endpoint: Worker | MessagePort;
    terminate(): void;
    alive?: () => Promise<boolean>;
    detach(): void;
    hello: boolean;
    started: number;
    sent: Map<number, Job>;
    // When the worker last said anything (a reply, a heartbeat, an event), or when work was sent to it while it had none.
    heardAt: number;
    killAt?: number;
    polling: boolean;
    poll: number;
    polled: number;
    pollAt?: number;
    eventsAt: number;
    events: number;
};

export function createWorkerClient(spec: WorkerSpec): WorkerClient {
    const existing = clients.get(spec.name);
    if (existing) return existing;
    const client = new Client(spec);
    clients.set(spec.name, client);
    return client;
}

class Client implements WorkerClient {
    state: ClientState = 'idle';
    generation = 0;
    failure: WorkerHostError | undefined;
    private nextId = 0;
    private pending = new Map<number, Job>();
    private promises = new WeakMap<Promise<unknown>, Job>();
    private handlers = new Map<string, Set<(data: unknown) => void>>();
    private connection?: Connection;
    private stopClock?: () => void;
    private spawningAt = 0;
    private respawnAt = 0;
    private crashes: number[] = [];
    private restartAttempts = 0;
    private failedAt = 0;
    private failures = 0;
    private pumping = false;
    private pumpAgain = false;
    private poison = new Map<string, number>();
    private recyclePromise?: Promise<void>;
    private readyWaiters: { resolve(): void; reject(error: WorkerHostError): void }[] = [];
    constructor(private spec: WorkerSpec) {}

    get inFlight(): number { return this.pending.size; }
    get servingGeneration(): number { return this.state === 'starting' || this.state === 'ready' ? this.generation : this.generation + 1; }
    get silence(): number {
        const connection = this.connection;
        return connection?.hello && connection.sent.size ? Math.max(0, now() - connection.heardAt) : 0;
    }
    get running(): { op: string; key?: string } | undefined {
        const job = this.runningJob(this.connection);
        return job && { op: job.op, key: job.options.key };
    }
    private runningJob(connection: Connection | undefined): Job | undefined {
        const serial = this.spec.serial;
        if (!serial || !connection) return undefined;
        for (const job of connection.sent.values()) if (!serial.besides.includes(job.op)) return job;
        return undefined;
    }

    request = <T>(op: string, args: unknown, options: RequestOptions): Promise<T> => this.enqueue<T>(op, args, options);

    private enqueue<T>(op: string, args: unknown, options: RequestOptions, bootstrap?: number): Promise<T> {
        if (this.state === 'disposed') return Promise.reject(this.error('Cancelled', 'Worker disposed'));
        if (this.state === 'failed' && bootstrap === undefined
            && now() - this.failedAt >= failedRetryMs[Math.min(this.failures, failedRetryMs.length) - 1]) this.revive();
        if (this.state === 'failed') return Promise.reject(this.failure);
        if (bootstrap !== undefined && bootstrap !== this.generation) return Promise.reject(this.error('Cancelled', 'Stale worker initialisation'));
        if (options.generation !== undefined && options.generation !== this.servingGeneration) return Promise.reject(this.restarted());
        if (!isPriority(options.priority) || (options.deadlineMs !== undefined && (!Number.isFinite(options.deadlineMs) || options.deadlineMs < 0))) {
            return Promise.reject(this.error('Protocol', 'Invalid priority or deadline'));
        }
        const asked = now();
        let resolve!: (value: unknown) => void;
        let reject!: (error: WorkerHostError) => void;
        const promise = new Promise<T>((yes, no) => { resolve = value => yes(value as T); reject = no; });
        let resolveRetired!: () => void;
        const retirement = new Promise<void>(resolve => { resolveRetired = resolve; });
        const job: Job = {
            id: ++this.nextId, op, args, options: { ...options }, phase: 'queued',
            deadline: options.deadlineMs === undefined ? undefined : asked + options.deadlineMs,
            started: 0, heard: 0, paused: false, admitted: false, bootstrap, resolve, reject,
            retired: false, replyProcessing: false, retirement, resolveRetired,
        };
        this.pending.set(job.id, job);
        if (__BME_BENCH__) { job.perfAsked = asked; this.record(job, 'request'); }
        this.promises.set(promise, job);
        job.abort = () => this.cancel(job, 'Cancelled', 'Request aborted');
        options.signal?.addEventListener('abort', job.abort, { once: true });
        if (options.signal?.aborted) job.abort();
        if (job.phase === 'settled') return promise;
        this.armDeadline(job);
        if (!this.pending.has(job.id)) return promise;
        if (this.state === 'idle') this.spawn();
        this.pump();
        return promise;
    }

    private syncClock(): void {
        const connection = this.connection;
        const timed = this.state === 'backoff' || (this.state === 'starting' && !connection?.hello)
            || !!connection?.sent.size || connection?.killAt !== undefined;
        if (timed) this.stopClock ??= watchClock(this.tick);
        else if (this.stopClock) {
            this.stopClock();
            this.stopClock = undefined;
            if (connection) {
                ++connection.poll;
                connection.polling = false;
                connection.polled = now();
            }
        }
    }

    private armDeadline(job: Job): void {
        if (job.deadline === undefined || job.phase === 'settled') return;
        const left = job.deadline - now();
        if (left <= 0) this.cancel(job, 'Deadline', 'Worker request deadline elapsed');
        else job.deadlineTimer = setTimeout(() => this.armDeadline(job), Math.min(left, 2147483647));
    }

    private expired(job: Job): boolean {
        if (job.deadline === undefined || now() < job.deadline) return false;
        this.cancel(job, 'Deadline', 'Worker request deadline elapsed');
        return true;
    }

    private pump(): void {
        if (this.pumping) { this.pumpAgain = true; return; }
        this.pumping = true;
        try {
            do {
                this.pumpAgain = false;
                const connection = this.connection;
                if (!connection?.hello || connection.killAt !== undefined || (this.state !== 'ready' && this.state !== 'starting')) return;
                for (const job of this.pending.values()) {
                    if (job.phase !== 'queued' || (this.state !== 'ready' && job.bootstrap !== connection.generation)) continue;
                    if (this.expired(job)) continue;
                    if (job.options.generation !== undefined && job.options.generation !== connection.generation) { this.settle(job, this.restarted()); continue; }
                    if (job.options.priority !== 0 && connection.sent.size >= 256) continue;
                    try {
                        if (!job.admitted && !job.permit) {
                            if (job.options.cpu === 'light') job.admitted = true;
                            else {
                                const admission = job.admission = {};
                                job.permit = (this.spec.permits ?? cpuGovernor).acquire({
                                    name: this.spec.name, id: job.id, priority: job.options.priority,
                                    start: () => {
                                        if (job.admission !== admission) return;
                                        job.admitted = true;
                                        if (job.permit) this.pump();
                                    },
                                    pause: () => { if (job.admission === admission) this.pause(job, true); },
                                    resume: () => { if (job.admission === admission) this.pause(job, false); },
                                });
                                if (!this.pending.has(job.id)) { job.permit.release(); continue; }
                            }
                        }
                        if (!job.admitted || job.paused) continue;
                        const allowHandles = !connection.alive && !!this.spec.fileHandleOps?.includes(job.op);
                        assertPayload(job.args, new Set(), allowHandles);
                        if (!this.pending.has(job.id) || this.connection !== connection) continue;
                        job.phase = 'sent';
                        if (!connection.sent.size) connection.heardAt = now();
                        connection.sent.set(job.id, job);
                        const remaining = job.deadline === undefined ? undefined : Math.max(0, job.deadline - now());
                        connection.endpoint.postMessage({ v: 1, id: job.id, op: job.op, args: job.args, priority: job.options.priority, deadlineMs: remaining } satisfies MainMessage, job.options.transfer ?? []);
                        if (__BME_BENCH__) { job.perfPosted = now(); job.perfGeneration = connection.generation; this.record(job, 'post'); }
                        job.phase = 'running';
                        job.started = job.heard = now();
                    } catch (error) {
                        connection.sent.delete(job.id);
                        this.settle(job, this.error('Protocol', `Cannot post worker request: ${String(error)}`));
                    }
                }
            } while (this.pumpAgain);
        } finally { this.pumping = false; this.syncClock(); }
    }

    whenRetired = (promise: Promise<unknown>): Promise<void> => this.promises.get(promise)?.retirement ?? Promise.resolve();

    reprioritise = (promise: Promise<unknown>, priority: Priority): void => {
        const job = this.promises.get(promise);
        if (!job || job.phase === 'settled' || !isPriority(priority)) return;
        job.options.priority = priority;
        if (job.phase !== 'queued') this.control({ v: 1, reprioritise: job.id, priority });
        job.permit?.reprioritise(priority);
        this.pump();
    };

    private pause(job: Job, paused: boolean): void {
        if (job.phase === 'settled') return;
        job.paused = paused;
        if (!paused) job.heard = now();
        if (job.phase !== 'queued') this.control(paused ? { v: 1, pause: job.id } : { v: 1, resume: job.id });
        else if (!paused) this.pump();
    }

    cancelAll = (match: (op: string, args: unknown) => boolean): void => {
        for (const job of [...this.pending.values()]) if (match(job.op, job.args)) this.cancel(job, 'Cancelled', 'Request cancelled');
    };

    private cancel(job: Job, name: 'Cancelled' | 'Deadline', message: string): void {
        if (job.phase === 'settled') return;
        const terminate = name === 'Deadline' && job.phase !== 'queued' && job.options.terminateOnDeadline === true && !!this.connection;
        if (job.phase !== 'queued') this.control({ v: 1, cancel: job.id });
        if (terminate) this.state = 'recycling';
        // A cancelled request keeps its CPU permit until the worker answers (it may still be running), unless another request sent
        // to the same worker holds one: a worker runs one thing at a time, so that permit already stands for all it is doing. Kept
        // on every cancelled request, a PDF worker stuck in one native call took a permit for each tile cancelled on it while it
        // was stuck (8, all at priority 0, where the governor gives 6), and every other worker's work waited 16 s for the watchdog.
        if (job.permit && this.connection?.sent.get(job.id) === job &&
            [...this.connection.sent.values()].some(other => other !== job && other.permit)) this.release(job);
        this.settle(job, this.error(name, message));
        if (terminate) void this.recycle('posted request deadline', { lazy: true }).catch(() => {});
    }

    private settle(job: Job, error?: WorkerHostError, result?: unknown): void {
        if (job.phase === 'settled') return;
        job.phase = 'settled';
        this.pending.delete(job.id);
        if (__BME_BENCH__) this.record(job, 'settle');
        clearTimeout(job.deadlineTimer);
        if (job.abort) job.options.signal?.removeEventListener('abort', job.abort);
        // A caller can keep the returned promise for the document's life. Its WeakMap entry must
        // not keep that request's Blob, transferred buffers or abort signal alive along with it.
        job.args = undefined;
        job.options.signal = undefined;
        job.options.transfer = undefined;
        job.abort = undefined;
        if (!job.replyProcessing && this.connection?.sent.get(job.id) !== job) this.retire(job);
        if (error) job.reject(error);
        else job.resolve(result);
        job.resolve = () => {};
        job.reject = () => {};
        this.syncClock();
    }

    private retire(job: Job): void {
        if (job.retired) return;
        job.retired = true;
        this.release(job);
        job.resolveRetired();
        job.resolveRetired = () => {};
    }

    private release(job: Job): void {
        job.admission = undefined;
        job.permit?.release();
        job.permit = undefined;
    }

    // Never replay work a worker may already have performed. Unposted caller jobs belong to the
    // client, not the dead generation; keep their deadline and args, but reacquire a CPU ticket. A job bound to the dead
    // generation is not replayed: delivered to the next, a PDF page request reached a worker that had not opened its
    // document ("PDF document is not open": a request still waiting for its CPU permit when the engine died).
    private retainQueued(): void {
        for (const job of [...this.pending.values()]) {
            if (job.phase !== 'queued') continue;
            if (job.bootstrap !== undefined) this.cancel(job, 'Cancelled', 'Worker initialisation superseded');
            else if (job.options.generation !== undefined && job.options.generation <= this.generation) this.settle(job, this.restarted());
            else {
                this.release(job);
                job.admitted = job.paused = false;
            }
        }
    }

    on = (event: string, handler: (data: unknown) => void): (() => void) => {
        let set = this.handlers.get(event);
        if (!set) this.handlers.set(event, set = new Set());
        set.add(handler);
        return () => { set.delete(handler); if (!set.size) this.handlers.delete(event); };
    };

    private control(message: MainMessage): void {
        try { this.connection?.endpoint.postMessage(message); }
        catch { /* Control envelopes contain no caller values. A lost endpoint is caught by alive/silence. */ }
    }

    private spawn(): void {
        if (this.state === 'disposed' || this.state === 'failed') return;
        this.state = 'starting';
        const generation = ++this.generation;
        this.spawningAt = now();
        this.syncClock();
        let spawned: Worker | Promise<Worker | ContainedPort>;
        try { spawned = this.spec.spawn(); }
        catch (error) { this.fail(`Cannot spawn worker: ${String(error)}`); return; }
        void Promise.resolve(spawned).then(placement => {
            const contained = 'port' in placement;
            const endpoint = contained ? placement.port : placement;
            const terminate = () => {
                if (contained) placement.port.close();
                placement.terminate();
            };
            if (this.generation !== generation || this.state !== 'starting') {
                try { terminate(); } finally { workerStopped(endpoint); }
                return;
            }
            const connection: Connection = {
                generation, endpoint, terminate, alive: contained ? () => placement.alive() : undefined,
                detach: () => {
                    endpoint.removeEventListener('message', message as EventListener);
                    endpoint.removeEventListener('messageerror', messageerror);
                    endpoint.removeEventListener('error', error);
                },
                hello: false, started: this.spawningAt, sent: new Map(), heardAt: now(), polling: false, poll: 0, polled: now(), eventsAt: now(), events: 0,
            };
            this.spawningAt = connection.started = now();
            const message = (event: MessageEvent<unknown>) => this.receive(connection, event.data);
            const messageerror = () => this.crash(connection, 'Worker message could not be deserialised');
            const error = (event: Event) => {
                if (this.connection !== connection) return;
                event.preventDefault();
                if (connection.hello) { this.crash(connection, 'Worker error'); return; }
                if (dropKeptCopy(endpoint, event)) { this.disconnect(); this.spawn(); return; }
                void startFailure(endpoint, event).then(cause => {
                    if (this.connection === connection && !connection.hello) this.fail('Worker failed before its hello', cause);
                });
            };
            this.connection = connection;
            endpoint.addEventListener('message', message as EventListener);
            endpoint.addEventListener('messageerror', messageerror);
            endpoint.addEventListener('error', error);
            if (contained) placement.port.start();
        }).catch(error => {
            if (this.generation === generation && this.state === 'starting') this.fail(`Cannot start worker: ${String(error)}`, chunkFailureOf(error));
        });
    }

    private receive(connection: Connection, data: unknown): void {
        if (this.connection !== connection) return;
        connection.heardAt = now();
        if (!isWorkerMessage(data)) {
            if (!connection.hello) this.fail('Malformed worker hello');
            else this.crash(connection, 'Malformed worker reply');
            return;
        }
        if (!connection.hello) {
            if (!('hello' in data) || data.hello.protocol !== this.spec.protocol) { this.fail('Worker protocol mismatch'); return; }
            connection.hello = true;
            this.syncClock();
            const bootstrap = Object.create(this) as WorkerClient;
            bootstrap.request = <T>(op: string, args: unknown, options: RequestOptions) => this.enqueue<T>(op, args, options, connection.generation);
            void Promise.resolve().then(() => this.spec.onStart?.(bootstrap)).then(() => {
                if (this.connection !== connection || this.state !== 'starting') return;
                this.state = 'ready';
                for (const waiter of this.readyWaiters.splice(0)) waiter.resolve();
                this.pump();
            }, error => {
                if (this.connection === connection) this.fail(`Worker initialisation failed: ${String(error)}`);
            });
            return;
        }
        if ('hello' in data) { this.crash(connection, 'Duplicate worker hello'); return; }
        if (connection.alive) {
            try {
                if ('event' in data) assertPayload(data.data);
                else if (data.ok) assertPayload(data.result);
            } catch { this.crash(connection, 'Forbidden value in worker reply'); return; }
        }
        if ('event' in data) { this.event(connection, data); return; }
        const job = connection.sent.get(data.id);
        if (!job) {
            if (data.ok) this.discard('', data.result);
            this.crash(connection, 'Unknown or duplicate worker reply');
            return;
        }
        // The worker says its engine is dead (an aborted wasm heap): it can serve nothing more, though its process
        // lives on. Crash it while the job is still posted, so this job and the rest in flight settle as a crash and
        // the usual respawn, backoff and poison take over; a plain error reply left every later request on it.
        if (!data.ok && data.error.name === 'WorkerDied') { this.crash(connection, 'Worker engine stopped', job); return; }
        job.replyProcessing = true;
        connection.sent.delete(data.id);
        try {
            if (job.phase !== 'settled') this.expired(job);
            if (job.phase === 'settled') {
                if (data.ok) this.discard(job.op, data.result);
            } else if (data.ok) this.settle(job, undefined, data.result);
            else this.settle(job, new WorkerHostError(data.error.name, data.error.message));
        } finally { job.replyProcessing = false; this.retire(job); }
        this.pump();
        this.syncClock();
    }

    private event(connection: Connection, message: Extract<WorkerMessage, { event: string }>): void {
        if (connection.alive) {
            const time = now();
            if (time - connection.eventsAt >= 1000) { connection.eventsAt = time; connection.events = 0; }
            if (++connection.events > (this.spec.eventLimit ?? 1000) || (message.event !== 'heartbeat' && !this.spec.events?.includes(message.event))) {
                this.crash(connection, 'Contained worker event policy violation');
                return;
            }
        }
        if (message.event === 'heartbeat') {
            const id = (message.data as { id?: unknown } | null)?.id;
            if (typeof id === 'number') {
                const job = connection.sent.get(id);
                if (job) job.heard = now();
            }
            return;
        }
        if (message.event === 'mem') {
            const bytes = (message.data as { heapBytes?: unknown } | null)?.heapBytes;
            if (typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0) {
                reportWorkerOwnedBytes(connection.endpoint, bytes);
            }
        }
        const handlers = this.handlers.get(message.event);
        if (!handlers) {
            if (message.event !== 'mem') console.debug(`${marker}: ignored unknown event ${message.event}`);
            return;
        }
        for (const handler of [...handlers]) {
            try { handler(message.data); }
            catch (error) { console.warn(`${marker}: event listener failed`, error); }
        }
    }

    private tick = (time: number, restarted: boolean, suspended: boolean): void => {
        const connection = this.connection;
        if (restarted) {
            this.spawningAt = time;
            if (connection) {
                connection.started = connection.polled = connection.heardAt = time;
                if (connection.polling) connection.pollAt = time;
                if (connection.killAt !== undefined) connection.killAt = time + 2000;
                for (const job of connection.sent.values()) job.started = job.heard = time;
            }
        }
        if (suspended) return;
        if (this.state === 'backoff' && time >= this.respawnAt) { this.spawn(); return; }
        if (this.state === 'starting' && !connection?.hello && time - this.spawningAt >= (connection ? helloMs : spawnPendingMs)) {
            this.fail('Worker hello timed out after 10 seconds', connection ? helloTimedOut(connection.endpoint) : null);
            return;
        }
        if (!connection) return;
        if (connection.killAt !== undefined) {
            // A serial worker was stuck in the request it was running; the others sent to it were waiting behind it and are
            // bystanders. Blamed alike, they failed pages that were never drawn: with a page of the 820-page biology book that hung
            // every worker it reached (a test build; a resting page's tiles go to all four at once), the four kills failed page 200,
            // the page on screen, which had only waited behind it: blank under "Page 200 could not be drawn" with Retry.
            if (time >= connection.killAt) this.crash(connection, 'Worker hung', this.runningJob(connection));
            return;
        }
        for (const job of connection.sent.values()) {
            if ((!job.paused && time - job.heard >= (this.spec.silenceMs?.[job.options.priority] ?? silence[job.options.priority]))
                || time - job.started >= (this.spec.absoluteMs ?? 120000)) {
                connection.killAt = time + 2000;
                for (const active of connection.sent.values()) this.control({ v: 1, cancel: active.id });
                return;
            }
        }
        if (connection.alive) {
            if (connection.polling && time - (connection.pollAt ?? time) >= 2000) { this.fail('Contained worker liveness check timed out'); return; }
            if (!connection.polling && time - connection.polled >= 1000) {
                connection.polling = true;
                connection.pollAt = connection.polled = time;
                const poll = ++connection.poll;
                void Promise.resolve().then(() => connection.alive!()).then(alive => {
                    if (this.connection !== connection || connection.poll !== poll) return;
                    connection.polling = false;
                    if (!alive) this.fail('Contained worker frame is no longer alive');
                }, () => {
                    if (this.connection === connection && connection.poll === poll) this.fail('Contained worker liveness check failed');
                });
            }
        }
    };

    private crash(connection: Connection, reason: string, culprit?: Job): void {
        if (this.connection !== connection) return;
        const keyed = new Set<string>();
        // A known culprit takes the whole blame: the requests merely in flight beside it did nothing wrong.
        for (const job of culprit ? [culprit] : connection.sent.values()) if (job.options.key !== undefined) keyed.add(`${job.op}\0${job.options.key}`);
        for (const key of keyed) this.poison.set(key, (this.poison.get(key) ?? 0) + 1);
        const posted = [...connection.sent.values()];
        this.state = 'recycling';
        this.disconnect();
        const poisoned = (job: Job) => job.options.key !== undefined && (this.poison.get(`${job.op}\0${job.options.key}`) ?? 0) >= 2;
        console.warn(`${marker}: ${this.spec.name}: ${reason}`);
        const died = culprit && new WorkerHostError('WorkerDied', plainText('WorkerDied', reason), true, poisoned(culprit));
        // With no culprit, every request in flight shares one cause, the crash itself, so a caller that counts crashes against
        // what it asked can count this one once (`pdf/pool/pool.ts` recordDeath).
        const crashed = died ? undefined : new WorkerHostError('WorkerCrashed', plainText('WorkerCrashed', reason), true);
        for (const job of posted) {
            if (!died) this.settle(job, new WorkerHostError('WorkerCrashed', plainText('WorkerCrashed', reason), true, poisoned(job), { cause: crashed }));
            else if (job === culprit) this.settle(job, died);
            // Caused by the culprit, so a caller that counts crashes against a request can tell this one is innocent.
            else this.settle(job, new WorkerHostError('WorkerCrashed', plainText('WorkerCrashed', reason), true, false, { cause: died }));
        }
        this.retainQueued();
        const time = now();
        const policy = this.spec.restartPolicy;
        const windowMs = policy?.windowMs ?? 60000;
        const maxFailures = policy?.maxFailures ?? 4;
        this.crashes = this.crashes.filter(t => time - t < windowMs);
        this.crashes.push(time);
        if (this.crashes.length >= maxFailures) { this.fail(`${maxFailures} worker crashes in ${windowMs}ms: ${reason}`); return; }
        const delays = policy?.delaysMs.length ? policy.delaysMs : backoff;
        const attempt = policy ? this.restartAttempts++ : this.crashes.length - 1;
        this.state = 'backoff';
        this.respawnAt = time + delays[Math.min(attempt, delays.length - 1)];
        if (this.respawnAt === time) this.spawn();
        else this.syncClock();
    }

    private disconnect(): void {
        const connection = this.connection;
        this.connection = undefined;
        if (!connection) return;
        connection.detach();
        try { connection.terminate(); } catch { /* A removed contained frame may already be gone. */ }
        workerStopped(connection.endpoint);
        for (const job of connection.sent.values()) this.retire(job);
        connection.sent.clear();
    }

    private fail(reason: string, cause?: ChunkLoadError | null): void {
        const time = now();
        this.failures = time - this.failedAt > failureMemoryMs ? 1 : this.failures + 1;
        this.failedAt = time;
        this.state = 'failed';
        console.warn(`${marker}: ${this.spec.name}: ${reason}`);
        this.failure = this.error('WorkerFailed', reason, false, cause ?? undefined);
        this.disconnect();
        this.stopClock?.();
        this.stopClock = undefined;
        for (const job of [...this.pending.values()]) this.settle(job, this.failure);
        for (const waiter of this.readyWaiters.splice(0)) waiter.reject(this.failure);
    }

    reset = (): void => {
        if (this.state !== 'failed') return;
        this.revive();
        this.spawn();
    };

    private revive(): void {
        this.failure = undefined;
        this.crashes = [];
        this.restartAttempts = 0;
        this.poison.clear();
        this.state = 'idle';
    }

    recycle = (reason: string, options: { lazy?: boolean } = {}): Promise<void> => {
        if (this.state === 'disposed') return Promise.reject(this.error('Cancelled', 'Worker disposed'));
        if (this.state === 'failed') return Promise.reject(this.failure);
        if (this.recyclePromise && !options.lazy) return this.recyclePromise;
        this.state = 'recycling';
        const posted = [...(this.connection?.sent.values() ?? [])];
        this.disconnect();
        for (const job of posted) this.cancel(job, 'Cancelled', `Worker recycled: ${reason}`);
        this.retainQueued();
        if (options.lazy && !this.pending.size) {
            this.state = 'idle';
            this.syncClock();
            const error = this.error('Cancelled', 'Worker restart deferred');
            for (const waiter of this.readyWaiters.splice(0)) waiter.reject(error);
            this.recyclePromise = undefined;
            return Promise.resolve();
        }
        const promise = this.recyclePromise ?? new Promise<void>((resolve, reject) => this.readyWaiters.push({ resolve, reject }));
        this.recyclePromise = promise;
        const clear = () => { if (this.recyclePromise === promise) this.recyclePromise = undefined; };
        void promise.then(clear, clear);
        this.spawn();
        return promise;
    };

    dispose = (): void => {
        if (this.state === 'disposed') return;
        this.state = 'disposed';
        this.disconnect();
        this.stopClock?.();
        this.stopClock = undefined;
        const error = this.error('Cancelled', 'Worker disposed');
        for (const job of [...this.pending.values()]) this.settle(job, error);
        for (const waiter of this.readyWaiters.splice(0)) waiter.reject(error);
        this.handlers.clear();
        if (clients.get(this.spec.name) === this) clients.delete(this.spec.name);
    };

    private record(job: Job, phase: 'request' | 'post' | 'settle'): void {
        if (!benchmarkPerf) return;
        const counts = this.spec.permits && this.spec.permits !== cpuGovernor ? { held: -1, queued: -1 } : workerPermitCounts();
        benchmarkPerf.recordWorkerPerf({ worker: this.spec.name, generation: job.perfGeneration ?? this.generation,
            requestId: job.id, priority: job.options.priority, phase, time: now(), requestTime: job.perfAsked!,
            postTime: job.perfPosted ?? null, inFlight: this.pending.size, permitsHeld: counts.held, permitsQueued: counts.queued });
    }

    private discard(op: string, result: unknown): void {
        try { this.spec.disposeResult?.(op, result); }
        catch (error) { console.warn(`${marker}: result disposal failed`, error); }
    }

    private restarted(): WorkerHostError { return this.error('WorkerRestarted', 'The worker restarted before this request was sent'); }
    private error(name: string, message: string, poisoned = false, cause?: ChunkLoadError): WorkerHostError {
        if (cause) return new WorkerHostError(name, cause.message, false, poisoned, { cause });
        return new WorkerHostError(name, plainText(name, message), name === 'WorkerCrashed', poisoned);
    }

}
