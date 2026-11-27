// verify.mjs — reproduce the practice-set result for this entry.
// Runs `node main.ts` on the kit's practice set, then prints per-instance
// bytes, scale/floor/target (from the kit manifest) and points, plus the
// total score and the wall time. Usage:
//   node verify.mjs [path-to-kit]
// The kit path defaults to the local competition kit.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const folder = fileURLToPath(new URL('.', import.meta.url));
const kitDir = process.argv[2] ?? '/home/hatch/workspace/makefun/png-squeeze-01-run-20261127-kit';
const inputRoot = join(kitDir, 'practice/input');
const referenceRoot = join(kitDir, 'practice/reference');
const scratch = join(folder, '.verify-out');

function fail(message) {
  console.error(message);
  process.exit(1);
}

// One instance's points (0..1000) from its answer size against its own
// floor and target: at the floor or above it earns 0, at the target or
// below it earns the full 1000, linear in between.
function pointsFor(bytes, floor, target) {
  return Math.max(0, Math.min(1000, (1000 * (floor - bytes)) / (floor - target)));
}

function main() {
  if (!existsSync(join(inputRoot, 'i001', 'image.png'))) fail('practice set not found under ' + kitDir);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });

  const started = Date.now();
  execFileSync(process.execPath, [join(folder, 'main.ts')], {
    env: { ...process.env, MAKEFUN_INPUT_DIR: inputRoot, MAKEFUN_OUTPUT_DIR: scratch },
    stdio: 'inherit',
  });
  const wallSeconds = (Date.now() - started) / 1000;

  const manifest = JSON.parse(readFileSync(join(referenceRoot, 'manifest.json'), 'utf8'));
  let totalPoints = 0;
  console.log('id     theme  bytes   scale    floor   target  points');
  for (const entry of manifest.instances) {
    const size = statSync(join(scratch, entry.id, 'image.png')).size;
    const { scale_bytes: scale, floor_bytes: floor, target_bytes: target, theme } = entry.key;
    const points = pointsFor(size, floor, target);
    totalPoints += points;
    console.log(
      `${entry.id}  ${String(theme).padEnd(5)} ${String(size).padStart(7)} ${String(scale).padStart(7)} ${String(floor).padStart(7)} ${String(target).padStart(7)}  ${points.toFixed(3)}`,
    );
  }
  const score = Math.floor((totalPoints * 1000) / manifest.instances.length + 0.5);
  console.log(`\ntotal score: ${score} (baseline fixed-paeth: 420399)`);
  console.log(`wall time: ${wallSeconds.toFixed(1)} s for ${manifest.instances.length} instances`);
  rmSync(scratch, { recursive: true, force: true });
}

main();
