import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { dot, selectPairs, similarPairs } from './vectors';

/** Worker only. Use single precision for the candidate screen. For norms <= 1.01
 * and d <= 2048 the float summation error bound d*u/(1-d*u) times the
 * product of norms is below 0.001. Exact rescoring preserves ties and cutoffs. */
export function acceleratedPairs(flat: Float32Array, dimensions: number, threshold: number, perNode: number) {
  const count = flat.length / dimensions;
  const vectors = Array.from({ length: count }, (_, i) => flat.subarray(i * dimensions, (i + 1) * dimensions));
  const portable = () => similarPairs(vectors, threshold, perNode);
  if (process.platform !== 'darwin' || count < 128 || count > 100_000 || dimensions > 2048) return portable();
  const helper = new URL('./semantic-pairs', import.meta.url);
  if (!existsSync(helper) || vectors.some(v => !(dot(v, v) <= 1.01))) return portable();
  const child = spawnSync(fileURLToPath(helper), [String(count), String(dimensions), String(threshold - .001)], {
    input: flat, maxBuffer: 32 * 1024 * 1024, timeout: 120_000,
  });
  if (child.error || child.status !== 0 || child.stdout.length % 8) return portable();
  const candidates: [number, number, number][] = [];
  for (let at = 0; at < child.stdout.length; at += 8) {
    const i = child.stdout.readUInt32LE(at), j = child.stdout.readUInt32LE(at + 4);
    if (i >= j || j >= count) return portable();
    const score = dot(vectors[i], vectors[j]);
    if (score >= threshold) candidates.push([i, j, score]);
  }
  return selectPairs(candidates, count, perNode);
}
