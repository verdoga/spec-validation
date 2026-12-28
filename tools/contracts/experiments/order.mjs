import { analyzeSpec, simulate } from '@spec-validation/contracts';

// Дополнительное проектное решение, действующее только на одну трассу выпуска.
// Формула соответствует примеру TypeSpec из docs/contracts/mutations/order.md.
export function publicationOrders(ir, release) {
  const obligation = {
    id: 'experiment:after-announcement',
    kind: 'ensures',
    owner: 'Bulletin.announce',
    args: [{ always: { ne: [{ path: 'event' }, 'Bulletin.replicate'] } }],
  };
  const stricter = { ...ir, rules: [...ir.rules, obligation] };
  const { diagnostics } = analyzeSpec(stricter);
  if (diagnostics.length) throw Error(JSON.stringify(diagnostics));

  const letters = { first: 'E', second: 'W', notice: 'A' };
  const steps = release.steps.filter(s => s.action === 'call' && Object.hasOwn(letters, s.alias));
  const position = new Map(steps.map(s => [letters[s.alias], s]));
  if (position.size !== 3 || steps.length !== 3) throw Error('В примере нужны две копии и анонс');
  const rows = {};
  for (const order of ['EWA', 'WEA', 'EAW', 'WAE', 'AEW', 'AWE']) {
    let i = 0;
    const reordered = release.steps.map(s => steps.includes(s) ? position.get(order[i++]) : s);
    const outcome = model => {
      const { diagnostics, scenario } = simulate(model, { ...release, steps: reordered });
      return diagnostics[0]?.code ?? scenario.status;
    };
    rows[order] = { original: outcome(ir), stricter: outcome(stricter) };
  }
  return rows;
}
