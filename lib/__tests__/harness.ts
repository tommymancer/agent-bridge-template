// Minimal self-running test harness (`npx tsx <file>`).
// repo tests: named cases, a pass/fail count, exit code 1 on any failure.

type Case = { name: string; fn: () => void | Promise<void> };

const cases: Case[] = [];

export function test(name: string, fn: () => void | Promise<void>): void {
    cases.push({ name, fn });
}

export class AssertionError extends Error {}

export function assert(cond: unknown, msg: string): asserts cond {
    if (!cond) throw new AssertionError(msg);
}

export function assertEq<T>(actual: T, expected: T, msg: string): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) throw new AssertionError(`${msg}\n    expected: ${e}\n    actual:   ${a}`);
}

export function assertClose(actual: number, expected: number, tol: number, msg: string): void {
    if (!(Math.abs(actual - expected) <= tol)) throw new AssertionError(`${msg}: expected ${expected} ± ${tol}, got ${actual}`);
}

export async function run(title: string): Promise<void> {
    let passed = 0;
    const failures: string[] = [];
    console.log(`\n${title}`);
    for (const c of cases) {
        try {
            await c.fn();
            passed++;
            console.log(`  ✓ ${c.name}`);
        } catch (e) {
            failures.push(c.name);
            console.log(`  ✗ ${c.name}\n    ${(e as Error).message}`);
        }
    }
    console.log(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length > 0) process.exit(1);
}
