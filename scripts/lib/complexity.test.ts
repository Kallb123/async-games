import { describe, expect, it } from 'vitest';
import { analyseSource, compareComplexity, renderReport, REPORT_MARKER, type FileChange } from './complexity';

const fn = (source: string, name: string, path = 'a.ts') => {
    const found = analyseSource(path, source).functions.find((f) => f.name === name);
    if (!found) throw new Error(`no function ${name}`);
    return found;
};

describe('analyseSource', () => {
    it("scores the cognitive complexity white paper's sumOfPrimes as 7", () => {
        const source = `
            function sumOfPrimes(max: number) {
                let total = 0;
                OUT: for (let i = 1; i <= max; ++i) {
                    for (let j = 2; j < i; ++j) {
                        if (i % j === 0) {
                            continue OUT;
                        }
                    }
                    total += i;
                }
                return total;
            }`;
        expect(fn(source, 'sumOfPrimes')).toMatchObject({ cognitive: 7, cyclomatic: 4, maxNesting: 3, params: 1 });
    });

    it('charges a whole switch once, where cyclomatic counts every case', () => {
        const source = `
            function getWords(n: number) {
                switch (n) {
                    case 1: return 'one';
                    case 2: return 'a couple';
                    case 3: return 'a few';
                    default: return 'lots';
                }
            }`;
        expect(fn(source, 'getWords')).toMatchObject({ cognitive: 1, cyclomatic: 4 });
    });

    it('charges else if and else without nesting, and each change of logical operator', () => {
        const source = `
            function pick(a: boolean, b: boolean, c: boolean) {
                if (a && b && c) {          // +1 if, +1 for the && run
                    return 1;
                } else if (a || b && c) {   // +1 else if, +2 for || then &&
                    return 2;
                } else {                    // +1
                    return a ? 3 : 4;       // +2 (ternary nested once)
                }
            }`;
        expect(fn(source, 'pick').cognitive).toBe(8);
    });

    it('scores nested functions on their own, named by where they sit', () => {
        const source = `
            export function Board({ cells }: { cells: number[] }) {
                const onClick = (i: number) => {
                    if (i > 0) return;
                };
                return cells.map((c) => (c ? onClick(c) : null));
            }
            class Move { Execute() { if (x) { if (y) {} } } }`;
        const names = analyseSource('a.tsx', source).functions.map((f) => [f.name, f.cognitive]);
        expect(names).toEqual([
            ['Board', 0],
            ['Board > onClick', 1],
            ['Board > map(…)', 1],
            ['Move.Execute', 3],
        ]);
    });

    it('gives a short simple file a high maintainability index', () => {
        const file = analyseSource('a.ts', 'export const add = (a: number, b: number) => a + b;\n');
        expect(file.maintainability).toBeGreaterThan(70);
        expect(file.sloc).toBe(1);
    });
});

describe('compareComplexity', () => {
    const simple = 'function f(a: boolean) { if (a) return 1; return 2; }';
    // Sixteen nested-free ifs: cognitive 16, one over the default limit of 15.
    const tangled = `function f(a: boolean) { ${'if (a) a = !a; '.repeat(16)} }`;

    const change = (before?: string, after?: string): FileChange => ({
        path: 'src/f.ts',
        status: before === undefined ? 'added' : after === undefined ? 'deleted' : 'modified',
        before: before === undefined ? undefined : analyseSource('src/f.ts', before),
        after: after === undefined ? undefined : analyseSource('src/f.ts', after),
    });

    it('reads a small change as about the same', () => {
        const report = compareComplexity([change(simple, simple.replace('if (a)', 'if (a && a)'))]);
        expect(report.verdict).toBe('same');
        expect(report.cognitiveAfter - report.cognitiveBefore).toBe(1);
    });

    it('reads a function crossing the limit as more complex, even under the total threshold', () => {
        const report = compareComplexity([change(simple, tangled)]);
        expect(report.verdict).toBe('more');
        expect(report.newHotspots).toEqual([
            { path: 'src/f.ts', name: 'f', line: 1, before: 1, after: 16 },
        ]);
    });

    it('reads a rise past the threshold as more complex', () => {
        const report = compareComplexity([change(simple, tangled)], { threshold: 25, functionLimit: 100 });
        expect(report.verdict).toBe('same');
        expect(compareComplexity([change(simple, tangled)], { threshold: 10, functionLimit: 100 }).verdict).toBe('more');
    });

    it('reads untangling a hotspot as less complex', () => {
        const report = compareComplexity([change(tangled, simple)]);
        expect(report.verdict).toBe('less');
        expect(report.fixedHotspots.map((h) => h.name)).toEqual(['f']);
    });

    it('renders a comment the workflow can find again', () => {
        const markdown = renderReport(compareComplexity([change(simple, tangled)]));
        expect(markdown.startsWith(REPORT_MARKER)).toBe(true);
        expect(markdown).toContain('**more complex**');
        expect(markdown).toContain('`src/f.ts:1`');
        expect(renderReport(compareComplexity([]))).toContain('No app code');
    });
});
