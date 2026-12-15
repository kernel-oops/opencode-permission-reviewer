import { test } from "node:test"
import assert from "node:assert/strict"
import plugin, { parseDecision, readConfig } from "../src/index.js"

const options = { model: { providerID: "example", id: "reviewer" }, timeoutMs: 1000 }
const short = { ...options, timeoutMs: 30 }
const ask = { text: '{"decision":"ask"}' }
const event = () => ({ effect: "ask", action: "shell", resources: ["echo hello"], metadata: { command: "echo hello", cwd: "/workspace" } })
async function host(generate, config = options) {
  let callback, disposed = false, calls = 0
  const cleanup = await plugin.setup({
    options: config,
    permission: { hook: async (name, cb) => { assert.equal(name, "evaluate"); callback = cb; return { dispose: async () => { disposed = true } } } },
    experimental: { generate: { text: (...args) => { calls++; return generate(...args) } } },
  })
  return { run: callback, cleanup, disposed: () => disposed, calls: () => calls }
}
function denied(e, message) {
  assert.equal(e.effect, "deny")
  assert.equal(e.message, message)
}
async function batch(h) {
  const requests = Array.from({ length: 4 }, event)
  await Promise.all(requests.map(h.run))
  return requests
}

test("explicit model, bounded timeout and policy are mandatory", () => {
  for (const config of [{}, { model: {} }, { ...options, timeoutMs: Infinity }, { ...options, timeoutMs: 0 }, { ...options, policy: "" }]) assert.throws(() => readConfig(config))
  assert.deepEqual(readConfig(options).model, options.model)
})
test("strict exact decision grammar rejects malformed and duplicate keys", () => {
  assert.equal(parseDecision(' {"decision": "ask"}\n'), "ask")
  for (const value of ['{"decision":"allow"}', '{"decision":"ask","extra":1}', '{"decision":"ask","decision":"deny"}', '```{"decision":"ask"}```', "null", {}, "x".repeat(257)]) assert.throws(() => parseDecision(value))
})
test("ask stays human; generation receives only bounded action data", async () => {
  const h = await host(async (input, requestOptions) => {
    assert.deepEqual(input.model, options.model)
    assert.ok(requestOptions.signal instanceof AbortSignal)
    assert.ok(input.prompt.includes('"command":"echo hello"'))
    assert.ok(!input.prompt.includes("secret-transcript"))
    return ask
  })
  const e = { ...event(), sessionID: "secret-transcript", message: "host message" }
  await h.run(e)
  assert.equal(h.calls(), 1)
  assert.equal(e.effect, "ask")
  assert.equal(e.message, "host message")
  await h.cleanup(); assert.ok(h.disposed())
})
test("model deny vetoes", async () => {
  const h = await host(async () => ({ text: '{"decision":"deny"}' }))
  const e = event(); await h.run(e)
  denied(e, "Permission review model vetoed this request.")
  await h.cleanup()
})
test("static deny and existing allow are untouched", async () => {
  const h = await host(() => ask)
  for (const effect of ["allow", "deny"]) {
    const e = { ...event(), effect, message: "host message" }
    await h.run(e)
    assert.deepEqual(e, { ...event(), effect, message: "host message" })
  }
  assert.equal(h.calls(), 0)
  await h.cleanup()
})
test("invalid config and invalid or oversized inputs never reach the provider", async () => {
  const bad = await host(() => ask, { policy: "secret policy" })
  const e = event(); await bad.run(e)
  denied(e, "Invalid permission reviewer configuration.")
  assert.equal(bad.calls(), 0)
  await bad.cleanup()

  const h = await host(() => ask)
  const circular = event()
  circular.metadata.secret = circular
  await h.run(circular)
  denied(circular, "Invalid permission review input.")
  const big = { ...event(), resources: ["secret" + "é".repeat(16384)] }
  await h.run(big)
  denied(big, "Permission review input exceeds 32 KiB.")
  assert.equal(h.calls(), 0)
  for (const request of await batch(h)) assert.equal(request.effect, "ask")
  assert.equal(h.calls(), 4)
  await h.cleanup()
})
test("invalid responses give a fixed denial without provider output", async () => {
  for (const result of [{ text: '{"decision":"allow"}' }, { text: "secret reply" }, { text: "x".repeat(257) }, null]) {
    const h = await host(() => result)
    const e = event(); await h.run(e)
    denied(e, "Invalid permission review response.")
    await h.cleanup()
  }
})
test("synchronous throws and asynchronous rejections release capacity without leaking errors", async () => {
  for (const fail of [() => { throw new Error("secret error") }, async () => { throw new Error("secret error") }]) {
    const h = await host(() => h.calls() === 1 ? fail() : ask)
    const e = { ...event(), resources: ["secret request"] }
    await h.run(e)
    denied(e, "Permission review provider failed.")
    for (const request of await batch(h)) assert.equal(request.effect, "ask")
    assert.equal(h.calls(), 5)
    await h.cleanup()
  }
})
test("cleanup before queued dispatch prevents this and subsequent calls", async () => {
  const h = await host(() => ask)
  const e = event()
  const pending = h.run(e)
  await h.cleanup()
  await pending
  denied(e, "Permission review cancelled.")
  const later = event(); await h.run(later)
  denied(later, "Permission review cancelled.")
  assert.equal(h.calls(), 0)
})
function blockPastDeadline() {
  // Prevent the timer firing until after the promise callbacks run.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, short.timeoutMs * 2)
}
test("deadline before dispatch prevents generation even when the timer is delayed", async () => {
  const h = await host(() => ask, short)
  const e = event()
  const pending = h.run(e)
  blockPastDeadline()
  await pending
  denied(e, "Permission review timed out.")
  assert.equal(h.calls(), 0)
  await h.cleanup()
})
test("late ask after a blocked event loop times out and aborts before the timer runs", async () => {
  let signal
  const h = await host((_, opts) => {
    signal = opts.signal
    blockPastDeadline()
    return ask
  }, short)
  const e = event(); await h.run(e)
  denied(e, "Permission review timed out.")
  assert.ok(signal.aborted)
  await h.cleanup()
})
test("reading a delayed response cannot bypass the deadline", async () => {
  const h = await host(() => ({ get text() { blockPastDeadline(); return ask.text } }), short)
  const e = event(); await h.run(e)
  denied(e, "Permission review timed out.")
  await h.cleanup()
})
test("concurrency saturation and unload fail closed", async () => {
  const signals = []
  const h = await host((_, { signal }) => {
    signals.push(signal)
    return new Promise(() => {})
  }, { ...options, timeoutMs: 60000 })
  const requests = Array.from({ length: 4 }, event)
  const promises = requests.map(e => h.run(e))
  const excess = event(); await h.run(excess)
  denied(excess, "Permission reviewer at capacity.")
  assert.equal(h.calls(), 4)
  await h.cleanup(); await Promise.all(promises)
  for (const signal of signals) assert.ok(signal.aborted)
  for (const e of requests) denied(e, "Permission review cancelled.")
})
test("an abort-aware provider releases capacity on rejection", async () => {
  const h = await host((_, { signal }) => {
    if (h.calls() > 4) return ask
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("secret abort"))))
  }, short)
  for (const e of await batch(h)) denied(e, "Permission review timed out.")
  await new Promise(setImmediate)
  for (const e of await batch(h)) assert.equal(e.effect, "ask")
  assert.equal(h.calls(), 8)
  await h.cleanup()
})
for (const settlement of ["fulfilment", "rejection"]) {
  test(`after four timeouts one late ${settlement} releases exactly one slot`, async () => {
    const pending = []
    const h = await host((_, { signal }) => {
      const call = Promise.withResolvers()
      pending.push({ ...call, signal })
      return call.promise
    }, short)
    const timedOut = await batch(h)
    for (const e of timedOut) denied(e, "Permission review timed out.")
    for (const call of pending) assert.ok(call.signal.aborted)
    const excess = event(); await h.run(excess)
    denied(excess, "Permission reviewer at capacity.")
    assert.equal(h.calls(), 4)

    if (settlement === "fulfilment") pending[0].resolve(ask)
    else pending[0].reject(new Error("secret late rejection"))
    await new Promise(setImmediate)
    const next = event()
    const review = h.run(next)
    const blocked = event(); await h.run(blocked)
    denied(blocked, "Permission reviewer at capacity.")
    assert.equal(h.calls(), 5)
    pending[4].resolve(ask)
    await review
    assert.equal(next.effect, "ask")
    for (const e of timedOut) denied(e, "Permission review timed out.")
    await h.cleanup()
  })
}
