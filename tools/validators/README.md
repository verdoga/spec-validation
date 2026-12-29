# Validators

[Проверка контрактов и графов](../../docs/contracts/README.md) · [Словарь Gherkin RU / EN](../../docs/contracts/gherkin/vocabulary.md)

Инструмент принимает путь к проекту. Проверки читают исходники, создают тесты TypeSpec
в памяти и используют временный каталог для экспорта Structurizr. Запуск не устанавливает
зависимости и не изменяет Git. Проверяйте доверенные проекты и наборы данных. Компиляторы
умеют загружать расширения и разрешать импорты, CLI не является песочницей.

## Установка

Команды ниже выполняются из корня репозитория инструментов.

- Для запуска из исходников нужен Python 3.9+ со стандартной библиотекой.
- Для TypeSpec и загрузки JSON-наборов нужны Node.js 22.18+ в ветке 22 или 24.11+
  и npm. Запустите `npm ci --ignore-scripts --no-audit --no-fund`. Пакеты
  `@typespec/compiler` 1.19.0 и Ajv закреплены в проекте.
- Для отдельной проверки ссылок достаточно Python.
- Для Structurizr нужен файл WAR. Работа проверена с Java 21.

```sh
python3 tools/validators/validate.py --help
npm run validate -- --root tools/validators/examples/inventory --suite suite.json --check typespec
npm test
```

Допускается установка Python-пакета в виртуальное окружение через
`python3 -m pip install ./tools/validators`. Для установленной команды
`spec-validate` задайте `SPEC_VALIDATION_HOME` равным абсолютному пути
к корню подготовленного репозитория инструментов. npm-зависимости и WAR
в пакет Python не включаются.

`TSP_BIN` позволяет указать путь к `tsp` из другой npm-установки той же версии.
Инструмент загружает API компилятора из соответствующего пакета. Для AST используется
API версии 1.19.0. При смене версии проверьте чтение литералов, коды диагностики
и реакцию на предупреждения.

## Structurizr

По умолчанию используется `.tools/structurizr.war` в корне инструментария.
Можно указать абсолютный путь в `STRUCTURIZR_WAR`. Для получения версии
2026.10.26 из закреплённого образа используйте Docker один раз на этапе установки.
Команды рассчитаны на отсутствие файла.

```sh
set -eu
image=structurizr/structurizr@sha256:8aebde645a7cc8d3b9e1e774cd6d75a84ce45d74ae70eb783876182fe7db31a2
mkdir -p .tools
test ! -e .tools/structurizr.war
docker pull "$image"
container=$(docker create "$image")
trap 'docker container rm "$container" >/dev/null' EXIT
docker cp "$container:/usr/local/structurizr.war" .tools/structurizr.war
echo '495443517dc2186087c32c2eb6d762a9a265c8deabe509b072d49bea8d3049a4  .tools/structurizr.war' | sha256sum -c -
```

Docker не нужен при проверке. Для каждой точки входа инструмент запускает
`validate` и `export -f json`. По умолчанию на каждую команду Java отводится 120 секунд.

## Параметры CLI

| Параметр | Действие |
|---|---|
| `--root DIR` | Корень проверяемого проекта, обязателен при запуске проверок. Относительный путь отсчитывается от текущего каталога. |
| `--suite PATH` | [JSON-набор](../../docs/inputs.md) относительно `--root` или по абсолютному пути. |
| `--entry PATH` | Путь к точке входа `.tsp` или `.dsl` от корня. Можно повторять. Совместим с набором для отдельного этапа или подготовки. |
| `--check NAME` | Выбор проверок верхнего уровня `typespec`, `contracts`, `structurizr`, `links`. Можно повторять. |
| `--stage NAME` | [Один этап контрактов](../../docs/contracts/cli/validator.md) и его зависимости. |
| `--feature PATTERN` | Выбор сценариев Gherkin от корня. Маску можно повторять для разных файлов. |
| `--prepare FILE` | Сохранение [модели и трёх графов](../../docs/contracts/cli/cache.md) после успешного `check`. |
| `--prepared FILE` | Повторный анализ на подготовленной модели. |
| `--clear-cache FILE` | [Удаление одного файла кеша](../../docs/contracts/cli/cache-validity.md) для указанного `--root`. |
| `--timeout NAME=SECONDS` | [Время проверки или фазы](../../docs/timeouts.md) в секундах. Можно повторять с разными именами. |
| `--format json` | Структурированный отчёт в stdout. По умолчанию успехи идут в stdout, ошибки в stderr. |
| `--list` | Список проверок без обращения к проекту. |
| `--list-stages` | Доступные [этапы контрактов](../../docs/contracts/cli/stages.md) и примеры команд. |
| `--vocabulary` | [Словарь шагов Gherkin](../../docs/contracts/gherkin/vocabulary.md) без запуска анализа. |
| `--strong` | [Строгий режим](../../docs/contracts/cli/strong.md) и все проверки переданного набора. |
| `--require-formalization` | [Требование правил поведения](../../docs/contracts/cli/formalization.md) у операций. Совместимо с `--strong`. |
| `--spec-only` | Проверка контрактов без Gherkin на этапах с необязательными сценариями, кроме `strong`. |
| `--help` | Справка. |

Без явного выбора входов инструмент ищет `main.tsp` в произвольных каталогах.
Если таких файлов нет, он выбирает все `.tsp`. Проверка `typespec` компилирует
каждый вход отдельно, `contracts` использует общую модель. Для DSL инструмент
ищет строки с объявлением `workspace`. Для неоднозначной структуры укажите точки входа явно.
При обходе пропускаются символические ссылки, `.git`, `.hg`, `.svn`, `.venv`,
`__pycache__`, `node_modules` и `.tools`.

```sh
python3 tools/validators/validate.py --root tools/validators/examples/inventory --suite suite.json
python3 tools/validators/validate.py --root tools/validators/examples/inventory --entry store.dsl
python3 tools/validators/validate.py --root tools/contracts/examples/dispatch --suite suite.json
python3 tools/validators/validate.py --root tools/contracts/examples/dispatch --stage graphs --format json
python3 tools/validators/validate.py --root . --check links --format json
```

Для `contracts` доступны [параметры анализа](../../docs/contracts/cli/README.md)
`--graphs`, `--target`, `--depth`, `--exploration-budget`, `--threshold`,
`--mutation-kind` и `--mutation-budget`. [Правила выбора с набором](../../docs/contracts/cli/validator.md)
показывают, как выполнить один этап или усилить весь набор через `--strong`.
Параметры `--require-formalization` и `--spec-only` также включают `contracts`.
Без набора и без явного выбора сохраняется стандартный порядок.

## Результат

| Код | Значение |
|---|---|
| `0` | Все запрошенные проверки прошли. |
| `1` | Проверка обнаружила нарушение или не смогла завершиться, например из-за отсутствующей зависимости. |
| `2` | Некорректные аргументы, корень проекта или входные данные. |

В отчёте `ok` даёт общий результат. Каждый элемент `results` содержит `id`, `ok`
и `message`. У `contracts` в поле [`report`](../../docs/contracts/cli/report.md)
есть диагностика, покрытие, [сводка мутаций](../../docs/contracts/mutations/README.md)
и по запросу графы. При неверном наборе возвращаются `ok: false` и `error`. Если истекло время
проверки схемы, в `results` будет [ошибка `TIMEOUT`](../../docs/timeouts.md) с `id: "schema"`.
Синтаксические ошибки аргументов выводит стандартный парсер CLI в stderr.
Прямой запуск Python удобен для машинного чтения. При запуске через npm
используйте `npm run --silent validate -- …`.

```json
{
  "ok": false,
  "results": [
    {"id": "typespec", "ok": true, "message": "TypeSpec 1.19.0, точек входа 1, исходников 2"},
    {"id": "examples/orders.json", "ok": false, "message": "cases[0].reject.unassignable[1] — ожидалась unassignable — const specSample4: Shop.Quantity = 100;"}
  ]
}
```

## Тесты и устройство

`npm test` из корня или `python3 -B -m unittest discover -s tests -v` из этого каталога
проверяет успешные сценарии и намеренные нарушения. Интеграционный тест модели
пропускается, если WAR отсутствует. [Проверки графа](tests/test_architecture.py)
на готовых моделях выполняются всегда. [Тесты CLI](tests/test_cli.py)
используют временные копии [примера](examples/inventory/).

- [cli.py](spec_validation/cli.py) выбирает проверки и собирает отчёт.
- [contract_options.py](spec_validation/contract_options.py) объединяет настройки этапа из CLI и набора.
- [suite.py](spec_validation/suite.py) читает набор и загружает связанные файлы.
- [schemas/](spec_validation/schemas/) содержит схемы версии 1.
- [checks/](spec_validation/checks/) содержит проверки и адаптеры компиляторов.
- [validate.py](validate.py) запускает CLI без установки пакета.
