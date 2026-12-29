# Установка и сборка

Работайте из корня репозитория. Нужны Node.js 22.18+ в ветке 22 или 24.11+
и npm. Проверяйте доверенные проекты. Компилятор TypeSpec может загружать
JavaScript через импорты.

## Установка

```sh
npm ci
```

При установке npm собирает оба инструмента. Если установочные скрипты
отключены, используйте этот вариант

```sh
npm ci --ignore-scripts
npm run build
```

После обновления исходников повторите `npm run build`. Компилятор TypeScript
создаёт исполняемые файлы `.mjs` рядом с исходниками `.mts`.

## Запуск

| Команда | Общий валидатор | Только контракты |
|---|---|---|
| Node.js | `node tools/validators/validate.mjs` | `node tools/contracts/src/cli.mjs` |
| npm | `npm run --silent validate --` | `npm run --silent contracts --` |
| Локальный исполняемый файл | `node_modules/.bin/spec-validate` | `node_modules/.bin/spec-contracts` |

В npm-скриптах доступны короткие имена `spec-validate` и `spec-contracts`.
Для проверки установки выведите справку без обращения к проекту.

```sh
node tools/validators/validate.mjs --help
node tools/contracts/src/cli.mjs --help
```

Путь к другой подготовленной копии инструментария задаёт
`SPEC_VALIDATION_HOME`. Для выбора установленного компилятора можно указать
`TSP_BIN` с путём к `tsp` или именем исполняемого файла из `PATH`.
API компилятора и синтаксического дерева должны соответствовать TypeSpec 1.19.0.

## Structurizr

Для проверки DSL нужны Java и `.tools/structurizr.war` в корне инструментария.
Можно задать абсолютный путь в `STRUCTURIZR_WAR`. Для приведённых команд
подходят Java 21 и Structurizr 2026.10.26.

Чтобы получить WAR из закреплённого образа, один раз при установке выполните
следующий блок в оболочке с Docker. Он рассчитан на отсутствие файла.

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

При проверке Docker не требуется. Для каждой точки входа валидатор
запускает `validate` и `export -f json`. Экспорт сохраняется во временном каталоге.
[Лимит по умолчанию](timeouts.md) составляет 120 секунд на каждую команду Java.

[Общий CLI](../tools/validators/README.md) · [Контракты](contracts/cli/README.md)
