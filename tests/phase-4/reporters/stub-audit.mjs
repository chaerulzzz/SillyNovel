/**
 * Phase 4 stub audit — a node:test custom reporter.
 *
 * Sorts every failing TEST (suites are ignored) into:
 *   - expected:   the typed NotImplementedError from extension/lib/retrieval.js;
 *   - unexpected: anything else — import errors, malformed fixtures, ordinary
 *                 assertion failures, timeouts.
 * and counts skips and passes. While retrieval.js is still a stub, a healthy
 * run is "every failure expected, zero unexpected". As checkpoints 4–6 land,
 * expected failures turn into passes; an unexpected one is always a real bug.
 *
 *   node --test --test-reporter=./tests/phase-4/reporters/stub-audit.mjs tests/phase-4/retrieval.test.js
 *
 * It reports; it does not change the exit status. node --test still exits 1
 * while any test fails.
 */

const NOT_IMPLEMENTED_CODE = 'SILLYNOVEL_NOT_IMPLEMENTED';
const NOT_IMPLEMENTED_MESSAGE = /is not implemented yet \(Phase 4\)\.$/;

/** The error the test body threw, unwrapped from node:test's own wrapper. */
function thrownBy(error) {
    let current = error;
    while (current && current.code === 'ERR_TEST_FAILURE' && current.cause) {
        current = current.cause;
    }
    return current;
}

function isNotImplemented(error) {
    if (!error) {
        return false;
    }
    // Errors cross a process boundary on the way here, so check every
    // property that survives serialization, not the class.
    return error.code === NOT_IMPLEMENTED_CODE
        || (error.name === 'NotImplementedError' && NOT_IMPLEMENTED_MESSAGE.test(String(error.message)));
}

function describeError(error) {
    if (!error) {
        return 'no error object';
    }
    const name = error.name ?? error.constructor?.name ?? 'Error';
    const code = error.code ? ` [${error.code}]` : '';
    return `${name}${code}: ${String(error.message ?? error).split('\n')[0]}`;
}

export default async function* stubAudit(source) {
    const expected = [];
    const unexpected = [];
    const passed = [];
    const skipped = [];
    const diagnostics = [];

    for await (const event of source) {
        const data = event.data ?? {};
        const isSuite = data.details?.type === 'suite';

        switch (event.type) {
            case 'test:pass':
                if (isSuite) {
                    break;
                }
                if (data.skip !== undefined && data.skip !== false) {
                    skipped.push({ name: data.name, reason: typeof data.skip === 'string' ? data.skip : '' });
                } else {
                    passed.push(data.name);
                }
                break;
            case 'test:fail': {
                const wrapper = data.details?.error;
                if (isSuite || wrapper?.failureType === 'subtestsFailed') {
                    break;
                }
                const error = thrownBy(wrapper);
                (isNotImplemented(error) ? expected : unexpected).push({ name: data.name, error: describeError(error) });
                break;
            }
            case 'test:diagnostic':
                diagnostics.push(data.message);
                break;
            default:
                break;
        }
    }

    const lines = [];
    lines.push('Phase 4 stub audit');
    lines.push('──────────────────');
    lines.push(`tests run (not skipped):    ${passed.length + expected.length + unexpected.length}`);
    lines.push(`  passed:                   ${passed.length}`);
    lines.push(`  expected failures:        ${expected.length}   (NotImplementedError)`);
    lines.push(`  UNEXPECTED failures:      ${unexpected.length}`);
    lines.push(`skipped:                    ${skipped.length}`);
    lines.push('');

    if (unexpected.length > 0) {
        lines.push('UNEXPECTED — real failures:');
        for (const item of unexpected) {
            lines.push(`  ✖ ${item.name}`);
            lines.push(`      ${item.error}`);
        }
        lines.push('');
    }
    if (passed.length > 0) {
        lines.push('Passed:');
        for (const name of passed) {
            lines.push(`  ✔ ${name}`);
        }
        lines.push('');
    }
    if (expected.length > 0) {
        lines.push('Waiting on implementation:');
        for (const item of expected) {
            lines.push(`  · ${item.name}`);
        }
        lines.push('');
    }
    if (skipped.length > 0) {
        lines.push('Skipped:');
        for (const item of skipped) {
            lines.push(`  ↷ ${item.name}${item.reason ? ` — ${item.reason}` : ''}`);
        }
        lines.push('');
    }

    lines.push(unexpected.length === 0
        ? 'VERDICT: OK — every failure is the expected NotImplementedError.'
        : `VERDICT: ${unexpected.length} UNEXPECTED failure(s) — investigate before continuing.`);

    yield `${lines.join('\n')}\n`;
}
