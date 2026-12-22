import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect,test } from "vitest";
import { v236Schema,V236_SHAPE_SHA256 } from "../test/schema-history.js";
import { openStore,updateSafeSchema,type Database } from "./store.js";
import { BASELINE_SHAPE_SHA256,schemaShape } from "./store-baseline.js";
import { turboProject } from "./turbo.js";

test("upgrading an existing chat installation leaves automatic approval off and protects settled decisions", () => {
  const dir = mkdtempSync(join(tmpdir(),"turbo-store-"));
  try {
    const file = join(dir,"store.db"), db = new DatabaseSync(file);
    db.exec(v236Schema());
    expect(schemaShape(db as unknown as Database)).toBe(V236_SHAPE_SHA256);
    db.exec("INSERT INTO schema_version VALUES(236)");
    db.exec("INSERT INTO workspace_identity(singleton,workspace_id,recovery_generation,created_at) VALUES(1,'b101ca93-bbe9-4fa5-b5ac-6bd193402ffc','abcdefabcdefabcdefabcdefabcdefab','2026-12-10T00:00:00.000Z')");
    db.close();
    expect(updateSafeSchema(236)).toBe(true);
    const store = openStore(file);
    try {
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(turboProject(store,"shop").enabled).toBe(false);
      store.handle.exec(`INSERT INTO turbo_step(repo,thread_id,turn_id,tool_use_id,input_digest,verdict,summary,detail,hidden,state,created_at)
        VALUES('shop','t','a','call','digest','ask','step','{}',0,'denied','2026-12-20T00:00:00.000Z')`);
      expect(() => store.handle.exec("UPDATE turbo_step SET state='allowed'")).toThrow(/already settled/);
    } finally { store.close(); }
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
