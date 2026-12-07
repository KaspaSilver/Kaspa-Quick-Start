import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { jobContext } from './jobcontext.js';
import { cancelJob, forgetJob } from './dockerctl.js';

/**
 * Runs the long operations the UI kicks off -- image builds, certificate
 * issuance, stack restarts -- one at a time, in the order they were asked for.
 *
 * One at a time is not a limitation to remove: these all end in `docker compose
 * up`, and two of them racing produces a container state nobody asked for. But
 * refusing the second was the wrong way to enforce it. Switching on three apps
 * meant waiting out a Rust build before being allowed to ask for the next one,
 * with a "Busy" error for trying -- and the only thing wrong with asking was
 * the timing, which a queue knows how to fix.
 */
/**
 * What the request that is starting a job asked for. Update and Rebuild buttons
 * send their work to the Update Queue (System, Update Queue) instead of a
 * full-screen log: the page stays usable, several can be lined up, and the
 * queue page shows the one running and what waits behind it. The server wraps
 * every route in this store, so `start` knows which kind it is without every
 * route passing it along.
 */
export const requestContext = new AsyncLocalStorage();

class JobRunner extends EventEmitter {
    current = null;
    queue = [];
    history = [];
    #seq = 0;
    /**
     * What jobs must wait for besides each other: a name ('a KaChat backup') or null. Set by
     * the server. A job asked for meanwhile is queued rather than refused, because routes save
     * a setting before they queue the job that applies it; refusing left it saved and never
     * applied. Whoever ends the hold calls resume().
     */
    holdWhile = () => null;

    get busy() {
        return this.current !== null && this.current.status === 'running';
    }

    /** Everything asked for and not yet finished, in the order it will run. */
    get pending() {
        return this.queue.map(({ job }) => ({
            id: job.id,
            name: job.name,
            status: job.status,
            queued: job.queued,
            queuedAt: job.queuedAt,
        }));
    }

    start(name, fn) {
        const asked = requestContext.getStore();
        const queued = asked?.queued === true;
        // Some jobs must run to the end once started (uninstalling): they can
        // leave the queue while they wait, but Cancel is refused once running.
        const noCancel = asked?.noCancel === true;
        if (queued && asked.title) name = asked.title;
        // The same thing asked for again while it is the last one waiting is one
        // job, and the latest click wins: its function replaces the waiting one,
        // because routes save new settings and capture them in `fn` (Rebuild on
        // fix-x, then fix-y, builds fix-y). Anything else lined up behind it in
        // between means the order matters (Stop, Start, Stop must end stopped),
        // so then it is a new job. Once running, asking again lines up a second
        // run, which is how to pick up a commit pushed during the first one.
        // (kachat-audits KQS-031)
        const last = this.queue[this.queue.length - 1];
        if (last && last.job.name === name) {
            last.fn = fn;
            last.job.noCancel = noCancel;
            // Asked for now, not when the job it joins was: a job that compares the time it was
            // asked for with a later change (KasSigner On, Off, On) read the first click's time
            // and took the Off for the newer wish (audit #10).
            last.job.queuedAt = new Date().toISOString();
            return last.job;
        }

        const job = {
            // Two clicks in the same millisecond used to collide, which nothing
            // noticed while only one job could exist at a time.
            id: `${Date.now().toString(36)}-${(this.#seq += 1).toString(36)}`,
            name,
            status: 'queued',
            // Sent to the Update Queue rather than watched in the overlay.
            queued,
            noCancel,
            queuedAt: new Date().toISOString(),
            startedAt: null,
            finishedAt: null,
            lines: [],
            error: null,
        };

        this.queue.push({ job, fn });
        const held = this.busy ? null : this.holdWhile();
        this.emit('queued', { ...job, ahead: this.queue.length - 1, running: this.current?.name ?? null, held });
        this.#drain();
        return job;
    }

    /**
     * Starts the next job if nothing is running. Called when one is added and
     * again when one finishes, so the queue empties itself.
     */
    #drain() {
        if (this.busy || this.holdWhile()) return;
        const next = this.queue.shift();
        if (!next) return;

        const { job, fn } = next;
        job.status = 'running';
        job.startedAt = new Date().toISOString();
        this.current = job;

        const log = (line) => {
            const text = String(line).replace(/\r/g, '').trimEnd();
            if (!text) return;
            job.lines.push(text);
            if (job.lines.length > 2000) job.lines.shift();
            this.emit('line', { jobId: job.id, line: text });
        };

        log(`> ${job.name}`);
        this.emit('start', job);

        Promise.resolve()
            .then(() => jobContext.run({ id: job.id }, () => fn(log)))
            .then(
                (result) => {
                    // A cancelled job can still finish cleanly: killing docker
                    // compose halfway through `up` leaves it having done part
                    // of the work and exiting 0. What was asked for is what
                    // this reports.
                    job.status = job.cancelled ? 'cancelled' : 'succeeded';
                    job.result = result ?? null;
                    if (job.cancelled) {
                        job.error = 'Cancelled.';
                        log('! Cancelled.');
                    }
                },
                (err) => {
                    // The error from a killed process describes the killing,
                    // not a fault. Somebody pressed cancel; say that.
                    job.status = job.cancelled ? 'cancelled' : 'failed';
                    job.error = job.cancelled ? 'Cancelled.' : err?.message || String(err);
                    log(job.cancelled ? '! Cancelled.' : `! ${job.error}`);
                },
            )
            .finally(() => {
                forgetJob(job.id);
                job.finishedAt = new Date().toISOString();
                this.emit('end', job);
                this.history.unshift({ ...job, lines: job.lines.slice(-200) });
                this.history = this.history.slice(0, 10);
                // Whatever is next starts now, not when somebody asks again.
                this.#drain();
            });
    }

    /** Starts what waited on holdWhile, once that has ended. */
    resume() {
        this.#drain();
    }

    /**
     * Stops a job, whether it has started or not.
     *
     * A queued one simply never runs. A running one has its processes killed,
     * and what it had already done stays done: a half-finished build keeps its
     * layers, a half-finished uninstall does not put back what it removed. The
     * panel says so before asking.
     */
    cancel(id) {
        const queued = this.queue.findIndex(({ job }) => job.id === id);
        if (queued !== -1) {
            const [{ job }] = this.queue.splice(queued, 1);
            job.status = 'cancelled';
            job.error = 'Cancelled before it started.';
            job.finishedAt = new Date().toISOString();
            this.history.unshift({ ...job, lines: [job.error] });
            this.history = this.history.slice(0, 10);
            this.emit('end', { ...job, pending: this.pending });
            return { cancelled: true, started: false };
        }

        if (this.current?.id !== id || this.current.status !== 'running') {
            return { cancelled: false, reason: 'That job is not running.' };
        }
        if (this.current.noCancel) {
            return { cancelled: false, reason: 'This one cannot be stopped partway: it would leave half of it behind.' };
        }

        // Marked first: whichever way the function ends after its processes
        // die, the end handler has to know this was asked for.
        const job = this.current;
        job.cancelled = true;
        const say = (line) => {
            job.lines.push(line);
            this.emit('line', { jobId: id, line });
        };
        say('Cancelling. Docker is being asked to stop.');
        // Also refuses every command the job tries after this, so a step that
        // was waiting on something else (a GitHub check) cannot go on to build.
        const killed = cancelJob(id);
        if (!killed) {
            say('Nothing was running to stop. The step in progress finishes, and nothing after it starts.');
        }
        return { cancelled: true, started: true, killed };
    }

    snapshot() {
        if (!this.current) return null;
        const { id, name, status, queued, noCancel, queuedAt, startedAt, finishedAt, error, lines } = this.current;
        return { id, name, status, queued, noCancel, queuedAt, startedAt, finishedAt, error, lines: lines.slice(-400), pending: this.pending };
    }

    /** Everything the Update Queue page shows: running, waiting, and the last ten finished. */
    view() {
        const current = this.busy ? this.snapshot() : null;
        return {
            current,
            held: current ? null : this.holdWhile(),
            pending: this.pending,
            history: this.history.map(({ id, name, status, queued, queuedAt, startedAt, finishedAt, error, lines }) => ({
                id,
                name,
                status,
                queued,
                queuedAt,
                startedAt,
                finishedAt,
                error,
                lines,
            })),
        };
    }
}

export const jobs = new JobRunner();
