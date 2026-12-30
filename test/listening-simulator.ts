// The synthetic analyzer as a command-line tool that the receiver connects to. Started as a child
// process by run-simulator.test.ts: node test/listening-simulator.ts <rootDir> [flags]
import { runSimulator } from '../src/simulator.ts'
import { simulatorProfile } from './demo.ts'

const [rootDir, ...argv] = process.argv.slice(2)

await runSimulator(simulatorProfile(rootDir, { kind: 'listen' }), argv)
