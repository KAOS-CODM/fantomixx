// Local CBZ -> B2 migration runner (Phase 1C.1 infrastructure).
//
// Currently supports migrating a single **local** CBZ file through the
// resumable ledger-backed runner. There is deliberately no production
// PocketBase source yet: chapters are addressed by explicit local file and
// IDs. A real (non-dry-run) run requires --allow-b2-write; without it the
// command refuses to touch B2. This script is not invoked by any test
// suite automatically.
//
// Usage:
//   node migrate_b2.js --cbz <path> --comic-id <id> --chapter-id <id>
//     --order <n> [--title <title>] [--ledger <path>] [--dry-run]
//     [--allow-b2-write]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalFileChapterSource, runMigration } from './storage/migrateCbz.js';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--allow-b2-write') args.allowB2Write = true;
    else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Missing value for --${key}.`);
      }
      args[key] = value;
      i += 1;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const required = ['cbz', 'comic-id', 'chapter-id', 'order'];
  const missing = required.filter((key) => !args[key]);
  if (missing.length) {
    throw new Error(`Missing required option(s): ${missing.map((key) => `--${key}`).join(', ')}.`);
  }
  const order = Number(args.order);
  if (!Number.isFinite(order)) throw new Error('--order must be a number.');

  if (!args.dryRun && !args.allowB2Write) {
    console.log('Refusing to run: a real migration requires --allow-b2-write (use --dry-run to preview the plan).');
    process.exitCode = 2;
    return;
  }

  const source = createLocalFileChapterSource({
    filePath: args.cbz,
    comicId: args['comic-id'],
    chapterId: args['chapter-id'],
    order,
    title: args.title || ''
  });
  const summary = await runMigration({
    chapters: [source],
    ledgerPath: args.ledger,
    dryRun: args.dryRun === true,
    quiet: false
  });
  if (summary.dryRun) {
    for (const plan of summary.planned) {
      console.log(`dry-run: chapter ${plan.chapterId} action=${plan.action} destination=${plan.destination.prefix}`);
    }
    console.log('dry-run: no files downloaded, uploaded, or written.');
    return;
  }
  for (const result of summary.results) {
    console.log(`result: chapter=${result.chapterId} status=${result.status}${result.code ? ` code=${result.code}` : ''}${result.stage ? ` stage=${result.stage}` : ''}`);
  }
  if (summary.failed) process.exitCode = 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.log(`FAIL migration runner: code=${error?.code || error?.name || 'Error'} stage=${error?.stage || 'n/a'}`);
    process.exitCode = 1;
  });
}
