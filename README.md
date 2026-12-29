# Spec Validation

[Руководство по контрактам](docs/contracts/README.md) · [Словарь Gherkin RU / EN](docs/contracts/gherkin/vocabulary.md)

Набор локальных инструментов для проверки спецификаций. Проект передаёт путь к исходникам
и при необходимости JSON с ожиданиями. Одна команда подходит для разных деревьев каталогов,
пространств имён и правил зависимостей.

## Быстрый старт

Из корня этого репозитория выполните команды для Node.js 22.18+ в ветке 22
или 24.11+ и Python 3.9+. Java нужна только для Structurizr.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run --silent contracts -- --root tools/contracts/examples/dispatch
npm run --silent contracts -- --list-stages
npm run --silent contracts -- --root tools/contracts/examples/approval --strong
python3 tools/validators/validate.py --root tools/contracts/examples/dispatch --stage impact --target Parcel.Label.id
npm run validate -- --root tools/validators/examples/inventory --suite suite.json --check typespec
```

В [примере доставки](tools/contracts/examples/dispatch/main.tsp) модуль Node.js
строит три графа и проверяет пять сценариев. Стадия `--stage check` работает
без Gherkin. Добавьте `--graphs --format json` для экспорта в Graphology.
В [разборе покрытия](docs/contracts/gherkin/quality.md) видно, как потерять
проверку важного перехода при неизменных 100% покрытия.
На [примере публикации статьи](docs/contracts/mutations/README.md) можно проверить,
как сценарии реагируют на шесть видов изменений в контрактах.
В [руководстве по проектированию](docs/contracts/design/README.md) собраны семь видов
анализа модели. Каждый доступен [отдельно](docs/contracts/cli/stages.md) и в составе
[строгой проверки](docs/contracts/cli/strong.md).
В [общем CLI](docs/contracts/cli/validator.md) и Node.js можно один раз
[подготовить модель и графы](docs/contracts/cli/cache.md) через `--prepare FILE`,
затем запускать отдельные этапы с `--prepared FILE --stage NAME`.

В [примере магазина](tools/validators/examples/inventory/suite.json) количество ограничено
диапазоном от 1 до 99. Если поднять верхнюю границу до 100, компиляция пройдёт.
Проверка примеров обнаружит, что значение 100 неожиданно стало допустимым.

## Проверка своего проекта

```sh
python3 tools/validators/validate.py --list
python3 tools/validators/validate.py --root /path/to/project
python3 tools/validators/validate.py --root /path/to/project --entry src/catalog.tsp
python3 tools/validators/validate.py --root /path/to/project --suite testdata/suite.json --format json
```

Без набора и явного выбора проверяются найденные TypeSpec и Structurizr DSL.
Путь к дополнительным проверкам передаётся явно. Ссылки Markdown проверяются
по запросу `--check links` или через `"links": true` в наборе.

| Что требуется проверить | Какие данные передать |
|---|---|
| Связность исходников и границы импортов | Точки входа, разрешённые пути и обязательные зависимости |
| Контракты моделей | Фильтр моделей, базовый тип, обязательные и наследуемые поля, подстановки типов |
| Числа, строки, операции и отчёты | Допустимые значения, недопустимые значения и точные коды отказов |
| Строковые шаблоны | Примеры для скаляров и при необходимости эталонный шаблон |
| Архитектуру | Узлы, ограничения связей, состав компонентов и допустимость циклов |

- [Формат данных](docs/inputs.md) описывает все поля, примеры и ограничения.
- [Тайм-ауты](docs/timeouts.md) ограничивают время отдельных проверок и фаз контрактов.
- [Запуск и установка](tools/validators/README.md) описывает CLI, Structurizr, коды завершения и тесты.
- [AGENTS.md](AGENTS.md) задаёт порядок согласования работ.

## Структура

В `tools/` каждый инструмент занимает собственный каталог. Общий Python CLI
[validators](tools/validators/) может запустить модуль Node.js
[contracts](tools/contracts/) вместе с остальными проверками. Зависимости
JavaScript зафиксированы общим `package-lock.json`.

Для нового инструмента на JavaScript или TypeScript используйте `tools/<name>/`
со своим `package.json`, `src/`, `tests/` и `README.md`. Настройки TypeScript и команда
сборки принадлежат конкретному инструменту. Корневой npm workspace подхватывает
пакеты `tools/*`. Команды `npm test` и `npm run build` запускают объявленные в них
сценарии. Внешние спецификации и данные их владельцев остаются у соответствующих проектов.
