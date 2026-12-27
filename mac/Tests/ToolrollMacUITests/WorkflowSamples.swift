import SwiftUI
import ToolrollSharedUI
import struct ToolrollShared.WorkflowEdit
import enum ToolrollShared.WorkflowValue

/// Made-up workflows, read with the engine's own words for each kind (test/fixtures/workflow-edit.json).
@MainActor
enum WorkflowSamples {
    static func sheet(_ name: String) -> AnyView {
        let edit = Result { try sample(name) }
        return AnyView(WorkflowSheet(load: { _, _ in .example }, preview: { .example($0) }, confirm: { input, _ in .example(input) },
                                     openEdit: { _, _ in try edit.get() }, save: { .example($0) }, workflowID: "returns"))
    }

    private static func sample(_ name: String) throws -> WorkflowEdit {
        let folder = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../test/fixtures/workflow-edit.json")
        var reply = try JSONDecoder().decode(WorkflowValue.self, from: Data(contentsOf: folder.standardizedFileURL))
        for (key, value) in ["id": "returns", "project": "shop", "button": "Save"] { reply[key] = .string(value) }
        reply["template"] = .bool(false)
        let own = try JSONDecoder().decode(WorkflowValue.self, from: Data(samples[name]!.utf8))
        for key in ["name", "start", "stages", "begins", "starts"] { if let value = own[key] { reply[key] = value } }
        return try JSONDecoder().decode(WorkflowEdit.self, from: JSONEncoder().encode(reply))
    }

    private static let weekday = #""starts":"Weekdays at 09:00 Europe/London: “Late orders”","begins":[{"say":"Every weekday at 9:00","symbol":"alarm.fill","gives":"Late orders"}]"#

    private static let samples = [
        "chain": #"""
        {"name":"Late orders","start":"get",\#(weekday),"stages":[
        {"id":"get","kind":"request","title":"Web request","request":{"method":"GET","url":"https://shop.example.com/orders?late=1","headers":{},"body":null},"next":"sum","onFail":null},
        {"id":"sum","kind":"draft","title":"Write something","instructions":"Write a short summary for the team, with the longest wait first.","next":"ask","onFail":null},
        {"id":"ask","kind":"choose","title":"Chase these customers?","next":null,"onFail":null,"options":[{"label":"Yes","to":"mail"},{"label":"No","to":"post"}]},
        {"id":"mail","kind":"email","title":"Send email","email":{"to":"{{card.email}}","subject":"Your order","body":"{{stage.sum}}"},"next":"wait","onFail":null},
        {"id":"wait","kind":"wait","title":"Wait","wait":{"for":"reply","minutes":2880},"next":null,"onFail":null},
        {"id":"post","kind":"notify","title":"Send a message","message":"{{stage.sum}}","next":null,"onFail":null}]}
        """#,
        "answers": #"""
        {"name":"Customer messages","start":"sort","starts":"Email arriving in the inbox","begins":[{"say":"When an email arrives","symbol":"envelope.fill","gives":"Email"}],"stages":[
        {"id":"sort","kind":"sort","title":"What do they need?","next":null,"onFail":"look","sort":{"question":"What does this customer need?","sureAt":0.8,"notes":[],"answers":[
          {"answer":"A refund","means":"Money back","to":"ok"},{"answer":"Where their order is","means":"Late","to":"stock"},{"answer":"Something else","means":"Other","to":"look"}]}},
        {"id":"ok","kind":"approval","title":"Refund this customer?","approver":null,"toOwner":true,"next":"tell","onFail":"look","limit":{"minutes":1440,"to":"look"}},
        {"id":"tell","kind":"email","title":"Send email","email":{"to":"{{card.email}}","subject":"Your refund","body":"Hi"},"next":"done","onFail":null},
        {"id":"stock","kind":"check","title":"Run a script","script":"find-parcel","runIn":"folder","next":"tell","onFail":"look"},
        {"id":"look","kind":"inbox","title":"For a person","next":"sort","onFail":null},
        {"id":"done","kind":"done","title":"Done","next":null,"onFail":null}]}
        """#,
        "long": #"""
        {"name":"Weekly shop report","start":"a1",\#(weekday),"stages":[
        {"id":"a1","kind":"tool","title":"Use a tool","tool":{"server":"Notion","name":"find_pages","args":"{}"},"next":"a2","onFail":"fix"},
        {"id":"a2","kind":"report","title":"Compare with last week","instructions":"Compare this week’s orders with last week’s and note every product that moved by more than a tenth, with the most likely reason for each.","next":"a3","onFail":"fix"},
        {"id":"a3","kind":"draft","title":"Draft the report","instructions":"Write the report from {{stage.a2}}.","next":"a4","onFail":null},
        {"id":"a4","kind":"approval","title":"Good to share?","approver":"sam","next":"a5","onFail":"a3"},
        {"id":"a5","kind":"send","title":"Send to me","next":"a6","onFail":null},
        {"id":"a6","kind":"task","title":"Update the page","instructions":"{{card.title}}\n\n{{stage.a3}}","planning":"auto","next":"a7","onFail":null},
        {"id":"a7","kind":"pull-request","title":"Pull request","merge":null,"next":"a8","onFail":"a6"},
        {"id":"a8","kind":"wait","title":"Wait","wait":{"for":"hours","minutes":0,"from":"09:00","to":"17:00"},"next":"a9","onFail":null},
        {"id":"a9","kind":"notify","title":"Message","message":"The report is ready: {{card.title}}","next":"end-it","onFail":null},
        {"id":"end-it","kind":"done","title":"Done","next":null,"onFail":null},
        {"id":"fix","kind":"update","title":"Update where it came from","message":"Couldn’t finish: {{note}}","close":false,"next":null,"onFail":null}]}
        """#,
    ]
}
