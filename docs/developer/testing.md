# Тесты и профилирование

## Выбор проверок

Из корня после [сборки](README.md#рабочая-копия) выполните `npm test`
для обоих пакетов или выберите пакет. Каждый пакет перед тестами
компилирует свои модули. Если менялся код контрактов, перед проверкой
только `validators` пересоберите и `contracts`.

```sh
npm test --workspace @spec-validation/contracts
npm test --workspace @spec-validation/validators
```

Для короткого цикла запускайте нужные файлы через Node.js. Например,
после изменения шага Gherkin, загрузки набора или изоляции контрактов
подойдут следующие группы.

```sh
node --test tools/contracts/test/timing.test.mts tools/contracts/test/gherkin.test.mts
node --test tools/validators/tests/options.test.mts tools/validators/tests/suite.test.mts
node --test tools/contracts/test/timeouts.test.mts "tools/contracts/test/prepared-*.test.mts" \
  tools/validators/tests/prepared-cli.test.mts tools/validators/tests/summary.test.mts
```

В [architecture.test.mts](../../tools/validators/tests/architecture.test.mts)
проверка реального экспорта Structurizr пропускается без WAR. Для неё
нужны [Java и WAR](../install.md#structurizr). Тест меняет технологию
связи в копии [inventory](../../tools/validators/examples/inventory/) и
проверяет, что при замене HTTPS на HTTP появляется ошибка требования HTTPS.
После правок документации запустите проверку ссылок.

```sh
node --test tools/validators/tests/architecture.test.mts
node tools/validators/validate.mjs --root . --check links
```

## Контрольный пример для API

Тесты размещаются в [contracts/test](../../tools/contracts/test/) и
[validators/tests](../../tools/validators/tests/) с именами `*.test.mts`.
Следующий пример рассчитан на первый каталог. В [модели счётчиков](../../tools/contracts/examples/counters/main.tsp)
операция `Meter.start` требует нулевого начального показания.
Во втором [сценарии](../../tools/contracts/examples/counters/meters.feature)
явно ожидается отказ. Поэтому весь отчёт должен быть успешным.

```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runValidation, type ValidationOptions } from "@spec-validation/contracts";

test("Meter.start отклоняет ненулевое начальное показание", async () => {
  const options: ValidationOptions = {
    root: fileURLToPath(new URL("../examples/counters/", import.meta.url)),
    graphs: true
  };
  const result = await runValidation(options);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.ok, true);
  assert.equal(result.stage, "strong");
  assert.equal(result.formalization?.required, true);
  assert.deepEqual(result.scenarios.map(s => s.status), ["passed", "negative"]);
  const failure = result.scenarios[1].rejection;
  assert.equal(failure?.operation, "Meter.start");
  assert.equal(failure?.code, "PRECONDITION_FAILED");
  const timed = await runValidation({...options, timeouts: {compile: 30}});
  assert.deepEqual(timed, result);
});
```

Для проверки мутаций запустите `node tools/contracts/experiments/mutations.mjs`.
[Эксперимент](../../tools/contracts/experiments/mutations.mts) изменяет модель
и сценарии в памяти. В `bulletin` удаление проверки состояния оставляет
необнаруженной подмену цели перехода. В `dispatch` без примера на 10 кг
не обнаруживается замена `≤ 10` на `< 10`. Ожидаемые коды и порядок вызовов
закреплены в [experiments.test.mts](../../tools/contracts/test/experiments.test.mts).

## Нагрузка и профиль CPU

Для последовательного прогона крупных случаев ограничьте параллелизм
файлов. Флаг `--expose-gc` позволяет тестам вызвать сборку мусора перед
замером занятой памяти. Для профиля CPU создайте отдельный каталог
и передайте его через `--cpu-prof-dir`.

```sh
node --expose-gc --test --test-concurrency=1 "tools/contracts/test/*-scale.test.mts" \
  tools/contracts/test/graph-performance.test.mts
profile_dir=$(mktemp -d)
node --cpu-prof --cpu-prof-dir="$profile_dir" tools/contracts/src/cli.mjs \
  --root tools/contracts/examples/counters
echo "$profile_dir"
```

Откройте `.cpuprofile` в профилировщике DevTools. Сравнивайте запуски
на одной версии Node.js с одинаковыми входами и флагами. Разделяйте
компиляцию, чтение кеша и экспорт графов. Сначала проверьте совпадение
диагностик, порядка результатов и полноты отчёта. Для алгоритмов на
графах полезно сверить итог с независимым обходом на малых данных,
как в [graph-performance.test.mts](../../tools/contracts/test/graph-performance.test.mts).

[Набор тестов для больших условий](condition-dag.md#ограничения-и-проверка-изменений)

[К руководству разработчика](README.md) · [Изоляция и кеш](runtime.md)
