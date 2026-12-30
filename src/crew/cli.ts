import { readFileSync } from "node:fs";

export async function crewCommand(argv: readonly string[], write: (line: string) => void) {
  const [act, raw = "{}"] = argv;
  const config = process.env["TOOLROLL_CREW_CONFIG"];
  if (!config || !act || !["read","wait","post","claim","release","dm"].includes(act) || argv.length > 2) {
    write("Use toolroll board read|wait|post|claim|release|dm with JSON in a running crew task.");
    return 2;
  }
  try {
    const { url, token } = JSON.parse(readFileSync(config, "utf8"));
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp\/toolroll-crew$/.test(url) || typeof token !== "string") throw Error();
    const res = await fetch(url, { method: "POST", redirect: "error", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board." + act, arguments: JSON.parse(raw) } }) });
    const result = (await res.json() as { result: { content: [{ text: string }] } }).result.content[0].text;
    const data = JSON.parse(result);
    write(JSON.stringify(data));
    return data.ok === false ? 1 : 0;
  } catch { write("Crew chat is unavailable. Check the request and try again."); return 1; }
}
