'use client';
// The structured part of a plan: who does what, beside whom, on which model, and how it is
// checked. Short by default, with goals closed. Every field can be edited before approving.

import { useState } from 'react';
import {
  buildSteps,
  removeAgent,
  REVIEWERS,
  rolesInUse,
  RUN_ROLES,
  type ModelRole,
  type PlanAgent,
  type PlanCheck,
  type RunRole,
  type RunSpec,
} from '../../lib/client/run-plan';
import { useDetectedProviders } from '../../lib/client/providers';
import type { ProviderId } from '../../lib/client/types';
import ModelSelect from '../ModelSelect/ModelSelect';
import Button from '../ui/Button/Button';
import Checkbox from '../ui/Checkbox/Checkbox';
import { PROV } from '../ui/ProviderBadge/ProviderBadge';
import Notice from '../ui/Notice/Notice';
import Select from '../ui/Select/Select';
import TextInput from '../ui/TextInput/TextInput';
import CheckCommand, { Command, RUNS_AGENT_CODE } from './CheckCommand';
import styles from './PlanModal.module.scss';

type PlanSpecProps = { spec: RunSpec; onChange: (spec: RunSpec) => void };

const count = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
const toText = (list: string[]) => list.join('\n');
// Empty lines stay while typing; cleanSpec drops them on approval.
const toList = (text: string) => (text ? text.split('\n') : []);

export default function PlanSpec({ spec, onChange }: PlanSpecProps) {
  const providers = useDetectedProviders();
  const [editing, setEditing] = useState<Set<string>>(new Set()); // 'agent x', 'check x', 'setup'
  const toggle = (id: string) =>
    setEditing((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const set = (patch: Partial<RunSpec>) => onChange({ ...spec, ...patch });
  const setAgent = (key: string, patch: Partial<PlanAgent>) =>
    set({ agents: spec.agents.map((a) => (a.key === key ? { ...a, ...patch } : a)) });
  const setCheck = (id: string, patch: Partial<PlanCheck>) =>
    set({ checks: spec.checks.map((c) => (c.id === id ? { ...c, ...patch } : c)) });
  const setPolicy = (patch: Partial<NonNullable<RunSpec['policy']>>) =>
    set({ policy: { autoFix: false, autoRounds: 0, ...spec.policy, ...patch } });
  const setModel = (role: ModelRole, provider: ProviderId, model: string) =>
    set({ models: { ...spec.models, [role]: { provider, model } } });
  const nameOf = (key: string) => spec.agents.find((a) => a.key === key)?.name ?? key;
  const hasHarness = spec.agents.some((a) => a.role === 'harness');
  const runsCommands = !!spec.setup || spec.checks.some((c) => c.command);

  const editButton = (id: string, what: string) => (
    <Button variant="link" title={`${editing.has(id) ? 'Close' : 'Edit'} ${what}`} onClick={() => toggle(id)}>
      {editing.has(id) ? 'Done' : 'Edit'}
    </Button>
  );

  const renderAgent = (a: PlanAgent) => (
    <li key={a.key} className={styles.item}>
      <div className={styles.itemHead}>
        <span className={styles.itemName}>{a.name}</span>
        <span className={styles.dim}>{a.role}</span>
        <span className={styles.itemActions}>
          {editButton(`agent ${a.key}`, a.name)}
          <Button variant="link" title={`Remove ${a.name} from the plan`} onClick={() => onChange(removeAgent(spec, a.key))}>
            Remove
          </Button>
        </span>
      </div>
      {editing.has(`agent ${a.key}`) ? (
        <>
          <label className={styles.field}>
            <span className={styles.label}>Name</span>
            <TextInput value={a.name} onChange={(name) => setAgent(a.key, { name })} />
          </label>
          <label className={styles.field}>
            <span className={styles.label}>Role</span>
            <Select options={RUN_ROLES} value={a.role} onChange={(role) => setAgent(a.key, { role: role as RunRole })} />
          </label>
          <label className={styles.field}>
            <span className={styles.label}>Goal</span>
            <TextInput value={a.goal} onChange={(goal) => setAgent(a.key, { goal })} multiline={8} />
          </label>
          <label className={styles.field}>
            <span className={styles.label}>May change only (one file or folder per line)</span>
            <TextInput value={toText(a.owns)} onChange={(t) => setAgent(a.key, { owns: toList(t) })} multiline={3} />
          </label>
          <label className={styles.field}>
            <span className={styles.label}>Done when (one check per line)</span>
            <TextInput value={toText(a.checks)} onChange={(t) => setAgent(a.key, { checks: toList(t) })} multiline={3} />
          </label>
          {spec.agents.length > 1 ? (
            <div className={styles.field}>
              <span className={styles.label}>Waits for</span>
              <div className={styles.options}>
                {spec.agents
                  .filter((b) => b.key !== a.key)
                  .map((b) => (
                    <label key={b.key} className={styles.option}>
                      <Checkbox
                        checked={a.after.includes(b.key)}
                        label={`${a.name} waits for ${b.name}`}
                        onChange={(on) =>
                          setAgent(a.key, { after: on ? [...a.after, b.key] : a.after.filter((k) => k !== b.key) })
                        }
                      />
                      <span>{b.name}</span>
                    </label>
                  ))}
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div className={styles.line}>May change: {a.owns.join(', ') || 'nothing yet'}</div>
          {a.after.length ? <div className={styles.line}>Waits for: {a.after.map(nameOf).join(', ')}</div> : null}
          {a.checks.length ? <div className={styles.line}>Done when: {a.checks.join('; ')}</div> : null}
          <details>
            <summary className={styles.summary}>Goal</summary>
            <div className={styles.prose}>{a.goal}</div>
          </details>
        </>
      )}
    </li>
  );

  return (
    <>
      <label className={styles.field}>
        <span className={styles.label}>Why this many agents</span>
        <TextInput value={spec.why} onChange={(why) => set({ why })} multiline={3} />
      </label>

      <section className={styles.part} aria-label="Agents">
        <h4 className={styles.partTitle}>Agents ({spec.agents.length})</h4>
        {buildSteps(spec).map((step, i) => (
          <div key={i} className={styles.step}>
            <div className={styles.stepTitle}>{step.title}</div>
            <ul className={styles.list}>{step.agents.map(renderAgent)}</ul>
          </div>
        ))}
      </section>

      <section className={styles.part} aria-label="Models">
        <h4 className={styles.partTitle}>Models</h4>
        {rolesInUse(spec).map((role) => {
          const provider = spec.models[role]?.provider ?? providers[0];
          // A provider the plan names but this machine lacks stays visible.
          const choices = providers.includes(provider) ? providers : [...providers, provider];
          return (
            <div key={role} className={styles.modelRow}>
              <span className={styles.role}>{role}</span>
              {choices.length > 1 ? (
                <label>
                  <span className={styles.srOnly}>Agent for {role}</span>
                  <Select
                    options={choices.map((p) => ({ value: p, label: PROV[p].name }))}
                    value={provider}
                    onChange={(p) => setModel(role, p as ProviderId, '')}
                  />
                </label>
              ) : null}
              <label>
                <span className={styles.srOnly}>Model for {role}</span>
                <ModelSelect
                  emptyLabel="Choose a model"
                  provider={provider}
                  value={spec.models[role]?.model ?? ''}
                  onChange={(model) => setModel(role, provider, model)}
                />
              </label>
            </div>
          );
        })}
      </section>

      <section className={styles.part} aria-label="Checks">
        <h4 className={styles.partTitle}>Checks ({spec.checks.length})</h4>
        {hasHarness ? (
          <div className={styles.line}>
            The harness agent can add or change commands. You are asked to approve them before any of them runs.
          </div>
        ) : null}
        {runsCommands ? <Notice tone="warning">{RUNS_AGENT_CODE}</Notice> : null}
        <ul className={styles.list}>
          {spec.checks.map((c) => (
            <li key={c.id} className={styles.item}>
              <CheckCommand check={c}>
                <span className={styles.itemActions}>
                  {editButton(`check ${c.id}`, c.name)}
                  <Button
                    variant="link"
                    title={`Remove the check ${c.name}`}
                    onClick={() => set({ checks: spec.checks.filter((x) => x.id !== c.id) })}
                  >
                    Remove
                  </Button>
                </span>
              </CheckCommand>
              {editing.has(`check ${c.id}`) ? (
                <>
                  <label className={styles.field}>
                    <span className={styles.label}>Name</span>
                    <TextInput value={c.name} onChange={(name) => setCheck(c.id, { name })} />
                  </label>
                  <label className={styles.field}>
                    <span className={styles.label}>What it proves</span>
                    <TextInput value={c.proves} onChange={(proves) => setCheck(c.id, { proves })} multiline={2} />
                  </label>
                  <label className={styles.field}>
                    <span className={styles.label}>Command (optional, one line)</span>
                    <TextInput value={c.command ?? ''} onChange={(command) => setCheck(c.id, { command })} multiline={2} />
                  </label>
                  <label className={styles.field}>
                    <span className={styles.label}>On the starting code it should</span>
                    <Select
                      options={[{ value: '', label: 'not stated' }, 'pass', 'fail']}
                      value={c.expect ?? ''}
                      onChange={(v) => setCheck(c.id, { expect: (v || undefined) as PlanCheck['expect'] })}
                    />
                  </label>
                </>
              ) : null}
            </li>
          ))}
          <li className={styles.item}>
            <div className={styles.itemHead}>
              <span className={styles.itemName}>Setup</span>
              <span className={styles.itemActions}>{editButton('setup', 'the setup command')}</span>
            </div>
            <div className={styles.dim}>Runs in a fresh copy of the project before the checks, such as npm ci.</div>
            {spec.setup ? <Command text={spec.setup} /> : <div className={styles.line}>None</div>}
            {editing.has('setup') ? (
              <label className={styles.field}>
                <span className={styles.label}>Command (optional, one line)</span>
                <TextInput value={spec.setup ?? ''} onChange={(setup) => set({ setup })} multiline={2} />
              </label>
            ) : null}
          </li>
        </ul>
      </section>

      <section className={styles.part} aria-label="Extra reviews and limits">
        <h4 className={styles.partTitle}>Extra reviews and limits</h4>
        <div className={styles.options}>
          {REVIEWERS.map((kind) => (
            <label key={kind} className={styles.option}>
              <Checkbox
                checked={spec.reviewers.includes(kind)}
                label={`Review of ${kind} at the end`}
                onChange={(on) =>
                  set({ reviewers: on ? [...spec.reviewers, kind] : spec.reviewers.filter((r) => r !== kind) })
                }
              />
              <span>{kind}</span>
            </label>
          ))}
        </div>
        <label className={styles.modelRow}>
          <span>Agents working at once, at most</span>
          <Select options={count(1, 10)} value={String(spec.atOnce)} onChange={(n) => set({ atOnce: Number(n) })} />
        </label>
        <label className={styles.modelRow}>
          <span>Repair rounds before it asks you</span>
          <Select options={count(0, 5)} value={String(spec.repairRounds)} onChange={(n) => set({ repairRounds: Number(n) })} />
        </label>
        <label className={styles.modelRow}>
          <span>Times the run may go on by itself instead of asking you</span>
          <Select
            options={count(0, 5)}
            value={String(spec.policy?.autoRounds ?? 0)}
            onChange={(n) => setPolicy({ autoRounds: Number(n) })}
          />
        </label>
        <div className={styles.dim}>When it is out of repair rounds, it takes one more without asking, this many times in all.</div>
        <label className={styles.option}>
          <Checkbox
            checked={!!spec.policy?.autoFix}
            label="Repair findings without asking"
            onChange={(autoFix) => setPolicy({ autoFix })}
          />
          <span>Repair findings without asking</span>
        </label>
        <div className={styles.dim}>
          When the lead recommends a repair of a finding, the run does it. This counts against the number above, so at 0 you are still asked.
        </div>
      </section>
    </>
  );
}
