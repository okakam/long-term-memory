import { createHash } from 'node:crypto';

/** Markdown本文のsha256(hex)。Workersでは`nodejs_compat`の`node:crypto`で動く。 */
export function computeHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
