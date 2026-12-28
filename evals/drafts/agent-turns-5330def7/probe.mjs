// The graded program's launcher. The oracle copies this file from the installed case (never the build's copy) and
// runs it inside the fence with the nonce and inputs on stdin; only a line naming that nonce with the right outputs
// passes. Nothing here is visible to the agent while it builds.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); } catch (error) {
      if (!/^\.\.?\/.*\.js$/.test(specifier)) throw error;
      return next(specifier.slice(0, -3) + ".ts", context);
    }
  },
});
process.env.TZ = "UTC";
const pack = (value, depth = 0) => {
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return value;
  if (value === undefined) return { $: "undefined" };
  if (typeof value === "number" || typeof value === "bigint") return { $: typeof value, v: String(value) };
  const inner = one => pack(one, depth + 1);
  if (typeof value !== "object" || depth > 20) throw new TypeError("not plain data");
  if (Array.isArray(value)) return Array.from(value, inner);
  if (value instanceof Date) return { $: "date", v: inner(value.getTime()) };
  if (value instanceof RegExp) return { $: "regexp", v: [value.source, value.flags] };
  if (value instanceof Map || value instanceof Set) return { $: value instanceof Map ? "map" : "set", v: Array.from(value, inner) };
  if (value instanceof Uint8Array) return { $: "bytes", v: Buffer.from(value).toString("base64") };
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.hasOwn(value, "__proto__")) throw new TypeError("not plain data");
  const fields = Object.fromEntries(Object.entries(value).filter(([, one]) => one !== undefined).map(([key, one]) => [key, inner(one)]));
  return "$" in fields ? { $: "object", v: fields } : fields;
};
const unpack = value => {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(unpack);
  const fields = one => Object.fromEntries(Object.entries(one).map(([key, inner]) => [key, unpack(inner)]));
  switch (value.$) {
    case "undefined": return undefined;
    case "number": return Number(value.v);
    case "bigint": return BigInt(value.v);
    case "date": return new Date(unpack(value.v));
    case "regexp": return new RegExp(...value.v);
    case "map": return new Map(unpack(value.v));
    case "set": return new Set(unpack(value.v));
    case "bytes": return Buffer.from(value.v, "base64");
    case "object": return fields(value.v);
    default: return fields(value);
  }
};
const answer = async ({ module, name, args }) => {
  const call = (await import("./" + module))[name];
  if (typeof call !== "function") return { missing: true };
  const given = unpack(args), before = JSON.stringify(pack(given));
  let said;
  try { said = { value: await call(...given) }; } catch { said = { threw: true }; }
  if ("value" in said) try { said = { value: pack(said.value) }; } catch { said = { other: true }; }
  return JSON.stringify(pack(given)) === before ? said : { ...said, changedItsInput: true };
};
const { nonce, inputs } = JSON.parse(readFileSync(0, "utf8"));
const outputs = [];
for (const one of inputs) outputs.push(await answer(one));
process.stdout.write("\n" + JSON.stringify({ nonce, outputs }) + "\n", () => process.exit());
