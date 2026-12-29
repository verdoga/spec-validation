import { MultiDirectedGraph } from "graphology";

// В Graphology 0.26 идентификаторы узлов хранятся в Map, но их соседи
// индексируются обычными объектами. Даже чтение отсутствующего ребра
// с именем constructor или __proto__ тогда возвращает постороннее значение.
// Публичной настройки для этих словарей нет. Все зависимости от устройства
// NodeData сосредоточены здесь, в том числе для clearEdges() и копий.
interface NodeData {
  in?: object;
  out?: object;
  undirected?: object;
  clear(): void;
}
type NodeClass = new (key: string, attributes: object) => NodeData;
interface GraphData {
  NodeDataClass: NodeClass;
  _nodes: Map<string, NodeData>;
  _edges: Map<string, unknown>;
}
const classes = new WeakMap<NodeClass, NodeClass>();
const prepared = new WeakSet<MultiDirectedGraph>();

function isolate(node: NodeData) {
  if (node.in) Object.setPrototypeOf(node.in, null);
  if (node.out) Object.setPrototypeOf(node.out, null);
  if (node.undirected) Object.setPrototypeOf(node.undirected, null);
}

function nodeClass(Base: NodeClass, type: MultiDirectedGraph["type"]) {
  const Current = classes.get(Base);
  if (Current) return Current;
  const error = "Несовместимая реализация NodeData в Graphology";
  if (typeof Base?.prototype?.clear !== "function") throw new Error(error);
  class Node extends Base {
    override clear() {
      super.clear();
      isolate(this);
    }
  }
  const probe = new Node("", {});
  const safe = (index?: object) => index && Object.getPrototypeOf(index) === null;
  if (type !== "undirected" && !(safe(probe.in) && safe(probe.out)) ||
      type !== "directed" && !safe(probe.undirected)) throw new Error(error);
  classes.set(Base, Node);
  return Node;
}

// В форме (from, to) библиотека вызывает index.hasOwnProperty(to).
// Проверка соседства через публичный API работает и с таким именем узла.
function edgeCheck(original: MultiDirectedGraph["hasEdge"], adjacent: MultiDirectedGraph["areOutNeighbors"]) {
  return { configurable: true, writable: true,
    value(this: MultiDirectedGraph, from: unknown, to: unknown) {
      if (arguments.length !== 2) return Reflect.apply(original, this, arguments);
      return this.hasNode(from) && adjacent.call(this, from, to);
    },
  };
}

export function prepareGraph<G extends MultiDirectedGraph>(graph: G): G {
  if (prepared.has(graph)) return graph;
  const instance = graph as G & GraphData;
  const Node = nodeClass(instance.NodeDataClass, graph.type);
  // simulate допускает переданный вызывающим кодом граф с готовыми узлами.
  if (graph.order) {
    const safe = traversalGraph(graph);
    if (safe === graph) {
      for (const node of instance._nodes.values()) {
        isolate(node);
        node.clear = Node.prototype.clear;
      }
    } else {
      // Дуга с именем __proto__ могла стать прототипом словаря соседей.
      // Связанные индексы берём вместе, без событий очистки и добавления.
      const indexes = safe as MultiDirectedGraph & GraphData;
      instance._nodes = indexes._nodes;
      instance._edges = indexes._edges;
    }
  }
  instance.NodeDataClass = Node;
  const { nullCopy } = graph;
  Object.defineProperties(graph, {
    hasEdge: edgeCheck(graph.hasEdge, graph.areOutboundNeighbors),
    hasDirectedEdge: edgeCheck(graph.hasDirectedEdge, graph.areOutNeighbors),
    hasUndirectedEdge: edgeCheck(graph.hasUndirectedEdge, graph.areUndirectedNeighbors),
    nullCopy: { configurable: true, writable: true,
      value(this: G, options?: Parameters<G["nullCopy"]>[0]) {
        return prepareGraph(nullCopy.call(this, options));
      },
    },
  });
  prepared.add(graph);
  return graph;
}

// Внешний граф мог быть создан без адаптера. Список рёбер Graphology
// независим от индекса соседей. Только при коллизии восстанавливаем индекс
// из этого списка на отдельном экземпляре, сохраняя исходный граф.
export function traversalGraph(graph: MultiDirectedGraph) {
  if (!graph.size || prepared.has(graph) || !graph.someNode(id => Object.hasOwn(Object.prototype, id))) return graph;
  return prepareGraph(graph.nullCopy()).import(graph);
}

type Attributes = ReturnType<MultiDirectedGraph["getAttributes"]>;

export function contractGraph<N extends object = Attributes, E extends object = Attributes>() {
  return prepareGraph(new MultiDirectedGraph<N, E>());
}

/** Восстанавливает граф отчёта с исходными именами и порядком рёбер. */
export function importGraph(data: ReturnType<MultiDirectedGraph["export"]>) {
  return prepareGraph(new MultiDirectedGraph(data.options)).import(data);
}
