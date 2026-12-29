/** Все вложенные вычисления расходуют один бюджет условия. */
export type Spend = (cost?: number) => boolean;

export interface OperatorContext {
  spend: Spend;
  // Восстановление отчёта вызывает оператор без маркера неизвестного значения.
  unknown?: symbol;
}
