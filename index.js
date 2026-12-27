/**
 * Archived Session Cleaner — Host half.
 *
 * DSH 0.4 ships permanent Session deletion on the Workspace registry
 * (`workspaceRegistry.deleteSession`): it stops and releases live Sessions,
 * removes the stored history of the Session and its subagent and
 * side-conversation descendants, and drops every registry reference. This
 * plugin adds the archive-only guard, a confirmation UI, projection-cache
 * cleanup and the `delete_archived_sessions` agent tool over that operation.
 *
 * The same operation backs two callers: the sidebar UI (through the
 * package-owned HTTP route) and the `delete_archived_sessions` agent tool.
 */
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Package-owned route the Client half posts to. */
const ROUTE = '/dsh-plugin/archived-sessions'
const MAX_BODY_BYTES = 64 * 1024
/** Session ids are filesystem segments, so only these units are accepted. */
const SAFE_ID = /^[A-Za-z0-9._-]{1,200}$/

/**
 * Resolve `$DSH_HOME`, matching the harness convention: a non-blank
 * `DSH_HOME` wins, otherwise `~/.dsh`.
 * @returns the configured harness home directory.
 */
function harnessHome() {
  const configured = process.env.DSH_HOME?.trim()
  return configured !== undefined && configured.length > 0 ? configured : join(homedir(), '.dsh')
}

/**
 * The projection cache stores one `<sessionId>.json` per Session; a stale
 * entry is harmless but it is part of the Session's footprint.
 * @param id - session id.
 * @returns the cache file path.
 */
function projectionCacheFile(id) {
  return join(harnessHome(), 'storages', 'session_projcache', 'sessions', `${id}.json`)
}

/**
 * Drop one Session's projection-cache entry after its stored history is gone.
 * The official deletion owns the log directory; the cache lives in a separate
 * domain and is not covered by it. An unsafe id never reaches the filesystem.
 * @param id - session id.
 */
async function removeProjectionCache(id) {
  if (!SAFE_ID.test(id)) return
  await rm(projectionCacheFile(id), { force: true }).catch(() => {})
}

/**
 * Normalize a required caller-supplied id list. Every entry point names the
 * sessions it acts on: there is deliberately no "all archived" shorthand, so
 * no single call can wipe the whole archive set.
 * @param value - raw request value.
 * @returns the deduplicated, non-empty id list.
 */
function requireIds(value) {
  if (!Array.isArray(value)) throw new Error('sessionIds must be an array of strings')
  const ids = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) throw new Error('sessionIds must contain non-empty strings')
    if (!ids.includes(item)) ids.push(item)
  }
  if (ids.length === 0) throw new Error('at least one session id is required')
  return ids
}

/**
 * Select archived targets out of the requested ids.
 * @param archived - registry-global archive set.
 * @param requested - requested ids.
 * @returns selected targets plus ids ignored because they are not archived.
 */
function selectTargets(archived, requested) {
  const known = new Set(archived)
  return {
    targets: requested.filter((id) => known.has(id)),
    ignored: requested.filter((id) => !known.has(id)),
  }
}

/**
 * Collect the Sessions a permanent deletion removes beneath the given roots:
 * children whose `origin` is `subagent` or `side`, walked through
 * `parentSession`. Ordinary forks carry their own user history and stay out;
 * the rule mirrors the registry's own deletion set.
 * @param snapshots - stored Session snapshots.
 * @param roots - Session ids whose descendants are wanted.
 * @returns descendant ids in breadth-first order.
 */
function deletionDescendants(snapshots, roots) {
  const children = new Map()
  for (const snapshot of snapshots) {
    const header = snapshot.header
    if (header.origin !== 'subagent' && header.origin !== 'side') continue
    const parent = header.parentSession
    if (parent === undefined) continue
    const key = String(parent)
    const list = children.get(key)
    if (list === undefined) children.set(key, [String(header.id)])
    else list.push(String(header.id))
  }
  const result = []
  const seen = new Set(roots.map(String))
  const queue = [...seen]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const child of children.get(current) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      result.push(child)
      queue.push(child)
    }
  }
  return result
}

/**
 * Resolve the services the operation needs and build its plan.
 * @param ctx - plugin context.
 * @param requestedIds - requested ids; must name at least one session.
 * @returns the plan shared by preview and delete.
 */
async function collectPlan(ctx, requestedIds) {
  const ids = requireIds(requestedIds)
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) throw new Error('the workspace registry is unavailable in this profile')
  if (typeof registry.deleteSession !== 'function') {
    throw new Error('this session registry does not support permanent session deletion (requires DSH 0.4+)')
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) throw new Error('session storage is unavailable in this profile')
  const archived = registry.archivedSessionIds.map(String)
  const { targets, ignored } = selectTargets(archived, ids)
  const snapshots = await persistence.list()
  const families = new Map()
  for (const target of targets) families.set(target, deletionDescendants(snapshots, [target]))
  return { registry, persistence, archived, targets, families, ignored }
}

/**
 * Describe what a delete would remove without writing anything.
 * @param ctx - plugin context.
 * @param requestedIds - normalized requested ids.
 * @returns counts for the confirmation dialog.
 */
export async function previewArchivedSessions(ctx, requestedIds) {
  const plan = await collectPlan(ctx, requestedIds)
  let descendants = 0
  for (const target of plan.targets) {
    descendants += (plan.families.get(target) ?? []).length
  }
  return {
    archived: plan.archived.length,
    targets: plan.targets.length,
    descendants,
    ignored: plan.ignored,
  }
}

/**
 * Permanently delete archived Sessions through the registry's own deletion:
 * it stops and releases live Sessions, removes the Session and its subagent
 * and side-conversation descendants, and updates the workspace accounting and
 * archive set. The projection cache is cleaned here afterwards.
 *
 * @param ctx - plugin context.
 * @param requestedIds - normalized requested ids.
 * @returns the per-id outcome.
 */
export async function deleteArchivedSessions(ctx, requestedIds) {
  const plan = await collectPlan(ctx, requestedIds)
  const deleted = []
  const descendantsDeleted = []
  const skipped = []
  const failed = []

  for (const target of plan.targets) {
    let gone
    try {
      gone = (await plan.registry.deleteSession(target)).map(String)
      if (!gone.includes(target)) throw new Error('the registry did not report the session as deleted')
    } catch (error) {
      failed.push({ id: target, error: error instanceof Error ? error.message : String(error) })
      continue
    }
    deleted.push(target)
    for (const id of gone) {
      if (id !== target) descendantsDeleted.push(id)
      await removeProjectionCache(id)
      // The Client catalog drops a row on `api-session/removed`; a cold
      // deletion emits no session disposal, so announce it for every id gone.
      try {
        ctx.emit('api-session/removed', id)
      } catch {
        /* a listener failure must not turn a completed deletion into a failure */
      }
    }
  }

  return {
    deleted,
    descendantsDeleted,
    skipped,
    failed,
    ignored: plan.ignored,
  }
}

/**
 * Read a bounded JSON request body.
 * @param req - HTTP request.
 * @returns the parsed body.
 */
async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) throw new Error('request body is too large')
    chunks.push(chunk)
  }
  if (total === 0) return {}
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('request body must be an object')
  return parsed
}

/**
 * Answer one request with JSON.
 * @param res - HTTP response.
 * @param status - status code.
 * @param body - JSON-serializable body.
 */
function sendJson(res, status, body) {
  const data = Buffer.from(JSON.stringify(body))
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(data.length),
    'cache-control': 'no-store',
  })
  res.end(data)
}

/**
 * Refuse a request that did not originate from this page. The route is local
 * and unauthenticated by construction, so a cross-origin caller is the one
 * case worth rejecting.
 * @param req - HTTP request.
 * @returns whether the request is a same-origin browser request.
 */
function sameOrigin(req) {
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

/**
 * Register the sidebar's HTTP entry point and the agent tool.
 * @param ctx - plugin context.
 */
export function apply(ctx) {
  const operations = {
    preview: (ids) => previewArchivedSessions(ctx, ids),
    delete: (ids) => deleteArchivedSessions(ctx, ids),
  }

  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer
    webCtx.effect(
      () =>
        webServer.register({
          kind: 'exact',
          path: ROUTE,
          // The Client half posts from the authenticated page itself; the route
          // authenticates nothing and is guarded by its own same-origin check.
          auth: 'anonymous',
          handler: async (req, res) => {
            if (!sameOrigin(req)) {
              sendJson(res, 403, { ok: false, error: 'cross-origin request refused' })
              return
            }
            if (req.method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            let body
            try {
              body = await readJsonBody(req)
            } catch (error) {
              sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
              return
            }
            let ids
            try {
              ids = requireIds(body.sessionIds)
            } catch (error) {
              sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
              return
            }
            try {
              if (body.action === 'preview') {
                sendJson(res, 200, { ok: true, preview: await operations.preview(ids) })
                return
              }
              if (body.action === 'delete') {
                sendJson(res, 200, { ok: true, result: await operations.delete(ids) })
                return
              }
              sendJson(res, 400, { ok: false, error: 'action must be "preview" or "delete"' })
            } catch (error) {
              sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
            }
          },
        }),
      'archived-session-cleaner:route',
    )
  })

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(
      () =>
        toolCtx.tools.register({
          name: 'delete_archived_sessions',
          description:
            'Permanently delete ONE archived session, using DSH\'s own session deletion. sessionId is required and must be the exact id the user provided — this tool never deletes every archived session at once, and an id must never be guessed. Only archived sessions can be deleted; an id that is not archived is ignored. A running or loaded session is stopped and released first. Subagent and side-conversation session logs beneath the session are deleted with it; forks and other sessions are never touched. This is irreversible.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              sessionId: {
                type: 'string',
                description: 'The archived session to delete, exactly as the user provided it (the archived row offers Copy Session ID). Required; there is no "delete all archived sessions" mode.',
              },
            },
            required: ['sessionId'],
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                deleted: { type: 'array', items: { type: 'string' } },
                descendantsDeleted: { type: 'array', items: { type: 'string' } },
                skipped: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      id: { type: 'string' },
                      reason: { type: 'string' },
                    },
                  },
                },
                failed: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      id: { type: 'string' },
                      error: { type: 'string' },
                    },
                  },
                },
                ignored: { type: 'array', items: { type: 'string' } },
              },
            },
            render(_args, value) {
              const lines = [`Deleted ${value.deleted.length} archived session(s) and ${value.descendantsDeleted.length} subagent/side-conversation log(s).`]
              if (value.skipped.length > 0) lines.push(`Skipped: ${value.skipped.map((entry) => `${entry.id} (${entry.reason})`).join(', ')}`)
              if (value.failed.length > 0) lines.push(`Failed: ${value.failed.map((entry) => `${entry.id} (${entry.error})`).join(', ')}`)
              if (value.ignored.length > 0) lines.push(`Not archived, left untouched: ${value.ignored.join(', ')}`)
              return [{ type: 'text', text: lines.join('\n') }]
            },
          },
          async execute(args) {
            const sessionId = args !== null && typeof args === 'object' ? args.sessionId : undefined
            if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('sessionId is required')
            return await operations.delete([sessionId])
          },
        }),
      'archived-session-cleaner:tool',
    )
  })
}
