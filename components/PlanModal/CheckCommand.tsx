// One check with its command in full: wrapped, never cut, because the user approves what they
// read here and seshmux then runs it.

import type { ReactNode } from 'react';
import type { PlanCheck } from '../../lib/client/run-plan';
import styles from './PlanModal.module.scss';

const EXPECT = {
  pass: 'On the starting code it should pass.',
  fail: 'On the starting code it should fail, because the work is not done yet.',
};

export const RUNS_AGENT_CODE =
  'seshmux runs these commands itself, outside any agent and its permission prompts. A check such as npm test also runs code the agents wrote, now and in later rounds.';

export function Command({ text }: { text: string }) {
  return <code className={styles.command}>{text}</code>;
}

export default function CheckCommand({ check, children }: { check: PlanCheck; children?: ReactNode }) {
  return (
    <>
      <div className={styles.itemHead}>
        <span className={styles.itemName}>{check.name}</span>
        {children}
      </div>
      <div className={styles.line}>Proves: {check.proves}</div>
      {check.command ? <Command text={check.command} /> : <div className={styles.dim}>No command. A reviewer judges it.</div>}
      {check.command ? (
        <div className={styles.dim}>{check.expect ? EXPECT[check.expect] : 'No expected result on the starting code is given.'}</div>
      ) : null}
    </>
  );
}
