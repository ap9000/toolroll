import XCTest
@testable import ToolrollSharedUI

final class ActiveWorkIndicatorTests: XCTestCase {
    func testElapsedFormatterCoversSecondsMinutesAndHours() {
        XCTAssertEqual(ActiveWorkTimer.format(elapsedSeconds: -5), "0s")
        XCTAssertEqual(ActiveWorkTimer.format(elapsedSeconds: 0), "0s")
        XCTAssertEqual(ActiveWorkTimer.format(elapsedSeconds: 40), "40s")
        XCTAssertEqual(ActiveWorkTimer.format(elapsedSeconds: 60), "1m")
        XCTAssertEqual(ActiveWorkTimer.format(elapsedSeconds: 72), "1m 12s")
        XCTAssertEqual(ActiveWorkTimer.format(elapsedSeconds: 3600), "1h 00m")
        XCTAssertEqual(ActiveWorkTimer.format(elapsedSeconds: 3845), "1h 04m")
    }
}
