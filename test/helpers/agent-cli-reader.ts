import { AgentCliRunner } from '../../src/env/agent-cli.ts'

// A second process reading the same session while another process watches it.
const [dir, key, ms] = process.argv.slice(2)
if (!dir || !key) throw new Error('expected session dir and key')
const runner = new AgentCliRunner({ dir, env: {} })
const until = Date.now() + Number(ms ?? 1500)
let reads = 0
while (Date.now() < until) { runner.info(key); runner.events(key); reads += 1; await new Promise(resolve => setTimeout(resolve, 5)) }
process.stdout.write(JSON.stringify({ reads, state: runner.info(key)?.state }) + '\n')
