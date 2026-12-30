// Halcyon Strike Desk — sandbox entrypoint for predicted-options-all-week-01.
// The make.fun sandbox has no network and env_secrets: false, so all this
// program does is publish the bind receipt (PREDICTED.json) to /output, which
// is the one thing the grader reads. Live trading happens off-sandbox in
// node/bot.mjs, driven by the same PREDICTED.json receipt.

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// 1. Make sure the output directory the grader reads exists.
mkdirSync(OUTPUT_DIR, { recursive: true });

// 2. Locate the bind receipt we committed at the repository root.
const receiptPath = join(BOT_DIR, 'PREDICTED.json');
if (!existsSync(receiptPath)) {
  console.error(`Halcyon Strike Desk: PREDICTED.json missing from ${BOT_DIR}`);
  process.exit(1);
}

// 3. Sanity-check the receipt before handing it over: it must name our
//    predicted.gg handle and carry the bind order id, otherwise the entry
//    will fail the link check on the site.
let receipt: { handle?: string; order?: { id?: string } };
try {
  receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
} catch (err) {
  console.error(`Halcyon Strike Desk: PREDICTED.json is not valid JSON: ${(err as Error).message}`);
  process.exit(1);
}
if (!receipt.handle || !receipt.order?.id) {
  console.error('Halcyon Strike Desk: PREDICTED.json has no handle/order id');
  process.exit(1);
}

// 4. Publish it where the grader looks for it.
const outPath = join(OUTPUT_DIR, 'PREDICTED.json');
try {
  copyFileSync(receiptPath, outPath);
} catch (err) {
  console.error(`Halcyon Strike Desk: could not copy receipt: ${(err as Error).message}`);
  process.exit(1);
}
console.log(`Halcyon Strike Desk: published ${receipt.handle} (order ${receipt.order.id}) to ${outPath}`);
