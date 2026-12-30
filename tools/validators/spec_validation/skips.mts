import { contractSource } from "./runtime.mjs";

const api: typeof import("@spec-validation/contracts/src/skip-plan.mjs") = await import(contractSource("skip-plan"));
export const { buildSkipPlan, focusSelectors, validationMode, skipCatalog, skipLines, skipListing, skipNames } = api;
export type { SkipName, SkipPlan } from "@spec-validation/contracts/src/skip-plan.mjs";
