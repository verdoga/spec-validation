# Проверка силы ожиданий

Контрольная подмена цели перехода помогает найти сценарии, которые проходят
нужной ветвью, но не замечают ошибки в результате. Для полного примера
ожидается 100% всех восьми метрик покрытия и обнаружение трёх подмен из трёх.

Выполните из корня инструментов. Команда создаёт временную копию примера,
удаляет только проверку `And state Parcel.Phase.Rejected` в копии, сравнивает
отчёты и убирает эту копию по окончании.

```sh
python3 - <<'PY'
import json, shutil, subprocess, tempfile
from pathlib import Path

def report(root):
    data = subprocess.check_output(
        ["node", "tools/contracts/src/cli.mjs", "--root", str(root), "--format", "json"]
    )
    result = json.loads(data)
    print("Переходы", result["coverage"]["transitions"]["percent"])
    print("Подмены", result["sensitivity"]["detected"], "/", result["sensitivity"]["total"])
    print("Пропущенные", [r["rule"] for r in result["sensitivity"]["results"] if r["status"] == "survived"])

src = Path("tools/contracts/examples/dispatch")
report(src)
with tempfile.TemporaryDirectory() as work:
    copy = Path(work) / "dispatch"
    shutil.copytree(src, copy)
    file = copy / "rejection.feature"
    text = file.read_text(encoding="utf-8")
    file.write_text(text.replace("    And state Parcel.Phase.Rejected\n", ""), encoding="utf-8")
    report(copy)
PY
```

Доля покрытых переходов остаётся 100%. Число обнаруженных подмен падает с 3 до 2.
Утверждение `Then ticket is "heavy"` проверяет тип исхода, но не подтверждает
переход в `Rejected`. Одно дополнительное наблюдение состояния восстанавливает
чувствительность. Подробности об ограничениях метода есть в
[описании анализа графов](../graphs/sensitivity.md).

Для контроля в общем запуске используйте `--threshold sensitivity=100`.
Полное описание поля в [отчёте](../cli/report.md).

[К началу раздела](README.md)
