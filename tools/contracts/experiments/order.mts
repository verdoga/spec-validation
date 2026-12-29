import { analyzeSpec, simulate, type ParsedScenario, type Rule, type Spec } from '@spec-validation/contracts';

// Дополнительное проектное решение, действующее только на одну трассу выпуска.
// Формула соответствует примеру TypeSpec из docs/contracts/mutations/order.md.
export function publicationOrders(ir: Spec, release: ParsedScenario) {
  const obligation: Rule = {
    id: 'experiment:after-announcement',
    kind: 'ensures',
    owner: 'Bulletin.announce',
    source: ir.operations.find(op => op.id === 'Bulletin.announce')?.source ?? release.source,
    args: [{ always: { ne: [{ path: 'event' }, 'Bulletin.replicate'] } }],
  };
  const stricter = { ...ir, rules: [...ir.rules, obligation] };
  const { diagnostics } = analyzeSpec(stricter);
  if (diagnostics.length) throw Error(JSON.stringify(diagnostics));

  const letters = new Map([['first', 'E'], ['second', 'W'], ['notice', 'A']]);
  const position = new Map<string, ParsedScenario['steps'][number]>();
  for (const step of release.steps) {
    if (step.action !== 'call') continue;
    const letter = letters.get(step.alias);
    if (letter === undefined) continue;
    if (position.has(letter)) throw Error('Повтор вызова ' + step.alias);
    position.set(letter, step);
  }
  if (position.size !== 3) throw Error('В примере нужны две копии и анонс');
  const steps = new Set(position.values());
  const rows: Record<string, { original: string; stricter: string }> = {};
  for (const order of ['EWA', 'WEA', 'EAW', 'WAE', 'AEW', 'AWE']) {
    let i = 0;
    const reordered = release.steps.map(s => steps.has(s) ? position.get(order[i++])! : s);
    const outcome = (model: Spec) => {
      const { diagnostics, scenario } = simulate(model, { ...release, steps: reordered });
      return diagnostics[0]?.code ?? scenario.status;
    };
    rows[order] = { original: outcome(ir), stricter: outcome(stricter) };
  }
  return rows;
}
