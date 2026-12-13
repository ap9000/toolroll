import AppKit
import ToolrollCore

extension WorkbenchStore {
    var canvasConsolePort: Int? {
        guard let origin = localSessionCookie?.origin else { return nil }
        return URL(string: origin)?.port
    }

    static func captureDetails(_ details: String) -> NSView {
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 420, height: 158))
        scroll.borderType = .bezelBorder
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        let text = NSTextView(frame: NSRect(origin: .zero, size: scroll.contentSize))
        text.isEditable = false
        text.isSelectable = true
        text.isVerticallyResizable = true
        text.autoresizingMask = [.width]
        text.textContainer?.widthTracksTextView = true
        text.font = .monospacedSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular)
        text.textContainerInset = NSSize(width: 6, height: 6)
        text.string = details
        scroll.documentView = text
        return scroll
    }

    func chooseCanvasServer() {
        guard let root = captureRoot, let consolePort = canvasConsolePort else {
            notice = WorkbenchNotice(kind: .refusal, message: "Connect to the local Toolroll console first.")
            return
        }
        let alert = NSAlert()
        alert.messageText = "Capture a running app"
        alert.informativeText = "Use a Node server that listens on 127.0.0.1. Canvas starts it for each capture."
        let command = NSTextField(string: canvasServer?.command ?? "npm run dev")
        let folder = NSTextField(string: canvasServer?.relativeFolder ?? ".")
        let port = NSTextField(string: String(canvasServer?.port ?? 5173))
        let paths = NSTextField(string: canvasServer?.routes.joined(separator: ", ") ?? "/")
        let grid = NSGridView(views: [
            [NSTextField(labelWithString: "Command"), command],
            [NSTextField(labelWithString: "Project folder"), folder],
            [NSTextField(labelWithString: "Port"), port],
            [NSTextField(labelWithString: "Paths"), paths],
        ])
        grid.column(at: 1).width = 270
        grid.rowSpacing = 8
        grid.frame.size = grid.fittingSize
        alert.accessoryView = grid
        alert.window.initialFirstResponder = command
        alert.addButton(withTitle: "Review")
        alert.addButton(withTitle: "Cancel")
        while alert.runModal() == .alertFirstButtonReturn, captureRoot == root {
            do {
                let routes = paths.stringValue.components(separatedBy: ",").map { $0.trimmingCharacters(in: .whitespaces) }
                let target = try CanvasServerCapture(project: root, folder: folder.stringValue, command: command.stringValue,
                                                     port: Int(port.stringValue) ?? 0, routes: routes, consolePort: consolePort)
                let review = NSAlert()
                review.messageText = "Allow web captures?"
                var details = [target.command]
                if !target.script.isEmpty { details.append("Package script: " + target.script) }
                details += [
                    "Runs: " + target.launch, "In: " + target.folder, "http://127.0.0.1:\(target.port)",
                    target.routes.joined(separator: ", ")
                ]
                review.accessoryView = Self.captureDetails(details.joined(separator: "\n"))
                review.informativeText = """
                Project approvers on Mac, web and iPhone can run this code for desktop and phone screenshots. Code and dependencies can change. Canvas blocks outgoing connections and project writes, and skips npm hooks.

                This replaces any previous capture target.
                """
                review.addButton(withTitle: "Allow and capture")
                review.addButton(withTitle: "Back")
                guard review.runModal() == .alertFirstButtonReturn else { continue }
                guard captureRoot == root, canvasConsolePort == consolePort else { return }
                try target.approve()
                Task { await loadCanvasForCurrentProject(captureDigest: target.digest) }
                return
            } catch {
                alert.informativeText = error.localizedDescription
            }
        }
    }

    func captureRunningApp(_ target: CanvasServerCapture) async {
        guard let client, captureRoot == target.project, canvasServer?.digest == target.digest,
              canvasServerProgress == nil else { return }
        canvasServerProgress = "Starting…"
        defer { canvasServerProgress = nil }
        do {
            var status = try await client.canvasWebStatus(project: target.project, start: target.digest, fullResolution: UserDefaults.standard.bool(forKey: "toolroll.fullResolution"))
            while status.state == "running" {
                guard captureRoot == target.project, self.client === client else { return }
                canvasServerProgress = status.progress ?? "Capturing…"
                try await Task.sleep(for: .milliseconds(500))
                status = try await client.canvasWebStatus(project: target.project)
            }
            guard captureRoot == target.project, self.client === client else { return }
            guard status.state == "done", status.digest == target.digest else {
                throw ToolrollClientError.refused(status.error ?? "Capture settings changed. Reopen Canvas and try again.")
            }
            await loadCanvasForCurrentProject(reloadTiles: true)
        } catch {
            if captureRoot == target.project {
                notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            }
        }
    }

    func captureOrSetUp() {
        if let digest = canvasServer?.digest ?? canvasTarget?.digest {
            Task { await loadCanvasForCurrentProject(captureDigest: digest) }
        } else {
            chooseCanvasServer()
        }
    }
}
