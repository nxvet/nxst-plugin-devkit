// The synthetic analyzer and receiver the in-process tests play against each other, plus the small
// helpers those tests share. Like everything in support.ts, nothing here comes from a real analyzer.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import { component, field, findSegment, hl7Timestamp, parseMessage } from '@nxvet/nxst-hl7-parser'

import type { CaptureProfile } from '../src/capture.ts'
import { rewriteFields } from '../src/edit.ts'
import type { ConnectionModel, SimulatorProfile } from '../src/simulator.ts'

export const decode = (bytes: Uint8Array): string => Buffer.from(bytes).toString('utf-8')

export const PII = ['Zorblax', 'Blorptooth', 'Quillfeather', 'Marrowind']

export const simulatorProfile = (rootDir: string, connection: ConnectionModel): SimulatorProfile => ({
  name: 'Demo analyzer',
  prompt: 'demo> ',
  rootDir,
  defaults: { port: 0, ackTimeoutMs: 2000, chunkBytes: 0, gapMs: 0 },
  connection,
  menuColumns: ['control id', 'patient'],
  describe: (bytes) => {
    const segments = parseMessage(decode(bytes))
    const msh = findSegment(segments, 'MSH')
    const pid = findSegment(segments, 'PID')
    const controlId = field(msh, 10).trim()
    const patient = component(field(pid, 3), 1).trim()

    return {
      controlId,
      cells: [controlId || '(none)', patient || '(none)'],
      summary: `message ${controlId || '(no control id)'} for patient ${patient || '(none)'}`,
      ackExpected: controlId !== '',
      tally: { kind: pid === undefined ? 'control' : 'patient' },
    }
  },
  resend: (bytes, now) => rewriteFields(bytes, [{ name: 'MSH-7', segment: 'MSH', field: 7, value: hl7Timestamp(now) }]),
  fresh: (bytes, now, seen) => {
    let n = 1

    while (seen.has(`CTRL-F${n}`)) n += 1

    return rewriteFields(bytes, [
      { name: 'MSH-10', segment: 'MSH', field: 10, value: `CTRL-F${n}` },
      { name: 'MSH-7', segment: 'MSH', field: 7, value: hl7Timestamp(now) },
    ])
  },
  setPatientId: (bytes, id) => rewriteFields(bytes, [{ name: 'PID-3.1', segment: 'PID', field: 3, component: 1, value: id }]),
  evaluateAck: (ackText) => {
    const msa = findSegment(parseMessage(ackText), 'MSA')
    const code = field(msa, 1).trim()

    return { code, ok: code === 'AA', notes: [`MSA-2 ${field(msa, 2)}`], warnings: code === 'AA' ? [] : ['the receiver did not accept the message'], tally: { code } }
  },
})

export const captureProfile = (rootDir: string): CaptureProfile => ({
  name: 'Demo analyzer',
  rootDir,
  defaults: { port: 0 },
  redaction: [
    { kind: 'petName', segment: 'PID', field: 5, label: (n) => `Pet${n}` },
    { kind: 'owner', segment: 'PID', field: 21, label: (n) => `Owner${n}` },
    { kind: 'vet', segment: 'PV1', field: 7, label: () => 'Vet' },
  ],
  ackCodes: ['AA', 'AE'],
  onFrame: (frame, _receivedAt, say) => {
    const controlId = field(findSegment(parseMessage(decode(frame)), 'MSH'), 10).trim()

    say(`    control id ${controlId || '(none)'}`)

    return {
      controlId,
      summary: controlId === '' ? 'would not be acknowledged' : `would upload message ${controlId}`,
      payloadHash: createHash('sha256').update(frame).digest('hex'),
      ack: controlId === '' ? null : { code: 'AA', text: 'accepted' },
      tally: { kind: 'result' },
    }
  },
  buildAck: (_frame, verdict, context) => `MSH|^~\\&|RECEIVER||DEMO||20250310104500||ACK^R01|ACK-${context.sequence}|P|2.4\rMSA|${context.code}|${verdict.controlId}|${verdict.ack?.text ?? ''}\r`,
})

export const collect = (): { stream: PassThrough, text: () => string } => {
  const stream = new PassThrough()
  let text = ''

  stream.on('data', (chunk: Buffer) => { text += chunk.toString('utf-8') })

  return { stream, text: () => text }
}

export const files = (dir: string, prefix: string): Buffer[] => readdirSync(dir)
  .filter((name) => name.startsWith(prefix) && name.endsWith('.hl7'))
  .sort()
  .map((name) => readFileSync(path.join(dir, name)))

/** A port nobody listens on. */
export const freePort = (): Promise<number> => new Promise((resolve) => {
  const server = net.createServer()

  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as net.AddressInfo

    server.close(() => resolve(port))
  })
})

export const until = async (condition: () => boolean, timeoutMs = 3000): Promise<void> => {
  const deadline = Date.now() + timeoutMs

  while (condition() === false) {
    if (Date.now() > deadline) throw new Error('condition not met in time')

    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
}
