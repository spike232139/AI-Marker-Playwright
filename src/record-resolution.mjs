const resolvableStates = ['filling', 'filled', 'submitting', 'uncertain'];

export function resolveRecord(record, outcome, { source, note = '' } = {}) {
  if (!record || !resolvableStates.includes(record.state) || !['submitted', 'not-submitted'].includes(outcome)) {
    throw Error('核对记录无效');
  }
  const fromState = record.state;
  const toState = outcome === 'submitted' ? 'submitted' : 'resolved-not-submitted';
  record.state = toState;
  record.manuallyResolved = true;
  record.resolutionAudit = [
    ...(Array.isArray(record.resolutionAudit) ? record.resolutionAudit : []),
    { fromState, toState, outcome, at: new Date().toISOString(), source, ...(note ? { note } : {}) }
  ];
  return record;
}
