import { refuse } from "../engine-service.js";

/** Parse shared promotion fields (`acceptance`, `planning`, `deliverable`, `checks`, `allowAdditionalTask`)
 * for paired-device `roadmap.promote` RPCs (`companion/roadmap.ts` and the `companion/work.ts` fallback). */
export function parseRoadmapPromoteFields(params: Record<string, unknown>): {
  acceptance: { id: string; statement: string; how: string | null; evidence: string[] }[];
  planning: "auto" | "required" | "skip";
  deliverable: "branch" | "report";
  checks: "full" | "quick" | "off" | null;
  allowAdditionalTask: boolean;
} {
  const rawAcceptance = params["acceptance"];
  if (!Array.isArray(rawAcceptance) || rawAcceptance.length === 0) refuse("invalid_params", "acceptance must be a non-empty list");
  const acceptance = rawAcceptance.map((entry, idx) => {
    if (entry === null || typeof entry !== "object") refuse("invalid_params", "acceptance item must be an object");
    const rec = entry as Record<string, unknown>;
    const id = typeof rec["id"] === "string" && rec["id"].trim() !== "" ? rec["id"].trim() : `c${idx + 1}`;
    const statement = typeof rec["statement"] === "string" && rec["statement"].trim() !== "" ? rec["statement"].trim() : refuse("invalid_params", "acceptance statement is required");
    const how = typeof rec["how"] === "string" && rec["how"].trim() !== "" ? rec["how"].trim() : null;
    const rawEv = rec["evidence"];
    const evidence: string[] = Array.isArray(rawEv)
      ? rawEv.filter((v): v is string => typeof v === "string" && v.trim() !== "")
      : typeof rawEv === "string" && rawEv.trim() !== ""
        ? [rawEv.trim()]
        : ["review"];
    return { id, statement, how, evidence: evidence.length > 0 ? evidence : ["review"] };
  });
  const rawPlanning = params["planning"];
  const planning = rawPlanning === "required" || rawPlanning === "skip" || rawPlanning === "auto" ? rawPlanning : "auto";
  const deliverable = params["deliverable"] === "report" ? "report" : "branch";
  const rawChecks = params["checks"];
  const checks = rawChecks === "full" || rawChecks === "quick" || rawChecks === "off" ? rawChecks : null;
  const allowAdditionalTask = params["allowAdditionalTask"] === true;
  return { acceptance, planning, deliverable, checks, allowAdditionalTask };
}
