// The simulator of an analyzer that listens for the receiver.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { TestContext } from 'node:test'
import { describe, it } from 'node:test'

import type { Simulator, SimulatorOptions } from '../src/simulator.ts'
import { createSimulator } from '../src/simulator.ts'
import { collect, simulatorProfile, until } from './demo.ts'
import { fixture, message, textLine } from './support.ts'

/** Long enough that a test which has to sit it out fails on its own `until` first. */
const NEVER_MS = 60_000

interface Analyzer {
  simulator: Simulator
  outDir: string
  output: () => string
}

/** The synthetic analyzer, listening on a port of its own choice unless told otherwise. Closed after the test. */
const analyzer = (t: TestContext, options: Partial<SimulatorOptions> = {}): Analyzer => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'devkit-listen-'))
  const source = path.join(root, 'fixtures', 'session.jsonl')
  const outDir = path.join(root, 'captures', 'simulate')
  const out = collect()

  mkdirSync(path.dirname(source), { recursive: true })
  writeFileSync(source, fixture(
    textLine(message({ controlId: 'CTRL-1' }), 0),
    textLine(message({ controlId: 'CTRL-2', patientId: 'PX-2', petName: 'Blorptooth' }), 10),
    textLine(message({ controlId: 'CTRL-3', pid: null }), 10),
  ))

  const simulator = createSimulator(simulatorProfile(root, { kind: 'listen' }), {
    host: '',
    port: 0,
    source,
    outDir,
    gapMs: 0,
    ackTimeoutMs: 2000,
    chunkBytes: 0,
    chunkGapMs: 0,
    patientId: undefined,
    fresh: false,
    holdSeconds: 0,
    retryMs: 0,
    probeMs: 0,
    preSendMs: 0,
    closeAfterAckMs: 0,
    connectWaitMs: NEVER_MS,
    ...options,
  }, { stdout: out.stream, stderr: out.stream, isTTY: false })

  t.after(() => simulator.finish())

  return { simulator, outDir, output: out.text }
}

const canConnect = (port: number): Promise<boolean> => new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1')

  socket.once('connect', () => { socket.destroy(); resolve(true) })
  socket.once('error', () => resolve(false))
})

describe('listening simulator, nobody connects', () => {
  it('does not wait at all with a wait of 0', async (t) => {
    const a = analyzer(t, { connectWaitMs: 0 })

    await a.simulator.start()
    await a.simulator.run('1')
    assert.match(a.output(), /a send does not wait for it/)
    assert.match(a.output(), /message #1 not sent: no receiver is connected/)
    assert.equal(a.output().includes('waiting up to'), false)
  })

  it('ends a wait when finished: the send counts as failed and nothing is left listening', async (t) => {
    const a = analyzer(t)

    await a.simulator.start()

    const sending = a.simulator.run('1 2')

    await until(() => a.output().includes('no receiver is connected'))

    const summary = await a.simulator.finish()

    await sending
    assert.equal(summary.exitCode, 1)
    assert.equal(summary.stats.connectFailed, 1)
    assert.match(a.output(), /message #1 not sent: no receiver is connected\n[^\n]+the other 1 message\(s\) of this command were not tried\n[^\n]*\n[^\n]+== Summary ==/)
    assert.equal(await canConnect(a.simulator.port), false)
  })
})

describe('listening simulator, start-up', () => {
  it('listens on this machine only and waits 90 s unless told otherwise', async (t) => {
    const a = analyzer(t, { bind: undefined, connectWaitMs: undefined })

    await a.simulator.start()
    assert.match(a.output(), /Settings: listening on 127\.0\.0\.1:\d+ for the receiver to connect; a send waits up to 90000 ms for it;/)
    assert.equal(a.output().includes('any machine on the network'), false)
  })

  it('names this machine\'s addresses and warns when it listens on every network', async (t) => {
    const a = analyzer(t, { bind: '0.0.0.0' })

    await a.simulator.start()
    assert.match(a.output(), /listening on 0\.0\.0\.0:\d+/)
    assert.match(a.output(), /This machine's addresses: /)
    assert.match(a.output(), /! any machine on the network can connect and receives what this run sends, personal data included/)
  })

  it('explains a port that is already in use, without leaving a log behind', async (t) => {
    const first = analyzer(t)

    await first.simulator.start()

    const second = analyzer(t, { port: first.simulator.port })

    await assert.rejects(second.simulator.start(), new RegExp(`port ${first.simulator.port} is already in use .* choose another --port`))
    assert.equal(second.output(), '')
    assert.deepEqual(readdirSync(second.outDir), [])
  })

  it('explains an address it cannot listen on', async (t) => {
    // 192.0.2.0/24 is reserved for documentation, so no machine has this address.
    await assert.rejects(analyzer(t, { bind: '192.0.2.1' }).simulator.start(), /could not listen on 192\.0\.2\.1:0: /)
  })
})
