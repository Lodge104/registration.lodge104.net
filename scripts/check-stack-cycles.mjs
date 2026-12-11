// Detects circular dependencies between the Amplify backend's nested stacks in
// synthesized templates (CloudFormation only reports these at deploy time).
//
//   node scripts/check-stack-cycles.mjs [dir]     (default .amplify/synth-branch)
import { readdirSync, readFileSync } from 'node:fs';

const dir = process.argv[2] ?? '.amplify/synth-branch';
const files = readdirSync(dir).filter((f) => f.endsWith('.template.json'));
const root = files.find((f) => !f.includes('.nested.'));
const parent = JSON.parse(readFileSync(`${dir}/${root}`, 'utf8'));

const stacks = Object.entries(parent.Resources).filter(
  ([, r]) => r.Type === 'AWS::CloudFormation::Stack',
);
const ids = new Set(stacks.map(([id]) => id));
const edges = new Map(stacks.map(([id]) => [id, new Set()]));

/** Every nested-stack logical id a value points at (GetAtt, Ref, DependsOn). */
function refs(value, found = new Set()) {
  if (Array.isArray(value)) value.forEach((v) => refs(v, found));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'Fn::GetAtt' && ids.has(v[0])) found.add(v[0]);
      else if (k === 'Ref' && ids.has(v)) found.add(v);
      else refs(v, found);
    }
  }
  return found;
}

for (const [id, r] of stacks) {
  for (const dep of [].concat(r.DependsOn ?? [])) if (ids.has(dep)) edges.get(id).add(dep);
  for (const dep of refs(r.Properties?.Parameters ?? {})) if (dep !== id) edges.get(id).add(dep);
}

const state = new Map();
const path = [];
let cycle = null;
function visit(id) {
  if (cycle) return;
  if (state.get(id) === 'done') return;
  if (state.get(id) === 'active') {
    cycle = [...path.slice(path.indexOf(id)), id];
    return;
  }
  state.set(id, 'active');
  path.push(id);
  for (const next of edges.get(id)) visit(next);
  path.pop();
  state.set(id, 'done');
}
for (const id of ids) visit(id);

const short = (id) => id.replace(/[0-9A-F]{8}$/, '');
for (const [id, deps] of edges) console.log(`${short(id)} -> ${[...deps].map(short).join(', ') || '(none)'}`);
if (cycle) {
  console.error(`\nCIRCULAR DEPENDENCY: ${cycle.map(short).join(' -> ')}`);
  process.exit(1);
}
console.log('\nNo circular dependencies between nested stacks.');
