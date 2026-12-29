# Команды проверки

В корне инструментария выполните `npm ci --ignore-scripts --no-audit --no-fund`.
Нужен Node.js 22.18+ в ветке 22 либо 24.11+. Пример полной цепочки на [посылках](../../../tools/contracts/examples/dispatch/).

```sh
npm run --silent contracts -- --root tools/contracts/examples/dispatch
```

Команда компилирует все точки входа одной программой, анализирует связи,
проверяет сценарии и выводит покрытие. Проверяйте доверенные проекты.
TypeSpec может загружать JS-модули через импорты. Фильтры путей ограничивают
набор точек входа и сценариев, они не обеспечивают изоляцию исполняемого кода.

## Выбор проверки

Выберите [один из 21 этапа](stages.md) через `--stage`. Для него подходят
и `npm run --silent contracts --`, и [общий CLI](validator.md)
`python3 tools/validators/validate.py`. По умолчанию модуль `contracts`
выполняет `all`. Чтобы потребовать полное покрытие объявленных обязательств
при наличии сценариев, используйте [`--strong`](strong.md). За наличие
правил у операций отвечает [`--require-formalization`](formalization.md).
Команда `--list-stages` выводит каталог с примерами и входами этапов.
В Node.js `--list` даёт тот же список, в Python — проверки верхнего уровня.
Для машинного списка добавьте `--format json`.

```sh
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage check --entry main.tsp
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage gherkin --feature '*.feature'
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage graphs
npm run --silent contracts -- --root tools/contracts/examples/dispatch --stage impact --target Parcel.Label.id
npm run --silent contracts -- --root tools/contracts/examples/approval --strong
npm run --silent contracts -- --root tools/contracts/examples/dispatch --threshold sensitivity=100 --format json
npm run --silent contracts -- --root tools/contracts/examples/bulletin --stage mutations --mutation-kind replaceSource
```

- `--root DIR` обязателен при проверке. Точки входа `--entry` и сценарии
  `--feature` задаются путями или масками с разделителем `/` от корня проекта.
  Можно повторять. Маску в оболочке заключите в кавычки. Каждая должна найти файлы.
- Автопоиск выбирает все `main.tsp`, при их отсутствии все `.tsp`, и все `.feature`.
  Пропускаются символические ссылки, `.git`, `.hg`, `.svn`, `.venv`,
  `__pycache__`, `node_modules` и `.tools`. Отбор нескольких точек входа
  предполагает, что объявления в них совместимы.
- `--graphs` включает в отчёт данные построенных графов. `--format json` выводит
  один JSON в stdout. Для текстового отчёта используйте `--format text`.
- `--prepare FILE` сохраняет [модель и графы](cache.md) после успешного
  `check`. С `--prepared FILE` их можно повторно использовать на отдельных
  этапах или в полном запуске. [Очистка](cache-validity.md) выполняется
  отдельной командой `--root DIR --clear-cache FILE`.
- `--spec-only` отключает чтение Gherkin на этапах `all`, `impact`, `boundaries`,
  `reachability` и `counterexamples`. С ним нельзя указывать `--feature`.
- `--require-formalization` требует [поведенческое правило](formalization.md)
  или обоснованное исключение у каждой конкретной операции.
- `--timeout NAME=SECONDS` ограничивает [время одной фазы](timeouts.md).
  Повторите параметр с разными именами, например `--timeout compile=45 --timeout check=30`.
- `--target имя` выбирает [цель анализа](../design/impact.md) в `impact` или `all`.
  Повторите параметр для разных целей. По умолчанию анализируются все объявления проекта.
- `--depth N` и `--exploration-budget N` ограничивают длину пути и число попыток
  в `reachability`, `counterexamples` и `all`. По умолчанию это 6 и 500.
  Обе величины — целые числа от нуля до 9007199254740991.
- `--threshold показатель=процент` задаёт [порог](report.md) на этапах
  `coverage`, `mutations`, `minimize`, `all`. Несколько разных показателей можно проверить одним запуском.
- В отдельных запусках доступны `--stage sensitivity --threshold sensitivity=100`
  и `--stage boundaries --threshold boundaries=90`.
- На этапах `coverage`, `mutations`, `minimize` и `all` параметр
  `--mutation-kind имя` выбирает [вид мутации](../mutations/operators.md).
  Можно повторять с разными именами. По умолчанию включены все шесть видов.
  `--mutation-budget N` задаёт [лимит повторов](../mutations/README.md), по умолчанию 1000.
- `--help` показывает справку. `--vocabulary` печатает основные шаблоны
  [шагов](../gherkin/vocabulary.md) без запуска проверки. Полный словарь
  с дополнительными формами и примерами даёт `--vocabulary --format json`.

Длинные цепочки вложенных типов, в том числе циклические, могут исчерпать
стек Node.js. При `TYPESPEC_DEPTH` результат компиляции отбрасывается.
Допустимая глубина зависит от версии Node.js и структуры модели.

Далее — [отчёт и коды возврата](report.md), [набор Python CLI](suite.md), [API Node.js](api.md).
