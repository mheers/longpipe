// Regression test: EffectsPipeline.whenOperational() under a terminated
// controller.
//
// A worker kill can leave the pipeline in status 'running' while the
// controller is already terminated and the 'operational' deferred has settled.
// The control call then queues on `this.op.promise`, which resolves at once,
// and the for(;;) loop re-runs in a microtask: no macrotask (not even a timer)
// ever runs, the renderer main thread spins, and the tab freezes.
//
// The wall-clock guard is this Playwright test's timeout, enforced in Node: a
// timer inside the page could not fire against the pre-fix loop, so it would
// hang the runner instead of failing. Every page-side step below is bounded by
// that timeout.
import { test, expect } from '@playwright/test'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('../../src', import.meta.url))
const QUEUE_MS = 500

test('a control call under a terminated controller yields and rejects, never spins', async ({ page }) => {
  test.setTimeout(20_000)
  await page.goto('/')

  const result = await page.evaluate(async ({ src, queueMs }) => {
    // Load the working tree through Vite (the same src/ the example compiles).
    const [{ Pipeline }, { TUNING }] = await Promise.all([
      import(`/@fs${src}/pipeline/index.ts`),
      import(`/@fs${src}/pipeline/tuning.ts`),
    ])
    TUNING.queueTimeoutMs = queueMs

    // The state a worker kill can leave behind: running, controller gone, and
    // the deferred the loop races already resolved.
    const pipeline = Object.create(Pipeline.prototype)
    pipeline.status = 'running'
    pipeline.controller = { isTerminated: true }
    pipeline.op = { promise: Promise.resolve(), settled: true }
    const errors = []
    pipeline.opts = { onError: (e) => errors.push(e.type) }

    // Queued before the control call: it must run while that call is pending.
    let macrotaskRan = false
    const tick = new Promise((resolve) => setTimeout(() => { macrotaskRan = true; resolve() }, 0))

    const started = performance.now()
    const call = pipeline.setBackground('none').then(
      () => ({ resolved: true }),
      (e) => ({ resolved: false, name: e?.name, type: e?.type, message: String(e?.message ?? e) }),
    )

    await tick
    const outcome = await call
    return { macrotaskRan, outcome, elapsedMs: performance.now() - started, errors }
  }, { src: SRC, queueMs: QUEUE_MS })

  expect(result.macrotaskRan, 'the control call did not yield to a macrotask').toBe(true)
  expect(result.outcome.resolved).toBe(false)
  expect(result.outcome.name).toBe('LongpipeError')
  // Either the queued call times out, or it fails fast while the pipeline is
  // not operational. Both are typed LongpipeErrors; a spin is neither.
  expect(['control-timeout', 'control-failed']).toContain(result.outcome.type)
  // The spec bound is the queue timeout; the 1 s above it absorbs timer
  // scheduling jitter under load (the old 5 s bound let a 4 s regression pass).
  expect(result.elapsedMs).toBeLessThan(QUEUE_MS + 1_000)
  if (result.outcome.type === 'control-timeout') {
    // It waited out the recovery window instead of failing on the stale deferred.
    expect(result.elapsedMs).toBeGreaterThanOrEqual(QUEUE_MS - 100)
  }
  expect(result.errors).toContain(result.outcome.type)
  console.log(`whenOperational: ${result.outcome.type} after ${Math.round(result.elapsedMs)} ms (queue ${QUEUE_MS} ms)`)
})
