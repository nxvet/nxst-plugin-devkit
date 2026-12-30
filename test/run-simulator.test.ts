// `runSimulator` in a child process: what ends a wait for the receiver, and what must not. A script
// pipes its commands, so its `q` (or the end of its input) comes after the wait; an operator who
// interrupts must not have to sit the wait out.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { TestContext } from 'node:test'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { createCapture } from '../src/capture.ts'
import { captureProfile, collect, until } from './demo.ts'
import { fixture, message, textLine } from './support.ts'

const SCRIPT = fileURLToPath(new URL('listening-simulator.ts', import.meta.url))

/** Starting a process that strips types first can take a while on a busy machine. */
const STARTED_MS = 15_000

const run = (t: TestContext, argv: string[] = []) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'devkit-run-'))
  const source = path.join(root, 'fixtures', 'session.jsonl')

  mkdirSync(path.dirname(source), { recursive: true })
  writeFileSync(source, fixture(textLine(message({ controlId: 'CTRL-1' }), 0), textLine(message({ controlId: 'CTRL-2' }), 0)))

  const child = spawn(process.execPath, [SCRIPT, root, ...argv])
  const [stdout, stderr] = [collect(), collect()]

  child.stdout.pipe(stdout.stream)
  child.stderr.pipe(stderr.stream)
  t.after(() => { child.kill('SIGKILL') })

  return {
    root,
    child,
    output: stdout.text,
    errors: stderr.text,
    exited: new Promise<number | null>((resolve) => { child.once('close', resolve) }),
    waiting: () => until(() => stdout.text().includes('no receiver is connected: waiting'), STARTED_MS),
  }
}

describe('runSimulator, waiting for the receiver', () => {
  it('sits the wait out when its commands are piped, then sends and exits 0', async (t) => {
    const simulator = run(t)

    simulator.child.stdin.end('1 2\nq\n')
    await simulator.waiting()
    // `q` and the end of the input are already queued; neither may end the wait.
    await new Promise((resolve) => { setTimeout(resolve, 100) })
    assert.equal(simulator.child.exitCode, null)

    const port = Number(/listening on 127\.0\.0\.1:(\d+)/.exec(simulator.output())?.[1])
    const out = collect()
    const capture = createCapture({ ...captureProfile(simulator.root), connection: { kind: 'connect', retryMs: 0, replayWaitMs: 0 } }, {
      host: '127.0.0.1',
      port,
      outDir: path.join(simulator.root, 'captures', 'capture'),
      sendAck: true,
      ackCode: undefined,
      ackDelayMs: 0,
      closeAfterAck: false,
      redact: true,
      switches: new Set(),
    }, { stdout: out.stream, stderr: out.stream, isTTY: false })

    t.after(() => capture.stop())
    await capture.start()

    assert.equal(await simulator.exited, 0)
    assert.match(simulator.output(), /sent 2: accepted 2/)
  })

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    it(`ends the wait on ${signal}, prints the summary and exits 1`, { skip: process.platform === 'win32' && 'no signals on Windows' }, async (t) => {
      const simulator = run(t)

      simulator.child.stdin.write('1 2\n')
      await simulator.waiting()
      simulator.child.kill(signal)

      assert.equal(await simulator.exited, 1)
      assert.match(simulator.output(), /the other 1 message\(s\) of this command were not tried/)
      assert.match(simulator.output(), /== Summary ==\n[^]*no receiver connected 1/)
    })
  }

  it('exits 1 and says why when the port is in use', async (t) => {
    const other = net.createServer()

    t.after(() => { other.close() })
    await new Promise<void>((resolve) => { other.listen(0, '127.0.0.1', resolve) })

    const { port } = other.address() as net.AddressInfo
    const simulator = run(t, ['--port', String(port)])

    assert.equal(await simulator.exited, 1)
    assert.match(simulator.errors(), new RegExp(`port ${port} is already in use`))
    assert.equal(simulator.output(), '')
  })
})
