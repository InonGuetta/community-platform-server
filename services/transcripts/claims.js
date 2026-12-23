// @ts-check
// When an on-demand AI action (migration 039) counts as running: its claim is
// 'queued' or 'running', and fresh. Its own module so that the request that
// claims an action (aiActions.js) and the pipeline that must not run beside
// one (pipeline.js) read it the same way, without importing each other.

// A claim older than this is treated as abandoned: the worker that took it
// died, or Redis lost the job, and nothing will ever move the row. Without a
// limit the button would be refused with "already running" forever. Longer
// than the slowest real run — a multi-hour lecture's Hebrew correction is a
// few minutes — by a wide margin.
// A book scan can be longer, and renews its claim with every page it reads.
export const AI_ACTION_STALE_MINUTES = 30;

/**
 * SQL that is true while the action's claim holds, for a transcripts row — and
 * NULL, not false, for an action never asked for (status NULL): a claim asks
 * `IS NOT TRUE`.
 * @param {string} column  an action's column prefix (aiActions.js → AI_ACTIONS)
 */
export const claimHeldSql = (column) =>
  `(${column}_status IN ('queued', 'running') AND ${column}_requested_at >= NOW() - INTERVAL '${AI_ACTION_STALE_MINUTES} minutes')`;
