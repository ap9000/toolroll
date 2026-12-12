import CryptoKit
import Foundation

enum CanvasStateKey {
    static func compute(projectRoot: String, pathspecs specs: [String], limit: Int = 20_000) -> String {
        guard HardenedGit.refusal(in: projectRoot) == nil, !specs.isEmpty else { return "unread" }
        guard let staged = HardenedGit.run(["ls-files", "-s", "-z", "--"] + specs, in: projectRoot, timeout: 10), staged.status == 0 else {
            return "nogit"
        }
        let changedOut = HardenedGit.run(["ls-files", "-z", "-m", "-o", "--exclude-standard", "--"] + specs, in: projectRoot, timeout: 10)
        let changed = changedOut.flatMap { $0.status == 0 ? $0.stdout : nil } ?? Data()
        return stateKey(projectRoot: projectRoot, staged: staged.stdout, changed: changed, limit: limit)
    }

    static func stateKey(projectRoot: String, staged: Data, changed: Data, limit: Int) -> String {
        var hasher = SHA256()
        hasher.update(data: staged)
        hasher.update(data: Data("\n--\n".utf8))
        let names = Array(Set(changed.split(separator: 0).map { Data($0) }))
            .sorted { $0.lexicographicallyPrecedes($1) }
            .prefix(limit)
        var present: [String] = []
        for name in names {
            let rel = String(decoding: name, as: UTF8.self)
            var st = stat()
            if lstat(projectRoot + "/" + rel, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG { present.append(rel) }
        }
        var hashes: [String: String] = [:]
        for chunk in stride(from: 0, to: present.count, by: 400).map({ Array(present[$0..<min($0 + 400, present.count)]) }) {
            guard let out = HardenedGit.run(["hash-object", "--no-filters", "--"] + chunk, in: projectRoot, timeout: 10), out.status == 0 else { continue }
            let lines = String(decoding: out.stdout, as: UTF8.self).split(separator: "\n").map(String.init)
            for (rel, hash) in zip(chunk, lines) { hashes[rel] = hash }
        }
        for name in names {
            let rel = String(decoding: name, as: UTF8.self)
            hasher.update(data: name)
            hasher.update(data: Data("\u{0}\(hashes[rel] ?? "missing")\n".utf8))
        }
        let hex = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        return "s-" + hex.prefix(12)
    }
}
