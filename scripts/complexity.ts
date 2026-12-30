// Scores how much more (or less) complex a change makes the app code, and
// writes the report the CI posts on every PR (.github/workflows/ci.yml):
//
//   npm run complexity                      # working tree against origin/main
//   npm run complexity -- --base HEAD~3     # against any ref
//   npm run complexity -- --out report.md --json report.json
//   npm run complexity -- --threshold 40 --function-limit 20
//
// Only `src/` is scored, and never its tests. The metrics, the verdict and
// what each threshold means are in scripts/lib/complexity.ts. It always exits
// 0 when it could score the change: the report says what it found, and
// nothing here fails a build.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import {
    DEFAULT_OPTIONS,
    analyseSource,
    compareComplexity,
    renderReport,
    type FileChange,
} from './lib/complexity';

const SCORED = /^src\/.*\.(tsx?|jsx?|mjs|cjs)$/;
const SKIPPED = /(\.test\.|\.d\.ts$)/;

function isScored(path: string): boolean {
    return SCORED.test(path) && !SKIPPED.test(path);
}

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
}

function numberArg(name: string, fallback: number): number {
    const value = arg(name);
    if (value === undefined) return fallback;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a number, not "${value}"`);
    return n;
}

function git(...args: string[]): string {
    return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function changedFiles(base: string): FileChange[] {
    // Against the working tree, so uncommitted work is scored too. -M pairs a rename with what it was.
    const out = git('diff', '--name-status', '-M', '--no-color', base, '--');
    const changes: FileChange[] = [];
    for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        const [status, first, second] = line.split('\t');
        if (status.startsWith('R')) {
            const [from, to] = [first, second];
            if (isScored(to) || isScored(from)) {
                changes.push({ path: to, previousPath: from, status: 'modified' });
            }
        } else if (isScored(first)) {
            const kind = status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'modified';
            changes.push({ path: first, status: kind });
        }
    }
    return changes;
}

function main() {
    const base = arg('base') ?? 'origin/main';
    const options = {
        threshold: numberArg('threshold', DEFAULT_OPTIONS.threshold),
        functionLimit: numberArg('function-limit', DEFAULT_OPTIONS.functionLimit),
    };

    const changes = changedFiles(base);
    for (const change of changes) {
        const was = change.previousPath ?? change.path;
        if (change.status !== 'added' && isScored(was)) {
            change.before = analyseSource(change.path, git('show', `${base}:${was}`));
        }
        if (change.status !== 'deleted' && isScored(change.path)) {
            change.after = analyseSource(change.path, readFileSync(change.path, 'utf8'));
        }
    }

    const report = compareComplexity(changes, options);
    const markdown = renderReport(report);
    const out = arg('out');
    if (out) writeFileSync(out, markdown);
    else process.stdout.write(markdown);
    const json = arg('json');
    if (json) writeFileSync(json, JSON.stringify(report, null, 2));
    if (out) {
        const delta = report.cognitiveAfter - report.cognitiveBefore;
        console.log(`Complexity: ${report.verdict} (cognitive ${report.cognitiveBefore} → ${report.cognitiveAfter}, ${delta >= 0 ? '+' : ''}${delta}) across ${changes.length} files`);
    }
}

main();
