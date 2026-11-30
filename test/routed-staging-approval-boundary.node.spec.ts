import { expect, it, vi } from 'vitest';
import { reportSupervisedResult } from '../scripts/supervised-operator.mjs';
import { registerSupervisedScenarios } from './support/routed-supervised-scenarios';

registerSupervisedScenarios([
  ['legacy pair', 2],
  ['wrong category', 2],
  ['lost scanner exclusion', 2],
  ['shared admission failure', 2],
  ['discovery', 3],
]);

it('keeps PARTIAL visible and successful at the shell result boundary', () => {
  const record = { status: 'PARTIAL', stage: 'initial', jobs: [
    { key: 'package:company-a:job-a', state: 'qualified' },
    { key: 'package:company-b:job-b', state: 'held', reason: 'MISSING_MATCHING_RULE' },
  ] };
  const output = vi.fn();
  expect(reportSupervisedResult(record, output)).toBe(0);
  expect(JSON.parse(output.mock.calls[0][0])).toEqual(record);
  expect(reportSupervisedResult({ ...record, status: 'BLOCKED' }, output)).toBe(1);
});
