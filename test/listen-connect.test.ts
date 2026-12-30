// The roles of loopback.test.ts reversed: the simulator (the analyzer) listens, and the capture (the
// receiver) connects to it. The mechanics must hold in this direction too, and this direction has its
// own: a send waits for a receiver, the receiver decides when to come back, several can be connected.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { TestContext } from 'node:test'
import { describe, it } from 'node:test'

import type { CaptureConnection } from '@nxvet/nxst-plugin-devkit'

import type { Capture, CaptureOptions, CaptureProfile } from '../src/capture.ts'
import { createCapture } from '../src/capture.ts'
import { messagesFromFixture } from '../src/fixture.ts'
import type { Simulator, SimulatorOptions } from '../src/simulator.ts'
import { createSimulator } from '../src/simulator.ts'
import { PII, captureProfile, collect, files, freePort, simulatorProfile, until } from './demo.ts'
import { fixture, message, steps, textLine } from './support.ts'

/** Long enough that a test which has to sit it out fails on its own `until` first. */
const NEVER_MS = 60_000

const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

interface Analyzer {
  simulator: Simulator
  outDir: string
  output: () => string
  sentFiles: () => Buffer[]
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

  return { simulator, outDir, output: out.text, sentFiles: () => files(outDir, 'sent-') }
}

interface Receiver {
  capture: Capture
  outDir: string
  output: () => string
  rawFiles: () => Buffer[]
}

const CONNECT: CaptureConnection = { kind: 'connect', retryMs: 20, replayWaitMs: 700 }

/** A capture that connects to `port`, as the receiver does. Stopped after the test. */
const receiver = (t: TestContext, port: number, options: Partial<CaptureOptions> = {}, profile: Partial<CaptureProfile> = {}): Receiver => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'devkit-connect-'))
  const outDir = path.join(root, 'captures', 'capture')
  const out = collect()
  const capture = createCapture({ ...captureProfile(root), connection: CONNECT, ...profile }, {
    port,
    host: '127.0.0.1',
    outDir,
    sendAck: true,
    ackCode: undefined,
    ackDelayMs: 0,
    closeAfterAck: false,
    redact: true,
    switches: new Set(),
    ...options,
  }, { stdout: out.stream, stderr: out.stream, isTTY: false })

  t.after(() => capture.stop())

  return { capture, outDir, output: out.text, rawFiles: () => files(outDir, 'raw-') }
}

/** The lines without their timestamps. */
const unstamped = (text: string): string[] => text.split('\n').map((line) => line.replace(/^\[[^\]]+\] /, ''))

const lineWith = (text: string, start: string): string | undefined => unstamped(text).find((line) => line.startsWith(start))

const canConnect = (port: number): Promise<boolean> => new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1')

  socket.once('connect', () => { socket.destroy(); resolve(true) })
  socket.once('error', () => resolve(false))
})

describe('loopback, the receiver connects to the analyzer', () => {
  it('sends captured bytes unchanged, matches every ACK, words the output for this model, and keeps personal data out of it', async (t) => {
    const a = analyzer(t)

    await a.simulator.start()
    assert.notEqual(a.simulator.port, 0, 'the port actually bound is known once started')

    const r = receiver(t, a.simulator.port)

    assert.deepEqual(await r.capture.start(), { port: a.simulator.port })
    await until(() => a.simulator.stats.opened === 1)
    await a.simulator.run('a')
    await until(() => a.simulator.stats.matchedOk === 3)
    await a.simulator.run('r')
    await until(() => a.simulator.stats.matchedOk === 4)

    const summary = await a.simulator.finish()
    const captured = await r.capture.stop()

    assert.equal(summary.exitCode, 0)
    assert.equal(a.simulator.stats.opened, 1, 'one connection carries every message')
    assert.equal(r.rawFiles().length, 4)
    assert.deepEqual(r.rawFiles(), a.sentFiles(), 'the receiver got exactly the bytes the simulator wrote')
    assert.deepEqual(r.capture.stats.acks, { AA: 4 })
    assert.equal(r.capture.stats.resends, 1)

    const settings = lineWith(a.output(), 'Settings: ') ?? ''

    assert.ok(settings.startsWith(`Settings: listening on 127.0.0.1:${a.simulator.port} for the receiver to connect; a send waits up to ${NEVER_MS} ms for it; ACK timeout`), settings)
    assert.match(a.output(), /▶ connection #1 from the receiver at 127\.0\.0\.1:\d+ \(1 open\)/)
    assert.match(a.output(), /connections: 1 opened by the receiver; closed by us 0/)
    assert.match(a.output(), /sent 4: accepted 4, .*, no receiver connected 0, lost on close 0/)
    assert.equal(/reconnect|could not connect/.test(a.output()), false, 'nothing suggests that the simulator connects')
    assert.match(r.output(), /▶ connection #1 to 127\.0\.0\.1:\d+ \(1 open\)/)

    const text = captured.fixture?.text ?? ''

    assert.deepEqual(messagesFromFixture(text).messages.length, 4)

    for (const value of PII) {
      assert.equal(a.output().includes(value), false, `${value} must not appear in the simulator output`)
      assert.equal(r.output().includes(value), false, `${value} must not appear in the capture output`)
      assert.equal(text.includes(value), false, `${value} must not appear in the fixture`)
    }
  })

  it('lets a send wait for the receiver, and sends the moment it connects', async (t) => {
    const a = analyzer(t)

    await a.simulator.start()

    const sending = a.simulator.run('1 2')

    await until(() => a.output().includes('no receiver is connected'))
    assert.match(a.output(), new RegExp(`no receiver is connected: waiting up to ${NEVER_MS} ms for it to connect to 127\\.0\\.0\\.1:${a.simulator.port}`))

    const r = receiver(t, a.simulator.port)

    await r.capture.start()
    await sending
    await until(() => a.simulator.stats.matchedOk === 2)
    assert.equal((await a.simulator.finish()).exitCode, 0)
    assert.equal(a.output().split('no receiver is connected').length - 1, 1, 'the second message found the connection open')
  })

  it('sends again after c or k once the receiver has reconnected, and says why n is not available', async (t) => {
    const a = analyzer(t)

    await a.simulator.start()

    const r = receiver(t, a.simulator.port)

    await r.capture.start()
    await a.simulator.run('1')
    await until(() => a.simulator.stats.matchedOk === 1)
    await a.simulator.run('k')
    await a.simulator.run('2')
    await until(() => a.simulator.stats.matchedOk === 2)
    await a.simulator.run('c')
    await a.simulator.run('3')
    await until(() => a.simulator.stats.matchedOk === 3)
    await a.simulator.run('n')

    assert.match(a.output(), /not available for the listen connection model: the receiver opens the connections/)
    assert.equal((await a.simulator.finish()).exitCode, 0)
    assert.equal(a.simulator.stats.closedByUs, 2)

    const captured = await r.capture.stop()

    assert.equal(r.capture.stats.connections, 3)
    assert.deepEqual(r.rawFiles(), a.sentFiles())

    const replay = steps(captured.fixture?.text ?? '')

    assert.equal(replay.some((step) => step.event === 'connection'), false, 'the plugin connects by itself in a replay')
    assert.deepEqual(replay.filter((step) => step.delayMs as number >= 700).map((step) => Object.keys(step)), [['delayMs'], ['delayMs']], 'one pause before each later connection')

    const read = messagesFromFixture(captured.fixture?.text ?? '')

    assert.equal(read.connections, 3)
    assert.deepEqual(read.messages.map((entry) => entry.connection), [1, 2, 3])
  })

  it('sends on the newest connection, and on the one still open when that one closes', async (t) => {
    const a = analyzer(t)

    await a.simulator.start()

    const [older, newer] = [receiver(t, a.simulator.port), receiver(t, a.simulator.port)]

    await older.capture.start()
    await until(() => a.simulator.stats.opened === 1)
    await newer.capture.start()
    await until(() => a.simulator.stats.opened === 2)
    assert.match(a.output(), /\(2 open; messages now go to this one\)/)

    await a.simulator.run('1')
    await until(() => a.simulator.stats.matchedOk === 1)
    assert.deepEqual([older.capture.stats.frames, newer.capture.stats.frames], [0, 1])

    await newer.capture.stop()
    await until(() => a.simulator.stats.closedByPeer === 1)
    await a.simulator.run('2')
    await until(() => a.simulator.stats.matchedOk === 2)
    assert.deepEqual([older.capture.stats.frames, newer.capture.stats.frames], [1, 1])
    assert.equal((await a.simulator.finish()).exitCode, 0)
  })

  it('gives up on a receiver that does not connect, tries no other message of the command, and goes on from there later', async (t) => {
    const a = analyzer(t, { connectWaitMs: 40 })

    await a.simulator.start()
    await a.simulator.run('a')
    assert.match(a.output(), /message #1 not sent: the receiver did not connect within 40 ms/)
    assert.match(a.output(), /the other 2 message\(s\) of this command were not tried/)
    assert.equal(a.simulator.stats.connectFailed, 1)

    const r = receiver(t, a.simulator.port)

    await r.capture.start()
    await until(() => a.simulator.stats.opened === 1)
    await a.simulator.run('s')
    await a.simulator.run('a')
    await until(() => a.simulator.stats.matchedOk === 3)
    assert.match(a.output(), /sending the remaining 2 message\(s\), #2 to #3/)

    const summary = await a.simulator.finish()

    assert.equal(summary.exitCode, 1, 'the send that failed still fails the run')
    assert.match(a.output(), /sent 4: accepted 3, .*, no receiver connected 1/)
  })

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

  it('stopWaiting ends the wait and every later one, but still sends to a receiver that is connected', async (t) => {
    const a = analyzer(t)

    await a.simulator.start()

    const sending = a.simulator.run('1')

    await until(() => a.output().includes('no receiver is connected'))
    a.simulator.stopWaiting()
    await sending
    await a.simulator.run('1')
    assert.equal(a.simulator.stats.connectFailed, 2)

    const r = receiver(t, a.simulator.port)

    await r.capture.start()
    await until(() => a.simulator.stats.opened === 1)
    await a.simulator.run('1')
    await until(() => a.simulator.stats.matchedOk === 1)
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

describe('capture that connects to the analyzer', () => {
  it('tries again until the analyzer listens, and again after every close', async (t) => {
    const port = await freePort()
    const r = receiver(t, port)

    await r.capture.start()
    await until(() => r.output().split('could not connect to').length > 2)
    assert.match(r.output(), /✗ could not connect to 127\.0\.0\.1:\d+: ECONNREFUSED .*\n[^\n]+connecting again in 20 ms/)

    const a = analyzer(t, { port })

    await a.simulator.start()
    await until(() => r.capture.stats.connections === 1)
    await a.simulator.run('k')
    await until(() => r.capture.stats.connections === 2)
  })

  it('makes a single attempt with a retry delay of 0', async (t) => {
    const r = receiver(t, await freePort(), { retryMs: 0 })

    await r.capture.start()
    await until(() => r.output().includes('not connecting again (--retry 0)'))
    assert.match(r.output(), /no second attempt after a refused or closed connection/)
  })

  it('takes the address and the retry delay from the profile when the options leave them out', async (t) => {
    const a = analyzer(t)

    await a.simulator.start()

    const r = receiver(t, a.simulator.port, { host: undefined }, { defaults: { port: 0, host: '127.0.0.1' } })

    await r.capture.start()
    await until(() => r.capture.stats.connections === 1)
    assert.match(r.output(), /capture connecting to 127\.0\.0\.1:\d+; again 20 ms after a refused or closed connection/)
    assert.throws(() => receiver(t, 1, { host: undefined }), /the address of the analyzer is missing/)
  })

  it('warns that the results may never reach the real receiver', async (t) => {
    const a = analyzer(t)

    await a.simulator.start()

    for (const [sendAck, warning] of [
      [true, '! results sent to this capture may never reach the real receiver: they are acknowledged here. Stop that receiver first, or use a test setup.'],
      [false, '! results sent to this capture may never reach the real receiver. Stop that receiver first, or use a test setup.'],
    ] as const) {
      const r = receiver(t, a.simulator.port, { sendAck })

      await r.capture.start()
      assert.ok(unstamped(r.output()).includes(warning), r.output())
    }
  })

  it('answers late and with a forced code, closes after the ACK and reconnects for the next message', async (t) => {
    const a = analyzer(t)

    await a.simulator.start()

    const r = receiver(t, a.simulator.port, { ackCode: 'AE', ackDelayMs: 40, closeAfterAck: true })

    await r.capture.start()
    await a.simulator.run('1')
    await until(() => a.simulator.stats.matchedNotOk === 1 && a.simulator.stats.closedByPeer === 1)
    await a.simulator.run('2')
    await until(() => a.simulator.stats.matchedNotOk === 2)
    assert.deepEqual(a.simulator.stats.codes, { AE: 2 })
    assert.ok(Number(/ACK AE for frame #1 \((\d+) ms after the frame/.exec(r.output())?.[1]) >= 35, r.output())
    assert.equal(r.capture.stats.connections, 2)
    assert.equal((await a.simulator.finish()).exitCode, 1)
  })

  it('never answers with sendAck off', async (t) => {
    const a = analyzer(t, { ackTimeoutMs: 100 })

    await a.simulator.start()

    const r = receiver(t, a.simulator.port, { sendAck: false })

    await r.capture.start()
    await a.simulator.run('1')
    await until(() => a.simulator.stats.timedOut === 1)
    assert.equal(r.capture.stats.noAckByFlag, 1)
  })

  it('stops while it waits to try again, and while it connects', async (t) => {
    const waiting = receiver(t, await freePort(), { retryMs: NEVER_MS })

    await waiting.capture.start()
    await until(() => waiting.output().includes('connecting again in'))
    await waiting.capture.stop()

    const a = analyzer(t)

    await a.simulator.start()

    const connecting = receiver(t, a.simulator.port)

    await connecting.capture.start()
    await connecting.capture.stop()
    await pause(50)
    assert.equal(connecting.capture.stats.connections, 0)
    assert.equal(connecting.output().includes('connecting again'), false)
  })

  it('has listen() for the other direction only, while start() serves both', async (t) => {
    await assert.rejects(receiver(t, 1).capture.listen(), /this profile connects to the analyzer .* use start\(\)/)

    for (const connection of [undefined, { kind: 'listen' }] as const) {
      const r = receiver(t, 0, {}, { connection })
      const { port } = await r.capture.start()

      assert.equal(await canConnect(port), true)
      assert.match(r.output(), new RegExp(`capture listening on 0\\.0\\.0\\.0:${port};`))
      assert.equal(r.output().includes('real receiver'), false)
    }
  })

  it('refuses a directory that already holds a capture, before connecting', async (t) => {
    const a = analyzer(t)

    await a.simulator.start()

    const first = receiver(t, a.simulator.port)

    await first.capture.start()
    await until(() => a.simulator.stats.opened === 1)

    const second = receiver(t, a.simulator.port, { outDir: first.outDir })

    await assert.rejects(second.capture.start(), /already holds a capture; choose another --out/)
    await pause(50)
    assert.equal(second.output(), '')
    assert.equal(a.simulator.stats.opened, 1)
  })
})
