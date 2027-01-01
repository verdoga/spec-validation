import type { Step } from './scenario-model.mjs';

export interface VocabularyEntry {
  id: string;
  keyword: 'Given' | 'When' | 'Then';
  action: Step['action'];
  en: string;
  ru: string;
  relation: string;
  exampleEn: string;
  exampleRu: string;
  alternatives?: string[];
}

// Шаблоны CLI и справки. Для разбора служит единственный readStep в gherkin.mjs.
export const vocabulary: VocabularyEntry[] = [
  {
    id: 'value', keyword: 'Given', action: 'given',
    en: 'Given a T JSON as v', ru: 'Дано значение T JSON как v',
    relation: 'given — исходное значение типа T',
    exampleEn: 'Given a Parcel.Id "p" as parcel',
    exampleRu: 'Дано значение Parcel.Id "p" как parcel',
    alternatives: ['Given an T JSON as v', 'Given a T from fixture NAME as v', 'Дано значение T из фикстуры NAME как v'],
  },
  {
    id: 'initial-state', keyword: 'Given', action: 'state',
    en: 'Given state P.S', ru: 'Дано состояние P.S',
    relation: 'protocol — проверка текущего состояния без его изменения',
    exampleEn: 'Given state Parcel.Phase.Queued',
    exampleRu: 'Дано состояние Parcel.Phase.Queued',
    alternatives: ['Given state P.S for V', 'Дано состояние P.S для V',
      'Given snapshot before x = V', 'Дано снимок до x = V'],
  },
  {
    id: 'time', keyword: 'Given', action: 'time',
    en: 'Given time N', ru: 'Дано время N',
    relation: 'time — миллисекунды для следующего вызова',
    exampleEn: 'Given time 100', exampleRu: 'Дано время 100',
    alternatives: ['Then timing x = JSON', 'Тогда время вызова x = JSON'],
  },
  {
    id: 'call', keyword: 'When', action: 'call',
    en: 'When I call O(k=V) as x', ru: 'Когда вызываю O(k=V) как x',
    relation: 'invokes — операция с именованными входами, before — порядок, receiverSource — источник ключа получателя',
    alternatives: ['When I call O(k=V) on V as x', 'Когда вызываю O(k=V) для V как x'],
    exampleEn: 'When I call Parcel.dispatch(id=$parcel, weight=1) as delivery',
    exampleRu: 'Когда вызываю Parcel.dispatch(id=$parcel, weight=1) как delivery',
  },
  {
    id: 'nested-call', keyword: 'When', action: 'call',
    en: 'When I call O(k=V) as x at p.E.s', ru: 'Когда вызываю O(k=V) как x на p.E.s',
    relation: 'step — место @call, dataFlow — $alias, $alias.field или аргумент родителя $p::arg.k',
    alternatives: ['When I call O(k=$p::arg.k) as x at p.E.s', 'Когда вызываю O(k=$p::arg.k) как x на p.E.s',
      'When I call O(k={"field":$p::arg.k,"other":$y.id}) as x at p.E.s',
      'Когда вызываю O(k={"field":$p::arg.k,"other":$y.id}) как x на p.E.s',
      'When I call O(k=V) on V as x at p.E.s', 'Когда вызываю O(k=V) для V как x на p.E.s'],
    exampleEn: 'When I call Parcel.send(id=$parcel, label=$ticket) as sent at delivery.Parcel.Step.send',
    exampleRu: 'Когда вызываю Parcel.send(id=$parcel, label=$ticket) как sent на delivery.Parcel.Step.send',
  },
  {
    id: 'outcome', keyword: 'Then', action: 'result',
    en: 'Then x is T', ru: 'Тогда x имеет тип T',
    relation: 'returns — выбор разрешённого исхода',
    exampleEn: 'Then sent is void', exampleRu: 'Тогда sent имеет тип void',
  },
  {
    id: 'outcome-data', keyword: 'Then', action: 'result',
    en: 'Then x is T = JSON', ru: 'Тогда x имеет тип T = JSON',
    relation: 'returns — выбор исхода и данных, в том числе по ссылке на дочерний вызов',
    alternatives: ['Then p is T = $x', 'Тогда p имеет тип T = $x.field',
      'Then p is T = {"field":$x.value}', 'Тогда p имеет тип T = {"field":$x.value}'],
    exampleEn: 'Then ticket is Parcel.Label = {"id":"p"}',
    exampleRu: 'Тогда ticket имеет тип Parcel.Label = {"id":"p"}',
  },
  {
    id: 'expected-state', keyword: 'Then', action: 'state',
    en: 'Then state P.S', ru: 'Тогда состояние P.S',
    relation: 'afterState — проверка цели последнего перехода',
    exampleEn: 'Then state Parcel.Phase.Sent', exampleRu: 'Тогда состояние Parcel.Phase.Sent',
    alternatives: ['Then state P.S for V', 'Тогда состояние P.S для V',
      'Then snapshot after x = V', 'Тогда снимок после x = V'],
  },
  {
    id: 'state-flow-open', keyword: 'Then', action: 'stateFlowOpen',
    en: 'Then state flow x.field remains open', ru: 'Тогда передача x.field остаётся открытой',
    relation: 'stateFlowOpen — проверка сохранённой передачи по итоговому снимку экземпляра',
    exampleEn: 'Then state flow delivery.pending remains open',
    exampleRu: 'Тогда передача delivery.pending остаётся открытой',
  },
  {
    id: 'violation', keyword: 'Then', action: 'violation',
    en: 'Then violation CODE', ru: 'Тогда нарушение CODE',
    relation: 'Ожидаемое нарушение контракта на последнем действии',
    exampleEn: 'Then violation PRECONDITION_FAILED', exampleRu: 'Тогда нарушение PRECONDITION_FAILED',
  },
];
