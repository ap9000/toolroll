use serde_json::json;
use toolroll_api::{LiveFleetResponse, LiveRunDiff, LiveRunDiffFile};

#[test]
fn live_run_diff_decodes_with_live_flag_and_extra_fields() {
    let raw = json!({
        "version": 1,
        "task": "t-live",
        "run": 42,
        "live": true,
        "totals": {
            "files": 2,
            "additions": 18,
            "deletions": 4,
            "binary": 0,
            "filesTruncated": false
        },
        "files": [
            {
                "file": 0,
                "path": "src/main.rs",
                "oldPath": null,
                "additions": 12,
                "deletions": 2,
                "binary": false,
                "hunks": 1
            }
        ],
        "patchTruncated": false,
        "problem": null,
        "futureFieldIgnored": "ok"
    });
    let parsed: LiveRunDiff = serde_json::from_value(raw).expect("decode live run diff");
    assert_eq!(parsed.live, Some(true));
    let (diff, is_live) = parsed.into_result_diff("fallback", 99);
    assert!(is_live);
    assert_eq!(diff.task, "t-live");
    assert_eq!(diff.run, Some(42));
    assert_eq!(diff.files.len(), 1);
    assert_eq!(diff.files[0].path, "src/main.rs");
}

#[test]
fn live_run_diff_defaults_live_true_and_respects_false() {
    let without_live = json!({
        "version": 1,
        "task": "",
        "run": null,
        "totals": null,
        "files": [],
        "patchTruncated": false,
        "problem": null
    });
    let parsed: LiveRunDiff = serde_json::from_value(without_live).expect("decode");
    let (diff, is_live) = parsed.into_result_diff("t-fallback", 7);
    assert!(is_live);
    assert_eq!(diff.task, "t-fallback");
    assert_eq!(diff.run, Some(7));

    let sealed_live = json!({
        "version": 1,
        "task": "t-1",
        "run": 7,
        "live": false,
        "totals": null,
        "files": [],
        "patchTruncated": false,
        "problem": null
    });
    let parsed: LiveRunDiff = serde_json::from_value(sealed_live).expect("decode");
    let (_, is_live) = parsed.into_result_diff("t-1", 7);
    assert!(!is_live);
}

#[test]
fn live_run_diff_file_decodes_with_live_flag() {
    let raw = json!({
        "version": 1,
        "task": "t-live",
        "run": 42,
        "live": true,
        "linesTruncated": false,
        "file": {
            "file": 0,
            "path": "src/lib.rs",
            "oldPath": null,
            "meta": [],
            "hunks": [
                {
                    "header": "@@ -1,2 +1,3 @@",
                    "lines": [
                        { "kind": "context", "text": "fn main() {}", "oldLine": 1, "newLine": 1 },
                        { "kind": "addition", "text": "// live edit", "oldLine": null, "newLine": 2 }
                    ]
                }
            ],
            "lineCount": 10
        }
    });
    let parsed: LiveRunDiffFile = serde_json::from_value(raw).expect("decode live run diff file");
    let (file, is_live) = parsed.into_result_diff_file("t-live", 42);
    assert!(is_live);
    assert_eq!(file.run, 42);
    assert_eq!(file.file.hunks.len(), 1);
    assert_eq!(file.file.hunks[0].lines.len(), 2);
}

#[test]
fn live_fleet_response_decodes_aliases_and_optional_fields() {
    let raw = json!({
        "version": 1,
        "tiles": [
            {
                "runId": 101,
                "taskId": "t-1",
                "title": "Add streaming diff",
                "project": "toolroll",
                "role": "builder",
                "provider": "claude",
                "model": "sonnet",
                "state": "working",
                "now": "Running cargo test",
                "subagentCount": 2,
                "changedFiles": 4,
                "startedAt": "2026-11-14T12:00:00.000Z"
            },
            {
                "id": 102,
                "taskId": "t-2",
                "title": "Check iOS build",
                "agent": "codex",
                "state": "needs-you",
                "why": "question"
            }
        ]
    });
    let fleet: LiveFleetResponse = serde_json::from_value(raw).expect("decode fleet");
    assert_eq!(fleet.version, 1);
    assert_eq!(fleet.tiles.len(), 2);
    assert_eq!(fleet.tiles[0].run_id, 101);
    assert_eq!(fleet.tiles[0].provider, "claude");
    assert_eq!(fleet.tiles[0].subagent_count, 2);
    assert_eq!(fleet.tiles[0].changed_files, 4);
    assert_eq!(fleet.tiles[1].run_id, 102);
    assert_eq!(fleet.tiles[1].provider, "codex");
    assert_eq!(fleet.tiles[1].subagent_count, 0);
    assert_eq!(fleet.tiles[1].changed_files, 0);
}
