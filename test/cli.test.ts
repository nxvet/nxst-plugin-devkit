// Command-line plumbing: argument parsing that never exits, output directory naming, the logger.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'

import type { CaptureProfile } from '../src/capture.ts'
import { UsageError, allocateOutDir, createLogger, localDate, parseCaptureArgs, parseSimulatorArgs } from '../src/cli.ts'
import type { ConnectionModel, SimulatorProfile } from '../src/simulator.ts'

const ROOT = path.join(os.tmpdir(), 'devkit-cli-root')
const DATE = new Date(2025, 2, 10, 10, 45, 0)

const simulatorProfile = (connection: ConnectionModel): SimulatorProfile => ({
  name: 'Demo analyzer',
  prompt: 'demo> ',
  rootDir: ROOT,
  defaults: { port: 5100, ackTimeoutMs: 8000, chunkBytes: 1448, gapMs: 250 },
  connection,
  menuColumns: ['id'],
  describe: () => ({ controlId: 'CTRL-1', cells: ['CTRL-1'], summary: 'demo', ackExpected: true }),
  resend: (bytes) => ({ bytes: Buffer.from(bytes), applied: [], skipped: [] }),
  fresh: (bytes) => ({ bytes: Buffer.from(bytes), applied: [], skipped: [] }),
  setPatientId: (bytes) => ({ bytes: Buffer.from(bytes), applied: [], skipped: [] }),
  evaluateAck: () => ({ code: 'AA', ok: true, notes: [], warnings: [] }),
})

const PERSISTENT = simulatorProfile({ kind: 'persistent', retryMs: 1500 })
const PER_MESSAGE = simulatorProfile({ kind: 'per-message', probeMs: 10_000, preSendMs: 300, closeAfterAckMs: 3 })
const LISTENING = simulatorProfile({ kind: 'listen' })
const RANDOMIZING: SimulatorProfile = { ...PERSISTENT, randomize: (bytes) => ({ bytes: Buffer.from(bytes), applied: [], skipped: [] }) }

const captureProfile: CaptureProfile = {
  name: 'Demo analyzer',
  rootDir: ROOT,
  defaults: { port: 5100 },
  redaction: [],
  ackCodes: ['AA', 'AE'],
  switches: { '--swap-header': 'swap the sender and receiver fields of the ACK header' },
  onFrame: () => ({ controlId: 'CTRL-1', summary: 'demo', ack: { code: 'AA', text: '' } }),
  buildAck: () => 'MSH|^~\\&|R||D||20250310104500||ACK|1|P|2.4\rMSA|AA|CTRL-1\r',
}

const connectingProfile: CaptureProfile = { ...captureProfile, connection: { kind: 'connect', retryMs: 3000, replayWaitMs: 8000 } }

const usageError = (run: () => unknown, pattern: RegExp): void => {
  assert.throws(run, (error: unknown) => error instanceof UsageError && pattern.test(error.message) && error.usage.includes('Usage:'))
}

/** The default output directory the `--out` line of a usage text names, `<date>` included. */
const defaultOutIn = (usage: string): string => {
  const line = usage.split('\n').find((entry) => entry.trimStart().startsWith('--out <dir>')) ?? ''
  const matched = /\(default (\S+<date>)/.exec(line)

  assert.ok(matched !== null, `the --out line names its default: ${JSON.stringify(line)}`)

  return matched[1]
}

/** `outDir` relative to `ROOT`, with forward slashes, as the usage text writes it. */
const underRoot = (outDir: string): string => path.relative(ROOT, outDir).split(path.sep).join('/')

describe('parseSimulatorArgs', () => {
  it('fills the defaults from the profile for a persistent-connection analyzer', () => {
    const parsed = parseSimulatorArgs(PERSISTENT, [], DATE)

    assert.equal(parsed.kind, 'run')

    if (parsed.kind !== 'run') return

    assert.equal(parsed.list, false)
    assert.equal(parsed.options.host, '127.0.0.1')
    assert.equal(parsed.options.port, 5100)
    assert.equal(parsed.options.source, path.join(ROOT, 'fixtures', 'session.jsonl'))
    assert.equal(parsed.options.outDir, path.join(ROOT, 'captures', 'simulate-2025-03-10'))
    assert.equal(parsed.options.gapMs, 250)
    assert.equal(parsed.options.ackTimeoutMs, 8000)
    assert.equal(parsed.options.chunkBytes, 1448)
    assert.equal(parsed.options.chunkGapMs, 10)
    assert.equal(parsed.options.patientId, undefined)
    assert.equal(parsed.options.fresh, false)
    assert.equal(parsed.options.holdSeconds, 0)
    assert.equal(parsed.options.retryMs, 1500)
    assert.equal(parsed.options.probeMs, 0)
    assert.equal(parsed.options.preSendMs, 0)
    assert.equal(parsed.options.closeAfterAckMs, 0)
  })

  it('fills the per-message defaults and rejects the other model\'s flag', () => {
    const parsed = parseSimulatorArgs(PER_MESSAGE, ['--probe', '2000', '--pre-send', '0'], DATE)

    assert.equal(parsed.kind, 'run')

    if (parsed.kind !== 'run') return

    assert.equal(parsed.options.probeMs, 2000)
    assert.equal(parsed.options.preSendMs, 0)
    assert.equal(parsed.options.closeAfterAckMs, 3)
    assert.equal(parsed.options.retryMs, 0)
    usageError(() => parseSimulatorArgs(PER_MESSAGE, ['--retry', '5'], DATE), /unknown argument "--retry"/)
    usageError(() => parseSimulatorArgs(PERSISTENT, ['--probe', '5'], DATE), /unknown argument "--probe"/)
  })

  it('reads every flag', () => {
    const parsed = parseSimulatorArgs(PERSISTENT, [
      '--host', '10.1.2.3', '--port', '6000', '--source', 'captures/x', '--gap', 'real', '--ack-timeout', '500',
      '--chunk', '0', '--chunk-gap', '20', '--patient-id', 'PX-9', '--fresh', '--hold', '2', '--out', 'out/here', '--retry', '0', '--list',
    ], DATE)

    assert.equal(parsed.kind, 'run')

    if (parsed.kind !== 'run') return

    assert.equal(parsed.list, true)
    assert.equal(parsed.options.host, '10.1.2.3')
    assert.equal(parsed.options.port, 6000)
    assert.equal(parsed.options.source, path.resolve('captures/x'))
    assert.equal(parsed.options.gapMs, undefined)
    assert.equal(parsed.options.ackTimeoutMs, 500)
    assert.equal(parsed.options.chunkBytes, 0)
    assert.equal(parsed.options.chunkGapMs, 20)
    assert.equal(parsed.options.patientId, 'PX-9')
    assert.equal(parsed.options.fresh, true)
    assert.equal(parsed.options.holdSeconds, 2)
    assert.equal(parsed.options.outDir, path.resolve('out/here'))
    assert.equal(parsed.options.retryMs, 0)
  })

  it('returns the usage text for --help', () => {
    const parsed = parseSimulatorArgs(PERSISTENT, ['--help'], DATE)

    assert.equal(parsed.kind, 'help')
    assert.match(parsed.usage, /Usage: simulate/)
    assert.match(parsed.usage, /--retry/)
    assert.match(parseSimulatorArgs(PER_MESSAGE, ['-h'], DATE).usage, /--probe/)
  })

  it('reports usage errors instead of exiting', () => {
    usageError(() => parseSimulatorArgs(PERSISTENT, ['--bogus'], DATE), /unknown argument "--bogus"/)
    usageError(() => parseSimulatorArgs(PERSISTENT, ['--port'], DATE), /--port needs a value/)
    usageError(() => parseSimulatorArgs(PERSISTENT, ['--port', '--list'], DATE), /--port needs a value/)
    usageError(() => parseSimulatorArgs(PERSISTENT, ['--port', '70000'], DATE), /--port must be an integer between 1 and 65535/)
    usageError(() => parseSimulatorArgs(PERSISTENT, ['--gap', 'soon'], DATE), /--gap must be an integer/)
    usageError(() => parseSimulatorArgs(PERSISTENT, ['--ack-timeout', '0'], DATE), /--ack-timeout must be an integer between 1/)
    usageError(() => parseSimulatorArgs(PERSISTENT, ['--patient-id', 'A|B'], DATE), /--patient-id: patient id must not contain HL7 delimiters/)
    usageError(() => parseSimulatorArgs(PERSISTENT, ['--patient-id', ' '], DATE), /--patient-id: patient id must not be empty/)
  })

  it('reads --random and --seed for a profile that implements randomize, --seed also without --random', () => {
    const cases: Array<[string[], boolean, number | undefined]> = [
      [[], false, undefined],
      [['--random'], true, undefined],
      [['--random', '--seed', '0'], true, 0],
      [['--seed', '4294967295'], false, 4_294_967_295],
      [['--seed', '007', '--random'], true, 7],
    ]

    for (const [argv, random, seed] of cases) {
      const parsed = parseSimulatorArgs(RANDOMIZING, argv, DATE)

      assert.equal(parsed.kind, 'run')

      if (parsed.kind !== 'run') return

      assert.deepEqual([parsed.options.random, parsed.options.seed], [random, seed], argv.join(' '))
    }

    for (const profile of [PERSISTENT, PER_MESSAGE]) {
      const parsed = parseSimulatorArgs(profile, [], DATE)

      assert.deepEqual(parsed.kind === 'run' && [parsed.options.random, parsed.options.seed], [false, undefined])
    }
  })

  it('rejects a --seed that is not an integer from 0 to 4294967295', () => {
    for (const value of ['4294967296', '-1', '1.5', 'x', '1e3', '', '99999999999999999999']) {
      usageError(() => parseSimulatorArgs(RANDOMIZING, ['--random', '--seed', value], DATE), /^--seed must be an integer between 0 and 4294967295, got /)
    }

    usageError(() => parseSimulatorArgs(RANDOMIZING, ['--seed'], DATE), /--seed needs a value/)
  })

  it('refuses --random and --seed for a profile without randomize, and says why', () => {
    for (const profile of [PERSISTENT, PER_MESSAGE]) {
      usageError(() => parseSimulatorArgs(profile, ['--random'], DATE), /^--random needs a profile that implements randomize\(\) \(this one does not say which fields are result values\)$/)
      usageError(() => parseSimulatorArgs(profile, ['--seed', '5'], DATE), /^--seed needs a profile that implements randomize\(\)/)
      usageError(() => parseSimulatorArgs(profile, ['--fresh', '--random', '--list'], DATE), /^--random needs a profile/)
    }
  })

  it('lists --random and --seed in the usage text only for a profile that implements randomize', () => {
    const usage = parseSimulatorArgs(RANDOMIZING, ['--help'], DATE).usage

    assert.match(usage, /^ {16}\[--random\] \[--seed <n>\]$/m)
    assert.match(usage, /^ {2}--random {13}replace every result value with a bounded random number \(see "rand"\)$/m)
    assert.match(usage, /^ {2}--seed <n> {11}seed of the random values \(default: a new one, printed at start\)$/m)

    for (const profile of [PERSISTENT, PER_MESSAGE]) {
      const plain = parseSimulatorArgs(profile, ['--help'], DATE).usage

      assert.equal(plain.includes('--random'), false)
      assert.equal(plain.includes('--seed'), false)
    }
  })

  it('numbers the default output directory when the day already has results', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'devkit-cli-'))
    const profile = { ...PERSISTENT, rootDir: root }
    const first = path.join(root, 'captures', 'simulate-2025-03-10')

    mkdirSync(first, { recursive: true })
    writeFileSync(path.join(first, 'sent-001.hl7'), 'x')

    const parsed = parseSimulatorArgs(profile, [], DATE)

    assert.equal(parsed.kind === 'run' && parsed.options.outDir, `${first}-2`)
  })
})

describe('parseSimulatorArgs for an analyzer the receiver connects to', () => {
  it('listens on this machine only and waits 90 s by default, and reads --bind, --port and --connect-wait', () => {
    const cases: Array<[string[], [string, number, number]]> = [
      [[], ['127.0.0.1', 5100, 90_000]],
      [['--bind', '0.0.0.0', '--port', '0', '--connect-wait', '0'], ['0.0.0.0', 0, 0]],
      [['--bind', '::1', '--port', '6000', '--connect-wait', '250'], ['::1', 6000, 250]],
    ]

    for (const [argv, expected] of cases) {
      const parsed = parseSimulatorArgs(LISTENING, argv, DATE)

      assert.equal(parsed.kind, 'run')

      if (parsed.kind !== 'run') return

      assert.deepEqual([parsed.options.bind, parsed.options.port, parsed.options.connectWaitMs], expected, argv.join(' '))
      assert.deepEqual([parsed.options.retryMs, parsed.options.probeMs, parsed.options.preSendMs], [0, 0, 0])
    }
  })

  it('refuses --host and --retry, and names the flags to use instead', () => {
    usageError(() => parseSimulatorArgs(LISTENING, ['--host', '10.1.2.3'], DATE), /^--host does not apply: this analyzer listens and the receiver connects to it; use --bind /)
    usageError(() => parseSimulatorArgs(LISTENING, ['--retry', '5'], DATE), /^--retry does not apply: .* use --bind .* and --connect-wait /)
  })

  it('rejects bad values and the flags of the other connection models', () => {
    for (const value of ['localhost', '10.1.2', '10.1.2.3:5100', '']) {
      usageError(() => parseSimulatorArgs(LISTENING, ['--bind', value], DATE), /^--bind must be an IP address of this machine \(or 0\.0\.0\.0\), got /)
    }

    usageError(() => parseSimulatorArgs(LISTENING, ['--bind'], DATE), /--bind needs a value/)
    usageError(() => parseSimulatorArgs(LISTENING, ['--port', '70000'], DATE), /--port must be an integer between 0 and 65535/)
    usageError(() => parseSimulatorArgs(LISTENING, ['--connect-wait', 'long'], DATE), /--connect-wait must be an integer between 0 /)
    usageError(() => parseSimulatorArgs(LISTENING, ['--connect-wait'], DATE), /--connect-wait needs a value/)
    usageError(() => parseSimulatorArgs(LISTENING, ['--probe', '5'], DATE), /unknown argument "--probe"/)
    usageError(() => parseSimulatorArgs(LISTENING, ['--pre-send', '5'], DATE), /unknown argument "--pre-send"/)
  })

  it('leaves the other connection models without --bind, --connect-wait and port 0', () => {
    for (const profile of [PERSISTENT, PER_MESSAGE]) {
      const parsed = parseSimulatorArgs(profile, [], DATE)

      assert.equal(parsed.kind === 'run' && ('bind' in parsed.options || 'connectWaitMs' in parsed.options), false)
      usageError(() => parseSimulatorArgs(profile, ['--bind', '0.0.0.0'], DATE), /unknown argument "--bind"/)
      usageError(() => parseSimulatorArgs(profile, ['--connect-wait', '5'], DATE), /unknown argument "--connect-wait"/)
      usageError(() => parseSimulatorArgs(profile, ['--port', '0'], DATE), /--port must be an integer between 1 and 65535/)
      assert.equal(/--bind|--connect-wait/.test(parsed.usage), false)
    }
  })

  it('describes its own flags in the usage text', () => {
    const { usage } = parseSimulatorArgs(LISTENING, ['--help'], DATE)

    assert.match(usage, /^Usage: simulate \[--bind <ip>\] \[--port <n>\]/)
    assert.match(usage, /\[--out <dir>\] \[--connect-wait <ms>\] \[--list\]$/m)
    assert.match(usage, /^Demo analyzer simulator: plays the analyzer, waits for a real receiver to connect and sends it captured messages\.$/m)
    assert.match(usage, /^ {2}--bind <ip> {10}the address to listen on \(default 127\.0\.0\.1: this machine only; 0\.0\.0\.0: every network\)$/m)
    assert.match(usage, /^ {2}--port <n> {11}the port to listen on \(default 5100; 0 = any free port\)$/m)
    assert.match(usage, /^ {2}--connect-wait <ms> {2}how long a send waits for the receiver to connect \(default 90000; 0 = not at all\)$/m)
    assert.equal(/--host|--retry|--probe|--pre-send/.test(usage), false)
  })
})

describe('parseCaptureArgs', () => {
  it('fills the defaults and reads every flag, including the profile\'s own switches', () => {
    const defaults = parseCaptureArgs(captureProfile, [], DATE)

    assert.equal(defaults.kind, 'run')

    if (defaults.kind !== 'run') return

    assert.deepEqual({ ...defaults.options, switches: [...defaults.options.switches] }, {
      port: 5100,
      outDir: path.join(ROOT, 'captures', 'capture-2025-03-10'),
      sendAck: true,
      ackCode: undefined,
      ackDelayMs: 0,
      closeAfterAck: false,
      redact: true,
      switches: [],
    })

    const parsed = parseCaptureArgs(captureProfile, ['--port', '0', '--out', 'o', '--ack-code', 'AE', '--ack-delay', '30000', '--close-after-ack', '--no-redact', '--swap-header'], DATE)

    assert.equal(parsed.kind, 'run')

    if (parsed.kind !== 'run') return

    assert.equal(parsed.options.port, 0)
    assert.equal(parsed.options.outDir, path.resolve('o'))
    assert.equal(parsed.options.ackCode, 'AE')
    assert.equal(parsed.options.ackDelayMs, 30_000)
    assert.equal(parsed.options.closeAfterAck, true)
    assert.equal(parsed.options.redact, false)
    assert.deepEqual([...parsed.options.switches], ['--swap-header'])
  })

  it('rejects an unknown ACK code, flags that contradict --no-ack, and unknown switches', () => {
    usageError(() => parseCaptureArgs(captureProfile, ['--ack-code', 'ZZ'], DATE), /--ack-code must be one of AA, AE/)
    usageError(() => parseCaptureArgs(captureProfile, ['--no-ack', '--ack-delay', '5'], DATE), /--no-ack cannot be combined with --ack-delay/)
    usageError(() => parseCaptureArgs(captureProfile, ['--no-ack', '--close-after-ack'], DATE), /--no-ack cannot be combined with --close-after-ack/)
    usageError(() => parseCaptureArgs(captureProfile, ['--swap'], DATE), /unknown argument "--swap"/)
    usageError(() => parseCaptureArgs({ ...captureProfile, switches: undefined }, ['--swap-header'], DATE), /unknown argument "--swap-header"/)
  })

  it('returns the usage text for --help, listing the profile\'s switches and ACK codes', () => {
    const parsed = parseCaptureArgs(captureProfile, ['--help'], DATE)

    assert.equal(parsed.kind, 'help')
    assert.match(parsed.usage, /Usage: live-capture/)
    assert.match(parsed.usage, /--swap-header\s+swap the sender/)
    assert.match(parsed.usage, /\(AA, AE; case-insensitive\)/)
  })

  it('matches --ack-code without regard to case and passes it on in the profile\'s own spelling', () => {
    for (const value of ['ae', 'Ae', 'AE']) {
      const parsed = parseCaptureArgs(captureProfile, ['--ack-code', value], DATE)

      assert.equal(parsed.kind === 'run' && parsed.options.ackCode, 'AE', value)
    }

    const lowerCase = parseCaptureArgs({ ...captureProfile, ackCodes: ['AA', 'ae'] }, ['--ack-code', 'AE'], DATE)

    assert.equal(lowerCase.kind === 'run' && lowerCase.options.ackCode, 'ae')
    usageError(() => parseCaptureArgs(captureProfile, ['--ack-code', 'zz'], DATE), /--ack-code must be one of AA, AE, got "zz"/)
  })
})

describe('parseCaptureArgs for an analyzer the receiver connects to', () => {
  it('takes the address, the port and the retry delay from the flags, then from the profile', () => {
    const withHost: CaptureProfile = { ...connectingProfile, defaults: { port: 5100, host: '10.1.2.3' } }
    const cases: Array<[CaptureProfile, string[], [string, number, number]]> = [
      [connectingProfile, ['--host', 'analyzer.example'], ['analyzer.example', 5100, 3000]],
      [withHost, [], ['10.1.2.3', 5100, 3000]],
      [withHost, ['--host', '10.9.9.9', '--port', '6000', '--retry', '0'], ['10.9.9.9', 6000, 0]],
    ]

    for (const [profile, argv, expected] of cases) {
      const parsed = parseCaptureArgs(profile, argv, DATE)

      assert.equal(parsed.kind, 'run')

      if (parsed.kind !== 'run') return

      assert.deepEqual([parsed.options.host, parsed.options.port, parsed.options.retryMs], expected, argv.join(' '))
    }
  })

  it('requires an address and rejects bad values', () => {
    usageError(() => parseCaptureArgs(connectingProfile, [], DATE), /^--host is required: the address of the analyzer to connect to$/)
    usageError(() => parseCaptureArgs(connectingProfile, ['--host', ' '], DATE), /^--host is required/)
    usageError(() => parseCaptureArgs(connectingProfile, ['--host'], DATE), /--host needs a value/)
    usageError(() => parseCaptureArgs(connectingProfile, ['--host', '10.1.2.3', '--port', '0'], DATE), /--port must be an integer between 1 and 65535/)
    usageError(() => parseCaptureArgs(connectingProfile, ['--host', '10.1.2.3', '--retry', '-1'], DATE), /--retry must be an integer between 0 /)
  })

  it('leaves a capture that listens without --host and --retry', () => {
    for (const profile of [captureProfile, { ...captureProfile, connection: { kind: 'listen' } as const }]) {
      usageError(() => parseCaptureArgs(profile, ['--host', '10.1.2.3'], DATE), /unknown argument "--host"/)
      usageError(() => parseCaptureArgs(profile, ['--retry', '5'], DATE), /unknown argument "--retry"/)
      assert.match(parseCaptureArgs(profile, ['--help'], DATE).usage, /port to listen on/)
    }
  })

  it('describes its own flags in the usage text', () => {
    const { usage } = parseCaptureArgs(connectingProfile, ['--help'], DATE)

    assert.match(usage, /^Usage: live-capture --host <address> \[--port <n>\] \[--retry <ms>\] \[--out <dir>\]$/m)
    assert.match(usage, /\[--no-redact\] \[--swap-header\]$/m)
    assert.match(usage, /^Demo analyzer capture: connects to the analyzer like the receiver, /m)
    assert.match(usage, /^ {2}--host <address> {5}the analyzer \(required\)$/m)
    assert.match(usage, /^ {2}--port <n> {11}the analyzer's port \(default 5100\)$/m)
    assert.match(usage, /^ {2}--retry <ms> {9}delay before connecting again after a refused or closed connection \(default 3000; 0 = never\)$/m)

    const withHost = parseCaptureArgs({ ...connectingProfile, defaults: { port: 5100, host: '10.1.2.3' } }, ['--help'], DATE).usage

    assert.match(withHost, /^Usage: live-capture \[--host <address>\]/)
    assert.match(withHost, /the analyzer \(default 10\.1\.2\.3\)$/m)
  })
})

describe('usage text', () => {
  it('names the default output directory of both tools exactly as it is allocated', () => {
    const simulator = parseSimulatorArgs(PERSISTENT, [], DATE)
    const capture = parseCaptureArgs(captureProfile, [], DATE)

    assert.equal(simulator.kind, 'run')
    assert.equal(capture.kind, 'run')

    if (simulator.kind !== 'run' || capture.kind !== 'run') return

    assert.equal(defaultOutIn(simulator.usage).replace('<date>', localDate(DATE)), underRoot(simulator.options.outDir))
    assert.equal(defaultOutIn(capture.usage).replace('<date>', localDate(DATE)), underRoot(capture.options.outDir))
  })
})

describe('command-line paths', () => {
  it('takes a relative --source or --out from the current directory, while the defaults stay under the plugin directory', () => {
    const elsewhere = path.join(os.tmpdir(), 'elsewhere', 'session.jsonl')
    const sources = [[], ['--source', 'fixtures/session.jsonl'], ['--source', elsewhere]]
      .map((argv) => parseSimulatorArgs(PERSISTENT, argv, DATE))
      .map((parsed) => (parsed.kind === 'run' ? parsed.options.source : undefined))
    const outDirs = [
      parseSimulatorArgs(PERSISTENT, [], DATE),
      parseSimulatorArgs(PERSISTENT, ['--out', 'captures/x'], DATE),
      parseCaptureArgs(captureProfile, [], DATE),
      parseCaptureArgs(captureProfile, ['--out', 'captures/x'], DATE),
    ].map((parsed) => (parsed.kind === 'run' ? parsed.options.outDir : undefined))

    assert.deepEqual(sources, [path.join(ROOT, 'fixtures', 'session.jsonl'), path.join(process.cwd(), 'fixtures', 'session.jsonl'), elsewhere])
    assert.deepEqual(outDirs, [
      path.join(ROOT, 'captures', 'simulate-2025-03-10'),
      path.join(process.cwd(), 'captures', 'x'),
      path.join(ROOT, 'captures', 'capture-2025-03-10'),
      path.join(process.cwd(), 'captures', 'x'),
    ])
  })
})

describe('allocateOutDir', () => {
  it('uses the base name when the directory does not exist or is empty, and counts up past used ones', () => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'devkit-out-'))

    assert.equal(allocateOutDir(base, 'simulate', DATE), path.join(base, 'simulate-2025-03-10'))

    mkdirSync(path.join(base, 'simulate-2025-03-10'))
    assert.equal(allocateOutDir(base, 'simulate', DATE), path.join(base, 'simulate-2025-03-10'), 'an empty directory is reused')

    writeFileSync(path.join(base, 'simulate-2025-03-10', 'simulate.log'), '')
    assert.equal(allocateOutDir(base, 'simulate', DATE), path.join(base, 'simulate-2025-03-10-2'))

    mkdirSync(path.join(base, 'simulate-2025-03-10-2'))
    writeFileSync(path.join(base, 'simulate-2025-03-10-2', 'raw-001.hl7'), '')
    assert.equal(allocateOutDir(base, 'simulate', DATE), path.join(base, 'simulate-2025-03-10-3'))
  })
})

describe('createLogger', () => {
  it('writes timestamped lines to stdout and, once a log file is set, to the file as well', () => {
    const stdout = new PassThrough()
    let text = ''

    stdout.on('data', (chunk: Buffer) => { text += chunk.toString('utf-8') })

    const dir = mkdtempSync(path.join(os.tmpdir(), 'devkit-log-'))
    const file = path.join(dir, 'simulate.log')
    const logger = createLogger({ stdout, stderr: stdout, isTTY: false, now: () => DATE })

    logger.say('first')
    logger.setLogFile(file)
    logger.say('second')

    assert.equal(text, '[2025-03-10 10:45:00.000] first\n[2025-03-10 10:45:00.000] second\n')
    assert.equal(readFileSync(file, 'utf-8'), '[2025-03-10 10:45:00.000] second\n')
  })

  it('does not redraw a prompt when the output is not a terminal', () => {
    const stdout = new PassThrough()
    let prompts = 0

    stdout.on('data', () => {})

    const logger = createLogger({ stdout, stderr: stdout, isTTY: false, now: () => DATE })

    logger.attachPrompt({ prompt: () => { prompts += 1 } } as unknown as import('node:readline').Interface)
    logger.say('line')

    assert.equal(prompts, 0)
  })
})
