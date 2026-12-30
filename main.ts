import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });

const sourcePath = join(botDir, 'PREDICTED.json');
if (!existsSync(sourcePath)) {
  console.error(`Halcyon Strike Desk: PREDICTED.json missing from ${botDir}`);
  process.exit(1);
}

let receipt: { handle?: string; order?: { id?: string } };
try {
  receipt = JSON.parse(readFileSync(sourcePath, 'utf8'));
} catch (err) {
  console.error(`Halcyon Strike Desk: PREDICTED.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

if (!receipt.handle || !receipt.order?.id) {
  console.error('Halcyon Strike Desk: PREDICTED.json is missing handle or order.id');
  process.exit(1);
}

const destinationPath = join(outputDir, 'PREDICTED.json');
try {
  copyFileSync(sourcePath, destinationPath);
} catch (err) {
  console.error(`Halcyon Strike Desk: failed to copy PREDICTED.json: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

console.log(`Halcyon Strike Desk: published ${receipt.handle} (order ${receipt.order.id}) to ${destinationPath}`);
