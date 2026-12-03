import * as React from 'react'
import { useState } from 'react'
import { DetailModal } from '../components'
import type { CompletionPolicy, DeliveryGate } from './taskCompletion'

const DELIVERY_GATES: DeliveryGate[] = ['push', 'ci', 'deploy', 'package']

export function TaskCompletionHelp() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" className="secondary task-completion-help-button" aria-label="About task completion and delivery" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>ⓘ</button>
      <DetailModal open={open} title="Task completion and delivery" onClose={() => setOpen(false)}>
        <p>Choose the final destination before execution. Codorq keeps the current status flow and requires current-round QA in either case. Independent review and QA are the default; a verified operator or active workspace lead can deliberately authorize a named actor for the queued stage and exact candidate. Such verification is recorded as using an exception, not independent.</p>
        <ul>
          <li><strong>Local or non-repository result:</strong> a current-round QA PASS by an independent or explicitly authorized actor with an accepted result linked to this task closes it at <code>done</code>. This can include a report, research, generated artifact, or code that has no repository destination.</li>
          <li><strong>Repository delivery:</strong> QA PASS moves the accepted candidate to <code>tested</code>. The assigned developer integrates it in the serial lane and records each selected delivery gate. The lead verifies the final evidence before closing at <code>done</code>.</li>
          <li><strong>Local-only Git integration:</strong> keep the repository destination and target branch, select no push, CI, deployment, or package gates. The developer integrates the accepted commit; the lead verifies the target branch.</li>
        </ul>
        <p>Only the lead or an authorized operator chooses or changes these policies. Agents cannot declare their own work non-Git to skip repository delivery. Follow the workspace's configured plan and actual authorizations before remote push. If the destination is unclear, leave the policy unset and ask the lead.</p>
      </DetailModal>
    </>
  )
}

export function TaskCompletionPolicyFields({
  policy,
  requires,
  targetRef,
  disabled = false,
  onPolicyChange,
  onRequiresChange,
  onTargetRefChange
}: {
  policy: CompletionPolicy
  requires: DeliveryGate[]
  targetRef: string
  disabled?: boolean
  onPolicyChange: (policy: CompletionPolicy) => void
  onRequiresChange: (requires: DeliveryGate[]) => void
  onTargetRefChange: (targetRef: string) => void
}) {
  return (
    <section className="task-completion-policy" aria-label="Task completion and delivery">
      <div className="task-completion-policy-heading">
        <strong>Task completion and delivery</strong>
        <TaskCompletionHelp />
      </div>
      <label>
        Final destination
        <select aria-label="Task final destination" value={policy} disabled={disabled} onChange={(event) => onPolicyChange(event.target.value as CompletionPolicy)}>
          <option value="">Not selected</option>
          <option value="non_git">Local or non-repository result</option>
          <option value="git">Repository delivery</option>
        </select>
      </label>
      {policy === 'git' && (
        <>
          <label>
            Integration target
            <input aria-label="Task integration target" value={targetRef} disabled={disabled} onChange={(event) => onTargetRefChange(event.target.value)} placeholder="refs/heads/main" />
          </label>
          <fieldset disabled={disabled}>
            <legend>Required delivery gates after integration</legend>
            {DELIVERY_GATES.map((gate) => (
              <label key={gate} className="task-delivery-gate">
                <input
                  type="checkbox"
                  checked={requires.includes(gate)}
                  onChange={(event) => onRequiresChange(event.target.checked
                    ? [...requires, gate]
                    : requires.filter((entry) => entry !== gate))}
                />
                {gate === 'ci' ? 'CI' : gate}
              </label>
            ))}
          </fieldset>
          {requires.length > 0 && <div className="task-delivery-order">
            <strong>Delivery order</strong>
            <ol>
              {requires.map((gate, index) => <li key={gate}>
                {gate === 'ci' ? 'CI' : gate}{' '}
                <button type="button" className="secondary" aria-label={`Move ${gate} earlier`} disabled={disabled || index === 0} onClick={() => {
                  const ordered = [...requires]
                  ;[ordered[index - 1], ordered[index]] = [ordered[index], ordered[index - 1]]
                  onRequiresChange(ordered)
                }}>↑</button>{' '}
                <button type="button" className="secondary" aria-label={`Move ${gate} later`} disabled={disabled || index === requires.length - 1} onClick={() => {
                  const ordered = [...requires]
                  ;[ordered[index], ordered[index + 1]] = [ordered[index + 1], ordered[index]]
                  onRequiresChange(ordered)
                }}>↓</button>
              </li>)}
            </ol>
          </div>}
          <p className="muted">The selected gate order is the delivery order after integration. The developer integrates the accepted candidate even when no further gates are selected; the lead verifies the receipt.</p>
        </>
      )}
      {policy === '' && <p className="muted">No policy is saved. A Git candidate is still treated as Git; without a policy or candidate evidence, the runtime refuses the QA completion transition.</p>}
      {disabled && <p className="muted">Only the lead or an authorized operator can change the completion policy.</p>}
    </section>
  )
}
