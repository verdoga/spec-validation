/** Все вложенные вычисления расходуют один бюджет условия. */
export type Spend = (cost?: number) => boolean;

export type OperatorLimit = 'string-units' | 'string-items' | 'range-items' | 'cartesian-cells' | 'exact-digits' | 'exact-scale';
export type OperatorLimitObserver = (limit: OperatorLimit) => void;

export interface OperatorContext {
  spend: Spend;
  // Восстановление отчёта вызывает оператор без маркера неизвестного значения.
  unknown?: symbol;
  hitLimit?: OperatorLimitObserver;
  textWork?: true;
}
