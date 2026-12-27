import Foundation
import ToolrollCore
import class ToolrollShared.ChatSecrets
import enum ToolrollShared.DirectSecretFailure
import enum ToolrollShared.SecretText

struct UnsentChat {
    let project: String
    let provider: AgentChatProvider
    let modelId: String
    let effort: String
}

extension WorkbenchStore {
    private static let cardLate = "Couldn’t show the card. Your message is still here. Try again."
    private static let engineTooOld = "Update Toolroll to add a secret here."

    func secrets(in id: String) -> ChatSecrets {
        if let known = chatSecrets[id] { return known }
        let new = ChatSecrets()
        chatSecrets[id] = new
        return new
    }

    func pastedQuestion(in id: String) -> ChatSecrets.Question? {
        guard let draft = chatReplyDrafts[id] else { return nil }
        return secrets(in: id).question(for: draft.text, version: draft.version)
    }

    func readyToSend(in id: String) -> Bool {
        guard var draft = chatReplyDrafts[id], !draft.isSending, !activeProfile.isDemo else { return true }
        let plain = SecretText.plainLines(draft.text)
        if plain != draft.text {
            draft.text = plain
            chatReplyDrafts[id] = draft
        }
        if pastedQuestion(in: id) != nil {
            savePasted(in: id)
            return false
        }
        guard let command = SecretText.command(draft.text) else { return true }
        if command.text != draft.text { chatReplyDrafts[id]?.cutKey(leaving: command.text) }
        if command.long {
            chatReplyDrafts[id]?.fail(DirectSecretFailure.name.rawValue)
            return false
        }
        return !lookForCard(in: id)
    }

    func savePasted(in id: String) {
        guard pastedQuestion(in: id) != nil, let cut = secrets(in: id).cut(), !lookForCard(in: id) else { return }
        guard cut.name != nil else {
            chatReplyDrafts[id]?.cutKey(leaving: cut.rest)
            secrets(in: id).edited(cut.rest)
            return
        }
        guard let sent = chatReplyDrafts[id]?.begin() else { return }
        deliverChatMessage(threadId: id, sent: sent, cut: cut)
    }

    func sendPastedAnyway(in id: String) {
        guard let question = pastedQuestion(in: id), let sent = chatReplyDrafts[id]?.begin() else { return }
        deliverChatMessage(threadId: id, sent: sent, anyway: question)
    }

    private func lookForCard(in id: String) -> Bool {
        guard secrets(in: id).awaits(chatReplyDrafts[id]?.text ?? "") else { return false }
        Task { await showCard(in: id) }
        return true
    }

    private func showCard(in id: String) async {
        await refreshDirectChatDetail(threadId: id)
        placeSecretCard(in: id)
        if chatSecrets[id]?.expected != nil { chatReplyDrafts[id]?.fail(Self.cardLate) }
    }

    func placeSecretCard(in id: String) {
        guard let secrets = chatSecrets[id], let turn = secrets.expected,
              chatThreads.first(where: { $0.id == id })?.messages.contains(where: { $0.turnID == turn && $0.secretCard != nil }) == true,
              let rest = secrets.shown(draft: chatReplyDrafts[id]?.text ?? "") else { return }
        chatReplyDrafts[id]?.cutKey(leaving: rest)
        secrets.edited(rest)
    }

    func openSecretCard(in id: String, sent: ComposerDraft.Submission, command: String, cut: ChatSecrets.Cut?,
                        client: ToolrollClient) async throws {
        let detail = try await client.fetchDirectChatDetail(threadId: id)
        guard detail.slashCommands?.contains(where: { $0.name == "secret" }) == true else {
            let provider = AgentChatThread(detail: detail).provider
            throw ToolrollClientError.refused(provider == .claude || provider == .codex
                ? Self.engineTooOld : "Claude and Codex chats can take a secret. This one can’t yet.")
        }
        let reply = try await client.sendDirectChatMessage(threadId: id, prompt: command, requestId: sent.key)
        guard chatReplyDrafts[id] != nil else { return }
        guard let turn = reply.turnId else { throw ToolrollClientError.refused(Self.cardLate) }
        secrets(in: id).opened(turn: turn, from: sent.text, cut: cut)
        chatReplyDrafts[id]?.keep(sent)
        await showCard(in: id)
    }

    func keepUnsent(_ chat: UnsentChat, in project: String, text: String, attachments: [ComposerAttachment]) -> String {
        let id = "pending-\(DirectChatDateParser.makeHex32RequestId())"
        chatThreads.insert(AgentChatThread(id: id, title: "New chat", projectName: project, branch: "", provider: chat.provider,
                                           modelId: chat.modelId, posture: DirectChatPosture.defaultFor(chat.provider), messages: []), at: 0)
        unsentChats[id] = chat
        chatReplyDrafts[id] = ComposerDraft(text: SecretText.plainLines(text), attachments: attachments)
        selectChatThread(id)
        return id
    }

    func startUnsent(_ chat: UnsentChat, in tempId: String, sent: ComposerDraft.Submission, prompt: String, request: String,
                     anyway: ChatSecrets.Question?, cut: ChatSecrets.Cut?, client: ToolrollClient) async throws {
        let started = try await client.startDirectChat(project: chat.project, prompt: prompt, provider: chat.provider, modelId: chat.modelId,
                                                       effort: chat.effort, requestId: request, sendAnyway: anyway?.sendAnyway)
        guard started.ok, let id = started.threadId, !id.isEmpty, let turn = started.turnId, !turn.isEmpty else {
            throw ToolrollClientError.refused(started.error ?? "Could not start chat.")
        }
        guard chatReplyDrafts[tempId] != nil else { return }
        var draft = ComposerDraft()
        if cut != nil || SecretText.command(sent.text) != nil {
            draft = ComposerDraft(text: sent.text, attachments: sent.attachments)
            secrets(in: tempId).opened(turn: turn, from: sent.text, cut: cut)
            chatSecrets[id] = chatSecrets[tempId]
        } else {
            let images = sent.attachments.filter { $0.kind == .image }
            do {
                try await uploadImageAttachments(images, to: id, client: client)
            } catch {
                draft.attachments = images
                draft.fail(error.localizedDescription)
            }
        }
        if chatReplyDrafts[tempId]?.heldKey == true, !draft.isEmpty { draft.hold() }
        chatReplyDrafts[tempId]?.finish(sent, error: nil)
        chatReplyDrafts[tempId] = nil
        chatReplyDrafts[id] = draft
        chatSecrets[tempId] = nil
        unsentChats[tempId] = nil
        await showStartedChat(id, for: tempId, selecting: selectedChatThreadId == tempId, client: client)
        if chatSecrets[id]?.expected != nil {
            await showCard(in: id)
            if started.slashCommand?.command != "secret" { chatReplyDrafts[id]?.fail(Self.engineTooOld) }
        }
    }

    func leftChat(_ id: String) {
        if selectedChatThreadId != id, unsentChats[id] != nil, chatReplyDrafts[id]?.isEmpty != false { forgetUnsent(id) }
    }

    func forgetUnsent(_ id: String) {
        unsentChats[id] = nil
        chatReplyDrafts[id] = nil
        chatSecrets.removeValue(forKey: id)?.leave()
        chatThreads.removeAll { $0.id == id }
        if selectedChatThreadId == id { selectedChatThreadId = nil }
    }

    func forgetKeys() {
        for id in unsentChats.keys { forgetUnsent(id) }
        chatReplyDrafts = chatReplyDrafts.filter { !$0.value.heldKey }
        for secrets in chatSecrets.values { secrets.leave() }
        chatSecrets = [:]
    }
}
