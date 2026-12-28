import {impactCounts} from "./impact-counts.mjs";

// Оценка размера повторяемых элементов JSON без разворачивания всех путей.
const bytes = value => Buffer.byteLength(JSON.stringify(value)) + 1;
const names = rows => rows.map(row => row.id);

function chain(flow) {
  return {rule:flow.rule, producer:flow.producer, origin:flow.origin,
    sites:[flow.fromSite, flow.toSite], via:flow.via, parameter:flow.target,
    consumer:flow.consumer, caller:flow.owner, observations:flow.observations.map(t => t.scenario)};
}

function stepsTo(path) {
  const steps = [];
  for (; path; path = path.previous) steps.push(path.edge);
  return steps.reverse();
}

function pathTo({id:operation, path}, lazy) {
  // Длинная цепочка операций даёт квадратичное число шагов. Для одной
  // раскрытой строки оставляем только дерево кратчайших путей и строим
  // запрошенный массив при чтении, не удерживая остальные массивы.
  return lazy ? {operation, get steps() { return stepsTo(path); }} : {operation, steps:stepsTo(path)};
}

// Ребро к владельцу действует только для правила в начале пути. В общем
// графе прямых зависимостей выделяем такой старт в отдельную вершину.
function directRoot(node) {
  if (!node.rule || node.operation) return node;
  const structural = node.structural.slice();
  for (const {edge, to} of node.edges) if (edge.kind === "owner") structural.push(to);
  return {structural};
}

// Оба представления построены на одном индексе. Вершина получает метку
// номера обхода, чтобы не пересоздавать множества посещений для каждой цели.
export function impactWalker({operations, rules, flows, invocations, dependencies}) {
  const vertices = new Map(), evidence = new Map();
  const used = {operations:[], rules:[], scenarios:[]};
  function vertex(id) {
    if (!vertices.has(id)) vertices.set(id, {
      id, seen:0, direct:0, edges:[], structural:[], path:null, size:0,
      operation:false, observations:[], context:[], rule:undefined, bytes:0,
    });
    return vertices.get(id);
  }
  for (const id of operations) {
    const node = vertex(id);
    node.operation = true;
    node.bytes = 3 * bytes(id) + 32;
    const cases = new Set((invocations[id] ?? []).map(item => item.scenario));
    for (const key of cases) {
      if (!evidence.has(key)) evidence.set(key, {id:key, seen:0, direct:0, bytes:bytes(key)});
      node.observations.push(evidence.get(key));
    }
  }
  const transfers = new Map(flows.map(flow => [flow.rule, chain(flow)]));
  for (const rule of rules) {
    const {id, owner} = rule;
    const condition = rule.condition !== undefined, transition = rule.kind === "transition";
    const flow = transfers.get(id);
    const size = bytes(id) * (1 + condition + transition + Boolean(flow)) + (flow ? bytes(flow) : 0);
    const item = {id, condition, transition, flow, seen:0, bytes:size};
    vertex(id).rule = item;
    vertex(owner).context.push(item);
  }
  for (const edge of dependencies) {
    const from = vertex(edge.source), to = vertex(edge.target);
    const rule = edge.rule && vertex(edge.rule).rule;
    const arc = {to, edge, rule, bytes:bytes(edge)};
    from.edges.push(arc);
    if (edge.graph === "structural") from.structural.push(to);
    if (edge.kind === "state") from.protocol = true;
  }
  // Из одного члена enum можно прийти к потребителям всего типа, но
  // нельзя через родителя перейти к другим состояниям. Независимый
  // путь к самому протоколу сохраняет доступ ко всем его переходам.
  for (const node of vertices.values()) for (const arc of node.edges) {
    if (arc.edge.kind !== "hasMember" || !arc.to.protocol) continue;
    const parent = arc.to;
    parent.viaMember ??= {...parent, edges:parent.edges.filter(a => a.edge.kind !== "state")};
    arc.to = parent.viaMember;
  }

  const queue = [], affected = [], direct = [], touched = [], scenarios = [], directScenarios = [];
  let stamp = 0, size = 0, conditions = 0, transitions = 0, chains = 0;
  function touch(rule) {
    if (rule.seen === stamp) return;
    if (!rule.seen) used.rules.push(rule.id);
    rule.seen = stamp;
    touched.push(rule);
    size += rule.bytes;
    if (rule.condition) conditions++;
    if (rule.transition) transitions++;
    if (rule.flow) chains++;
  }

  function directOperations(root) {
    queue[0] = directRoot(root);
    let tail = 1;
    root.direct = stamp;
    for (let i=0; i<tail; i++) {
      const current = queue[i];
      if (current.operation) { direct.push(current); continue; }
      for (const next of current.structural) {
        if (next.direct === stamp) continue;
        next.direct = stamp;
        queue[tail++] = next;
      }
    }
  }

  function traverse(root, paths = false, unseenOnly = false) {
    stamp++;
    affected.length = direct.length = touched.length = scenarios.length = directScenarios.length = 0;
    conditions = transitions = chains = 0;
    size = 200 + bytes(root.id);
    // В ширину по всем зависимостям. Первое посещение задаёт кратчайший
    // путь, в том числе в цикле. Сумма длин рёбер нужна только для выбора формы.
    queue[0] = root;
    root.path = null;
    root.size = 0;
    if (!root.seen && root.operation) used.operations.push(root.id);
    root.seen = stamp;
    let tail = 1;
    for (let i=0; i<tail; i++) {
      const current = queue[i];
      if (current.operation) {
        affected.push(current);
        size += current.bytes + current.size;
      }
      if (current.rule) touch(current.rule);
      for (const arc of current.edges) {
        if (arc.rule) touch(arc.rule);
        const next = arc.to;
        if (next.seen === stamp || unseenOnly && next.seen) continue;
        if (!next.seen && next.operation) used.operations.push(next.id);
        next.seen = stamp;
        if (paths) next.path = {edge:arc.edge, previous:current.path};
        next.size = current.size + arc.bytes;
        queue[tail++] = next;
      }
    }
    // Прямые пользователи определяются только сигнатурами и владельцем
    // исходного правила. От операции дальше по структуре не идём.
    if (!unseenOnly) directOperations(root);
    for (const op of affected) {
      // Собственные правила дают контекст, но не открывают путь к соседям.
      for (const rule of op.context) touch(rule);
      for (const item of op.observations) {
        if (item.seen !== stamp) {
          if (!item.seen) used.scenarios.push(item.id);
          item.seen = stamp;
          scenarios.push(item);
          size += item.bytes;
        }
        if (op.direct === stamp && item.direct !== stamp) {
          item.direct = stamp;
          directScenarios.push(item);
          size += item.bytes;
        }
      }
    }
    const counts = {operations:affected.length, direct:direct.length, indirect:affected.length-direct.length,
      paths:affected.length, rules:touched.length, conditions, transitions, flows:chains, chains,
      scenarios:scenarios.length, directScenarios:directScenarios.length};
    return {size, counts};
  }

  function summary(node, unresolved) {
    const prefix = [];
    // У поля или производного типа с одним структурным выходом меняются
    // лишь имя цели и длина пути до каждой операции. Останавливаемся до
    // правил (особый переход к владельцу), ветвлений и при замыкании цикла.
    while (!node.summary && !node.pending && !unresolved?.has(node) && !node.operation && !node.rule &&
      node.edges.length === 1 && node.structural.length === 1 && !node.edges[0].rule && !node.edges[0].to.rule) {
      node.pending = true;
      prefix.push(node);
      node = node.edges[0].to;
    }
    // В пакете переиспользуем готовую сводку или считаем вершину без
    // выходов. До неизвестного разветвления или цикла идём лишь один раз.
    if (unresolved && !node.summary && node.edges.length) {
      for (const source of prefix) {
        source.pending = false;
        unresolved.add(source);
      }
      return;
    }
    node.summary ??= traverse(node);
    while (prefix.length) {
      const source = prefix.pop(), {size, counts} = node.summary;
      source.pending = false;
      source.summary = {counts, size:size + bytes(source.id) - bytes(node.id) +
        counts.operations * source.edges[0].bytes};
      node = source;
    }
    return node.summary;
  }

  const walk = key => summary(vertex(key));

  function batch(keys) {
    const counts = new Array(keys.length), roots = [], positions = [], unresolved = new Set();
    // Для used и visited сохраняем порядок первых посещений в ширину.
    // Из уже посещённой вершины все выходы тоже были пройдены.
    for (let i = 0; i < keys.length; i++) {
      const root = vertex(keys[i]), cached = summary(root, unresolved);
      if (cached) {
        counts[i] = {...cached.counts};
        continue;
      }
      if (!root.seen) traverse(root, false, true);
      roots.push(root);
      positions.push(i);
    }
    if (roots.length) {
      const rest = impactCounts(roots, directRoot);
      for (let j = 0; j < roots.length; j++) counts[positions[j]] = rest[j];
    }
    return counts;
  }

  function details(target, key = target) {
    const {size} = traverse(vertex(key), true);
    const lazy = size > 64 * 1024 * 1024;
    const related = touched.filter(rule => rule.flow);
    return {target, operations:names(affected), direct:names(direct),
      indirect:names(affected.filter(op => op.direct !== stamp)), paths:affected.map(op => pathTo(op, lazy)),
      rules:names(touched), conditions:names(touched.filter(rule => rule.condition)),
      flows:names(related), chains:related.map(rule => rule.flow),
      transitions:names(touched.filter(rule => rule.transition)),
      scenarios:names(scenarios), directScenarios:names(directScenarios)};
  }
  const visited = edge => {
    const node = vertices.get(edge.source);
    return node.seen || node.summary || (edge.kind !== "state" && (node.viaMember?.seen || node.viaMember?.summary));
  };
  return {walk, batch, details, used, visited};
}
