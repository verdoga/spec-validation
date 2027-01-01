import { boundaryGrowthLines, type BoundaryGrowth } from "./boundary-growth.mjs";
import type { ImpactReport } from "./impact-model.mjs";
import type { InputUsageReport } from "./input-usage.mjs";
import { inputWidthLines, type InputWidthReport } from "./input-width.mjs";

interface DetailSection {
  status: string;
  lines?: readonly string[];
}

export interface AnalysisDetailData {
  stage?: string;
  impact?: DetailSection & { mode?: string; results?: ImpactReport["results"] };
  complexity?: DetailSection & {
    inputWidth?: InputWidthReport | Omit<InputWidthReport, "byOperation" | "thresholds">;
    inputUsage?: Pick<InputUsageReport, "status">;
  };
  boundaries?: DetailSection & { growth?: BoundaryGrowth };
}

function* impactLines(results: ImpactReport["results"], mode?: string) {
  const limit = 20;
  let total = 0;
  for (const row of results) {
    if (total++ < limit) {
      if ("counts" in row) {
        yield "  "+row.target+" → прямых операций "+row.counts.direct+
          ", косвенных "+row.counts.indirect+", сценариев "+row.counts.scenarios;
      } else {
        const ops = row.operations.slice(0, 10).join(", ") || "нет операций";
        const tail = row.operations.length > 10 ? ", ещё "+(row.operations.length-10) : "";
        yield "  "+row.target+" → "+ops+tail;
      }
    }
    if (!("chains" in row)) continue;
    for (const c of row.chains) {
      if (total < limit) {
        const origins = c.variants ?? [c];
        for (let i=0; i<origins.length && total+i<limit; i++) {
          const {origin, observations} = origins[i];
          yield "    "+c.caller+" — "+origin+" → "+c.parameter+" ("+observations.length+" наблюдений)";
        }
      }
      total += c.variants?.length ?? 1;
    }
  }
  if (total > limit) yield "  Ещё строк "+(total-limit)+", полный отчёт — --format json";
  if (mode === "compact") yield "  Общий граф доступен в JSON. Для отдельной цели используйте --target.";
}

/** В кратком отчёте строки уже собраны, в полном доступны исходные данные. */
export function analysisDetailLines({ stage, impact, complexity, boundaries }: AnalysisDetailData, name: string): Iterable<string> {
  if (name === "impact") {
    return impact?.lines ?? (stage === "impact" && impact?.results ? impactLines(impact.results, impact.mode) : []);
  }
  if (name === "complexity") {
    const inputWidth = complexity?.inputWidth, inputUsage = complexity?.inputUsage;
    return complexity?.lines ?? (inputWidth && "byOperation" in inputWidth && inputUsage ? inputWidthLines(inputWidth, inputUsage) : []);
  }
  if (name === "boundaries") {
    return boundaries?.lines ?? (boundaries?.growth ? boundaryGrowthLines(boundaries.growth) : []);
  }
  return [];
}
