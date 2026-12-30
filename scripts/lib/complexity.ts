// The work behind scripts/complexity.ts, kept apart from the script so a test
// can score snippets with no git and no files.
//
// It scores code three ways, all read straight off the TypeScript syntax tree:
//
// - **Cognitive complexity** (SonarSource, G. Ann Campbell, 2017): how hard a
//   function is to *read*. Every break in the straight-line flow (an if, a
//   loop, a catch, a ternary, a run of && / ||) costs one, and costs one more
//   for each level of nesting it sits inside, so deep nesting is what it
//   punishes. An `else if` / `else` costs one with no nesting charge, and a
//   whole switch costs one however many cases it has. This is the headline
//   number, and what the verdict is read from.
// - **Cyclomatic complexity** (McCabe, 1976): how many independent paths a
//   function has, so roughly how many tests it takes to cover. Flat: one plus
//   one per decision (each case, each && / || / ??), nesting is free.
// - **Maintainability index** per file (the 0–100 Visual Studio scaling of
//   Oman & Hagemeister's formula): Halstead volume, cyclomatic complexity and
//   lines of code rolled into one score. Long files sink it whatever they hold,
//   so it is reported for context and never read for the verdict.
//
// Each function is scored on its own body. A function written inside another
// (a callback, a handler in a component) is its own entry, starting from no
// nesting, rather than being added to the one around it: a component full of
// small handlers shouldn't read as one enormous function. Code outside any
// function is scored as the file's "(top level)".
//
// Two departures from Sonar's rules, both for simplicity: recursion earns no
// increment, and nesting a function inside another doesn't deepen the inner
// one's nesting.

import ts from 'typescript';

export interface FunctionMetrics {
    /** The function's name, prefixed by the functions it sits inside (`Board > onClick`). */
    name: string;
    /** 1-based line the function starts on. */
    line: number;
    cognitive: number;
    cyclomatic: number;
    /** Deepest nesting of ifs, loops, switches, catches and ternaries in the body. */
    maxNesting: number;
    lines: number;
    params: number;
}

export interface FileMetrics {
    path: string;
    functions: FunctionMetrics[];
    /** Summed over every function in the file, top level included. */
    cognitive: number;
    cyclomatic: number;
    /** Lines holding at least one token (no blanks, no comment-only lines). */
    sloc: number;
    halsteadVolume: number;
    /** 0–100, higher is easier to maintain. */
    maintainability: number;
}

type FunctionLike =
    | ts.FunctionDeclaration
    | ts.FunctionExpression
    | ts.ArrowFunction
    | ts.MethodDeclaration
    | ts.ConstructorDeclaration
    | ts.GetAccessorDeclaration
    | ts.SetAccessorDeclaration;

function isFunctionLike(node: ts.Node): node is FunctionLike {
    return (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isConstructorDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node)
    );
}

const LOGICAL_OPERATORS = new Set([
    ts.SyntaxKind.AmpersandAmpersandToken,
    ts.SyntaxKind.BarBarToken,
    ts.SyntaxKind.QuestionQuestionToken,
]);

const LOGICAL_ASSIGNMENTS = new Set([
    ts.SyntaxKind.AmpersandAmpersandEqualsToken,
    ts.SyntaxKind.BarBarEqualsToken,
    ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

function isLoop(node: ts.Node): boolean {
    return (
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node)
    );
}

function propertyNameText(name: ts.PropertyName | ts.BindingName | ts.JsxAttributeName, file: ts.SourceFile): string {
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
        return name.text;
    }
    return name.getText(file);
}

/** What a reader would call this function: its own name, or what it's assigned to or passed to. */
function functionName(node: FunctionLike, file: ts.SourceFile): string {
    if (ts.isConstructorDeclaration(node)) return `${node.parent.name?.text ?? '(class)'}.constructor`;
    if (node.name) {
        let own = propertyNameText(node.name, file);
        // A method is named for its class (Move.Execute), so two classes' Execute methods stay apart.
        if (!ts.isFunctionDeclaration(node) && ts.isClassLike(node.parent)) {
            own = `${node.parent.name?.text ?? '(class)'}.${own}`;
        }
        if (ts.isGetAccessorDeclaration(node)) return `get ${own}`;
        if (ts.isSetAccessorDeclaration(node)) return `set ${own}`;
        return own;
    }
    let parent = node.parent;
    while (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent)) {
        parent = parent.parent;
    }
    if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
        return propertyNameText(parent.name, file);
    }
    if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent)) {
        return propertyNameText(parent.parent.name, file);
    }
    if (ts.isCallExpression(parent)) {
        const callee = parent.expression;
        const calleeName = ts.isIdentifier(callee)
            ? callee.text
            : ts.isPropertyAccessExpression(callee)
              ? callee.name.text
              : 'call';
        // A function passed to a wrapper (memo, forwardRef, useCallback) takes the name it's stored under.
        const outer = parent.parent;
        if (ts.isVariableDeclaration(outer) || ts.isPropertyAssignment(outer)) {
            return `${propertyNameText(outer.name, file)} (${calleeName})`;
        }
        return `${calleeName}(…)`;
    }
    if (ts.isExportAssignment(parent)) return 'default export';
    return '(anonymous)';
}

interface Score {
    cognitive: number;
    cyclomatic: number;
    maxNesting: number;
}

/**
 * Scores one function's own body (or the file's top level), leaving nested
 * functions to be scored on their own. `nested` collects them.
 */
function scoreBody(root: ts.Node, nested: FunctionLike[]): Score {
    const score: Score = { cognitive: 0, cyclomatic: 1, maxNesting: 0 };

    const structural = (nesting: number) => {
        score.cognitive += 1 + nesting;
        score.cyclomatic += 1;
        score.maxNesting = Math.max(score.maxNesting, nesting + 1);
    };

    const visit = (node: ts.Node, nesting: number): void => {
        if (node !== root && isFunctionLike(node)) {
            nested.push(node);
            return;
        }

        if (ts.isIfStatement(node)) {
            visitIf(node, nesting, false);
            return;
        }
        if (ts.isConditionalExpression(node)) {
            structural(nesting);
            visit(node.condition, nesting);
            visit(node.whenTrue, nesting + 1);
            visit(node.whenFalse, nesting + 1);
            return;
        }
        if (ts.isSwitchStatement(node)) {
            score.cognitive += 1 + nesting;
            score.maxNesting = Math.max(score.maxNesting, nesting + 1);
            visit(node.expression, nesting);
            for (const clause of node.caseBlock.clauses) {
                if (ts.isCaseClause(clause)) {
                    score.cyclomatic += 1;
                    visit(clause.expression, nesting + 1);
                }
                clause.statements.forEach((s) => visit(s, nesting + 1));
            }
            return;
        }
        if (isLoop(node)) {
            structural(nesting);
            ts.forEachChild(node, (child) => {
                const isBody = (node as ts.IterationStatement).statement === child;
                visit(child, isBody ? nesting + 1 : nesting);
            });
            return;
        }
        if (ts.isCatchClause(node)) {
            structural(nesting);
            visit(node.block, nesting + 1);
            return;
        }
        if ((ts.isBreakStatement(node) || ts.isContinueStatement(node)) && node.label) {
            score.cognitive += 1;
        }
        if (ts.isBinaryExpression(node)) {
            const op = node.operatorToken.kind;
            if (LOGICAL_OPERATORS.has(op)) {
                score.cyclomatic += 1;
                // A run of the same operator (a && b && c) costs one; each change of operator costs another.
                const parent = node.parent;
                const continuesRun = ts.isBinaryExpression(parent) && parent.operatorToken.kind === op;
                if (!continuesRun) score.cognitive += 1;
            } else if (LOGICAL_ASSIGNMENTS.has(op)) {
                score.cyclomatic += 1;
                score.cognitive += 1;
            }
        }
        ts.forEachChild(node, (child) => visit(child, nesting));
    };

    const visitIf = (node: ts.IfStatement, nesting: number, isElseIf: boolean): void => {
        if (isElseIf) {
            score.cognitive += 1;
            score.cyclomatic += 1;
            score.maxNesting = Math.max(score.maxNesting, nesting + 1);
        } else {
            structural(nesting);
        }
        visit(node.expression, nesting);
        visit(node.thenStatement, nesting + 1);
        const otherwise = node.elseStatement;
        if (!otherwise) return;
        if (ts.isIfStatement(otherwise)) {
            visitIf(otherwise, nesting, true);
        } else {
            score.cognitive += 1;
            visit(otherwise, nesting + 1);
        }
    };

    if (isFunctionLike(root)) {
        root.parameters.forEach((p) => visit(p, 0));
        if (root.body) visit(root.body, 0);
    } else {
        ts.forEachChild(root, (child) => visit(child, 0));
    }
    return score;
}

function scriptKind(path: string): ts.ScriptKind {
    if (path.endsWith('.tsx')) return ts.ScriptKind.TSX;
    if (path.endsWith('.jsx')) return ts.ScriptKind.JSX;
    if (/\.[cm]?js$/.test(path)) return ts.ScriptKind.JS;
    return ts.ScriptKind.TS;
}

const OPERAND_KINDS = new Set([
    ts.SyntaxKind.Identifier,
    ts.SyntaxKind.PrivateIdentifier,
    ts.SyntaxKind.NumericLiteral,
    ts.SyntaxKind.BigIntLiteral,
    ts.SyntaxKind.StringLiteral,
    ts.SyntaxKind.RegularExpressionLiteral,
    ts.SyntaxKind.NoSubstitutionTemplateLiteral,
    ts.SyntaxKind.TemplateHead,
    ts.SyntaxKind.TemplateMiddle,
    ts.SyntaxKind.TemplateTail,
    ts.SyntaxKind.JsxText,
    ts.SyntaxKind.TrueKeyword,
    ts.SyntaxKind.FalseKeyword,
    ts.SyntaxKind.NullKeyword,
    ts.SyntaxKind.ThisKeyword,
]);

/**
 * Halstead volume and source lines, from the file's tokens: identifiers and
 * literals are operands, every other token (keywords, punctuation) an operator.
 */
function halstead(file: ts.SourceFile): { volume: number; sloc: number } {
    const operators = new Map<string, number>();
    const operands = new Map<string, number>();
    const lines = new Set<number>();
    const visit = (node: ts.Node) => {
        if (node.kind >= ts.SyntaxKind.FirstToken && node.kind <= ts.SyntaxKind.LastToken) {
            if (node.kind === ts.SyntaxKind.EndOfFileToken) return;
            const text = node.getText(file);
            const bucket = OPERAND_KINDS.has(node.kind) ? operands : operators;
            bucket.set(text, (bucket.get(text) ?? 0) + 1);
            const start = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
            const end = file.getLineAndCharacterOfPosition(node.getEnd()).line;
            for (let l = start; l <= end; l++) lines.add(l);
            return;
        }
        // Tokens aren't children in the AST, so walk the full child list to reach them.
        node.getChildren(file).forEach(visit);
    };
    visit(file);
    const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
    const length = sum(operators) + sum(operands);
    const vocabulary = operators.size + operands.size;
    const volume = vocabulary > 1 ? length * Math.log2(vocabulary) : 0;
    return { volume, sloc: lines.size };
}

function maintainabilityIndex(volume: number, cyclomatic: number, sloc: number): number {
    if (sloc === 0) return 100;
    const raw = 171 - 5.2 * Math.log(Math.max(volume, 1)) - 0.23 * cyclomatic - 16.2 * Math.log(sloc);
    return Math.max(0, Math.min(100, (raw * 100) / 171));
}

export function analyseSource(path: string, text: string): FileMetrics {
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(path));
    const functions: FunctionMetrics[] = [];
    const seen = new Map<string, number>();

    const record = (name: string, node: ts.Node, score: Score, params: number) => {
        // Two functions with one name in one file (two `onClick`s) get #2, #3 so they can be told apart.
        const count = (seen.get(name) ?? 0) + 1;
        seen.set(name, count);
        const start = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
        const end = file.getLineAndCharacterOfPosition(node.getEnd()).line;
        functions.push({
            name: count === 1 ? name : `${name} #${count}`,
            line: start + 1,
            ...score,
            lines: end - start + 1,
            params,
        });
    };

    const scoreFunctions = (fns: FunctionLike[], prefix: string) => {
        for (const fn of fns) {
            const name = prefix + functionName(fn, file);
            const nested: FunctionLike[] = [];
            const score = scoreBody(fn, nested);
            record(name, fn, score, fn.parameters.length);
            scoreFunctions(nested, `${name} > `);
        }
    };

    const topLevel: FunctionLike[] = [];
    const topScore = scoreBody(file, topLevel);
    if (topScore.cognitive > 0) record('(top level)', file, topScore, 0);
    scoreFunctions(topLevel, '');

    const cognitive = functions.reduce((a, f) => a + f.cognitive, 0);
    const cyclomatic = functions.reduce((a, f) => a + f.cyclomatic, 0);
    const { volume, sloc } = halstead(file);
    return {
        path,
        functions,
        cognitive,
        cyclomatic,
        sloc,
        halsteadVolume: volume,
        maintainability: maintainabilityIndex(volume, cyclomatic, sloc),
    };
}

// ---------------------------------------------------------------------------
// Comparing two versions of the code

export interface ComplexityOptions {
    /** Net change in total cognitive complexity past which the change counts as more (or less) complex. */
    threshold: number;
    /** Cognitive complexity past which one function is a hotspot (Sonar's default is 15). */
    functionLimit: number;
}

export const DEFAULT_OPTIONS: ComplexityOptions = { threshold: 25, functionLimit: 15 };

export interface FileChange {
    path: string;
    /** Where the file was before a rename, when it was renamed. */
    previousPath?: string;
    status: 'added' | 'deleted' | 'modified';
    before?: FileMetrics;
    after?: FileMetrics;
}

export interface FileDelta {
    path: string;
    status: FileChange['status'];
    cognitiveBefore: number;
    cognitiveAfter: number;
    cyclomaticBefore: number;
    cyclomaticAfter: number;
    maintainabilityBefore?: number;
    maintainabilityAfter?: number;
}

export interface Hotspot {
    path: string;
    name: string;
    line: number;
    /** Undefined when the function is new. */
    before?: number;
    /** Undefined when the function is gone. */
    after?: number;
}

export type Verdict = 'more' | 'less' | 'same';

export interface ComplexityReport {
    options: ComplexityOptions;
    files: FileDelta[];
    cognitiveBefore: number;
    cognitiveAfter: number;
    cyclomaticBefore: number;
    cyclomaticAfter: number;
    functionsBefore: number;
    functionsAfter: number;
    /** Functions over the limit that are new, or were under it and aren't now. */
    newHotspots: Hotspot[];
    /** Functions that were already over the limit and got worse. */
    worsenedHotspots: Hotspot[];
    /** Functions that were over the limit and are now under it, or gone. */
    fixedHotspots: Hotspot[];
    verdict: Verdict;
}

export function compareComplexity(changes: FileChange[], options: ComplexityOptions = DEFAULT_OPTIONS): ComplexityReport {
    const limit = options.functionLimit;
    const files: FileDelta[] = [];
    const newHotspots: Hotspot[] = [];
    const worsenedHotspots: Hotspot[] = [];
    const fixedHotspots: Hotspot[] = [];
    let functionsBefore = 0;
    let functionsAfter = 0;

    for (const change of changes) {
        const { before, after } = change;
        files.push({
            path: change.path,
            status: change.status,
            cognitiveBefore: before?.cognitive ?? 0,
            cognitiveAfter: after?.cognitive ?? 0,
            cyclomaticBefore: before?.cyclomatic ?? 0,
            cyclomaticAfter: after?.cyclomatic ?? 0,
            maintainabilityBefore: before?.maintainability,
            maintainabilityAfter: after?.maintainability,
        });
        functionsBefore += before?.functions.length ?? 0;
        functionsAfter += after?.functions.length ?? 0;

        const old = new Map((before?.functions ?? []).map((f) => [f.name, f]));
        const now = new Map((after?.functions ?? []).map((f) => [f.name, f]));
        for (const fn of now.values()) {
            const was = old.get(fn.name);
            const spot: Hotspot = { path: change.path, name: fn.name, line: fn.line, before: was?.cognitive, after: fn.cognitive };
            if (fn.cognitive > limit && (!was || was.cognitive <= limit)) newHotspots.push(spot);
            else if (fn.cognitive > limit && was && fn.cognitive > was.cognitive) worsenedHotspots.push(spot);
            else if (fn.cognitive <= limit && was && was.cognitive > limit) fixedHotspots.push(spot);
        }
        for (const was of old.values()) {
            if (!now.has(was.name) && was.cognitive > limit) {
                fixedHotspots.push({ path: change.path, name: was.name, line: was.line, before: was.cognitive });
            }
        }
    }

    const total = (key: 'cognitiveBefore' | 'cognitiveAfter' | 'cyclomaticBefore' | 'cyclomaticAfter') =>
        files.reduce((a, f) => a + f[key], 0);
    const cognitiveBefore = total('cognitiveBefore');
    const cognitiveAfter = total('cognitiveAfter');
    const delta = cognitiveAfter - cognitiveBefore;

    const bySize = (a: Hotspot, b: Hotspot) => (b.after ?? b.before ?? 0) - (a.after ?? a.before ?? 0);
    newHotspots.sort(bySize);
    worsenedHotspots.sort(bySize);
    fixedHotspots.sort(bySize);

    let verdict: Verdict = 'same';
    if (delta > options.threshold || newHotspots.length > 0 || worsenedHotspots.length > 0) verdict = 'more';
    else if (delta < -options.threshold || fixedHotspots.length > 0) verdict = 'less';

    return {
        options,
        files,
        cognitiveBefore,
        cognitiveAfter,
        cyclomaticBefore: total('cyclomaticBefore'),
        cyclomaticAfter: total('cyclomaticAfter'),
        functionsBefore,
        functionsAfter,
        newHotspots,
        worsenedHotspots,
        fixedHotspots,
        verdict,
    };
}

// ---------------------------------------------------------------------------
// The PR comment

/** Hidden in the comment so the workflow can find and update its own comment rather than adding another. */
export const REPORT_MARKER = '<!-- complexity-report -->';

const signed = (n: number, digits = 0) => {
    const fixed = n.toFixed(digits);
    if (Number(fixed) === 0) return '±0';
    return n > 0 ? `+${fixed}` : fixed;
};

const HEADLINES: Record<Verdict, string> = {
    more: '🔺 This PR makes the app code **more complex**',
    less: '🟢 This PR makes the app code **less complex**',
    same: '⚪ This PR leaves the app code’s complexity **about the same**',
};

function hotspotRows(title: string, spots: Hotspot[], max = 10): string[] {
    if (spots.length === 0) return [];
    const rows = spots.slice(0, max).map((s) => {
        const before = s.before === undefined ? 'new' : String(s.before);
        const after = s.after === undefined ? 'removed' : String(s.after);
        return `| \`${s.name}\` | \`${s.path}:${s.line}\` | ${before} | ${after} |`;
    });
    const more = spots.length > max ? [`| …and ${spots.length - max} more | | | |`] : [];
    return [`**${title}**`, '', '| Function | Where | Before | After |', '|---|---|--:|--:|', ...rows, ...more, ''];
}

export function renderReport(report: ComplexityReport): string {
    const { options } = report;
    const lines = [REPORT_MARKER, '## Code complexity', ''];

    if (report.files.length === 0) {
        lines.push('No app code (`src/`) changed in this PR, so there is nothing to score.');
        return lines.join('\n') + '\n';
    }

    const delta = report.cognitiveAfter - report.cognitiveBefore;
    lines.push(HEADLINES[report.verdict], '');

    const reasons: string[] = [];
    if (delta > options.threshold) reasons.push(`total cognitive complexity rose by ${delta}, past the threshold of ${options.threshold}`);
    if (delta < -options.threshold) reasons.push(`total cognitive complexity fell by ${-delta}, past the threshold of ${options.threshold}`);
    if (report.newHotspots.length > 0) {
        reasons.push(`${report.newHotspots.length} function${report.newHotspots.length === 1 ? ' is' : 's are'} newly over the per-function limit of ${options.functionLimit}`);
    }
    if (report.worsenedHotspots.length > 0) {
        reasons.push(`${report.worsenedHotspots.length} function${report.worsenedHotspots.length === 1 ? '' : 's'} already over the limit got worse`);
    }
    if (report.verdict === 'less' && report.fixedHotspots.length > 0) {
        reasons.push(`${report.fixedHotspots.length} function${report.fixedHotspots.length === 1 ? ' is' : 's are'} no longer over the limit`);
    }
    if (reasons.length === 0) {
        reasons.push(`total cognitive complexity changed by ${signed(delta)}, within ±${options.threshold}, and no function crossed the limit of ${options.functionLimit}`);
    }
    lines.push(`Because ${reasons.join('; ')}.`, '');

    const fnDelta = report.functionsAfter - report.functionsBefore;
    lines.push(
        '| Changed files | Before | After | Change |',
        '|---|--:|--:|--:|',
        `| Cognitive complexity (total) | ${report.cognitiveBefore} | ${report.cognitiveAfter} | ${signed(delta)} |`,
        `| Cyclomatic complexity (total) | ${report.cyclomaticBefore} | ${report.cyclomaticAfter} | ${signed(report.cyclomaticAfter - report.cyclomaticBefore)} |`,
        `| Functions | ${report.functionsBefore} | ${report.functionsAfter} | ${signed(fnDelta)} |`,
        '',
    );

    lines.push(
        ...hotspotRows(`New functions over the limit of ${options.functionLimit}`, report.newHotspots),
        ...hotspotRows('Already over the limit, and now worse', report.worsenedHotspots),
        ...hotspotRows('No longer over the limit', report.fixedHotspots),
    );

    const changed = report.files
        .filter((f) => f.cognitiveAfter !== f.cognitiveBefore || f.cyclomaticAfter !== f.cyclomaticBefore)
        .sort((a, b) => Math.abs(b.cognitiveAfter - b.cognitiveBefore) - Math.abs(a.cognitiveAfter - a.cognitiveBefore));
    if (changed.length > 0) {
        const mi = (n?: number) => (n === undefined ? '–' : n.toFixed(0));
        const rows = changed.slice(0, 25).map((f) => {
            const tag = f.status === 'modified' ? '' : ` (${f.status})`;
            return `| \`${f.path}\`${tag} | ${f.cognitiveBefore} → ${f.cognitiveAfter} (${signed(f.cognitiveAfter - f.cognitiveBefore)}) | ${f.cyclomaticBefore} → ${f.cyclomaticAfter} | ${mi(f.maintainabilityBefore)} → ${mi(f.maintainabilityAfter)} |`;
        });
        if (changed.length > 25) rows.push(`| …and ${changed.length - 25} more files | | | |`);
        lines.push(
            `<details><summary>Per file (${changed.length} changed)</summary>`,
            '',
            '| File | Cognitive | Cyclomatic | Maintainability |',
            '|---|--:|--:|--:|',
            ...rows,
            '',
            '</details>',
            '',
        );
    }

    lines.push(
        '<details><summary>How this is scored</summary>',
        '',
        '- **Cognitive complexity** (SonarSource): how hard code is to read. Each `if`, loop, `catch`, ternary, `switch` and run of `&&`/`||`/`??` costs 1, plus 1 more for every level it is nested inside. The verdict is read from this.',
        '- **Cyclomatic complexity** (McCabe): the number of independent paths through a function — roughly how many tests it takes to cover it.',
        '- **Maintainability index** (0–100, higher is better): Halstead volume, cyclomatic complexity and lines of code combined. Long files score low whatever they hold, so it is shown for context only.',
        '',
        `The PR is **more complex** when total cognitive complexity across the changed \`src/\` files rises by more than **${options.threshold}**, or any function goes over (or gets worse while over) **${options.functionLimit}**. It is **less complex** when the total falls by more than ${options.threshold}, or a function drops back under the limit. Tests are not scored. Each nested function (a callback, a handler) is scored on its own. Run it locally with \`npm run complexity\`.`,
        '',
        '</details>',
    );
    return lines.join('\n') + '\n';
}
