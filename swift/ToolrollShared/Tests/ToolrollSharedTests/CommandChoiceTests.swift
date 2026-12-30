import XCTest
@testable import ToolrollShared

final class CommandChoiceTests: XCTestCase {
    func testOnlyShowingCommandsRequiresPasswordSetup() {
        for choice in [CommandChoice.on, .useDefault] {
            XCTAssertEqual(choice.approval(defaultOn: true, passwordSet: false), .setPassword)
            XCTAssertEqual(choice.approval(defaultOn: true, passwordSet: true), .confirm)
            XCTAssertEqual(choice.approval(defaultOn: true, passwordSet: nil), .confirm)
        }
        XCTAssertEqual(CommandChoice.useDefault.approval(defaultOn: false, passwordSet: false), .save)
        XCTAssertEqual(CommandChoice.off.approval(defaultOn: true, passwordSet: false), .save)
    }
}
