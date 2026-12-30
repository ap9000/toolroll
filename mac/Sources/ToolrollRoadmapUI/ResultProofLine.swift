import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

public struct ResultProofLine: View {
    let client: ToolrollClient
    let task: String
    let run: Int
    let figure: HomeFigure?

    public init(client: ToolrollClient, task: String, run: Int, figure: HomeFigure? = nil) {
        self.client = client
        self.task = task
        self.run = run
        self.figure = figure
    }

    public var body: some View {
        ProofDisclosure(client: client, task: task, run: run, figure: figure)
            .id("\(ObjectIdentifier(client))-\(task)-\(run)")
    }
}

private struct ProofDisclosure: View {
    let client: ToolrollClient
    let task: String
    let run: Int
    let figure: HomeFigure?
    @State private var open = false
    @State private var result: TaskResultResponse?
    @State private var failed = false
    @State private var file: File?

    private struct File: Identifiable {
        let id: String
        let title: String
        let image: Bool
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ResultEvidenceToggle($open, figure: figure)
            if open {
                VStack(alignment: .leading, spacing: 8) {
                    if let result {
                        Text("Build #\(run)" + (result.revision.map { " · " + String($0.prefix(8)) } ?? "")).foregroundStyle(.secondary)
                        ForEach(Array((result.proof ?? []).enumerated()), id: \.offset) { _, row in
                            let title = row.label + " — " + row.result
                            if let artifact = row.artifact {
                                Button(title) { file = File(id: "/r/\(run)/evidence/\(artifact)", title: title, image: false) }
                            } else { Text(verbatim: title) }
                        }
                        if result.proof == nil && result.role == "builder" { Text("Check details unavailable") }
                        let shots = result.screenshots + (result.report?.shots ?? []).compactMap { shot -> TaskResultScreenshot? in
                            guard let url = shot.artifactUrl, shot.problem == nil else { return nil }
                            return TaskResultScreenshot(caption: shot.caption, path: shot.file, url: url)
                        }
                        ForEach(shots) { shot in
                            if let id = Int(shot.url.split(separator: "/").last ?? ""), shot.url == "/r/\(run)/evidence/\(id)" {
                                Button(shot.caption) { file = File(id: shot.url, title: shot.caption, image: true) }
                            }
                        }
                        if let missing = result.unavailableScreens { Text("Screenshots unavailable (\(missing))") }
                        else if shots.isEmpty { Text("No screenshots saved") }
                    } else if failed {
                        Text("Couldn’t load this result.")
                        Button("Retry") { failed = false }
                    } else { ProgressView().controlSize(.small) }
                }
                .buttonStyle(.link)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.bottom, DesignTokens.spaceMd)
                .task(id: failed) {
                    guard !failed else { return }
                    let read = try? await client.fetchTaskResult(taskId: task, runId: run)
                    guard !Task.isCancelled else { return }
                    guard let read, read.run == run else { failed = true; return }
                    result = read
                }
            }
        }
        .onChange(of: open) { _, value in if !value { result = nil; failed = false } }
        .sheet(item: $file) { item in
            ProofFile(client: client, path: item.id, title: item.title, image: item.image)
        }
    }
}

private struct ProofFile: View {
    let client: ToolrollClient
    let path: String
    let title: String
    let image: Bool
    @Environment(\.dismiss) private var dismiss
    @State private var bytes: Data?
    @State private var failed = false

    var body: some View {
        VStack {
            HStack { Text(verbatim: title).font(.headline); Spacer(); Button("Done") { dismiss() } }
            if let bytes, image, let shot = NSImage(data: bytes) {
                Image(nsImage: shot).resizable().scaledToFit()
            } else if let bytes, !image {
                ScrollView { Text(verbatim: String(decoding: bytes, as: UTF8.self)).font(.body.monospaced()).textSelection(.enabled) }
            } else if failed || bytes != nil {
                Text("This file is unavailable.")
            } else { ProgressView() }
        }
        .padding()
        .frame(minWidth: 480, idealWidth: 720, minHeight: 320, idealHeight: 540)
        .task {
            bytes = try? await client.fetchAuthenticatedBytes(path: path)
            failed = bytes == nil
        }
    }
}
