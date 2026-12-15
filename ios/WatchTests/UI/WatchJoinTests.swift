import XCTest

final class WatchJoinTests: XCTestCase {
    @MainActor
    func testPasswordRetryAndChannelSelection() throws {
        continueAfterFailure = false
        let secret = try XCTUnwrap(ProcessInfo.processInfo.environment["NEO_WATCH_TEST_PASSWORD"])
        let app = XCUIApplication()
        app.launchEnvironment["NEO_WATCH_UI_TEST"] = "1"
        app.launch()
        let server = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "127.0.0.1:")).firstMatch
        XCTAssertTrue(server.waitForExistence(timeout: 15), app.debugDescription)
        server.tap()
        let password = app.secureTextFields.firstMatch
        XCTAssertTrue(password.waitForExistence(timeout: 5), app.debugDescription)
        let join = app.buttons["Join"]
        if !join.isHittable { app.swipeUp() }
        join.tap()
        let rejected = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "incorrect server password")).firstMatch
        XCTAssertTrue(rejected.waitForExistence(timeout: 15), app.debugDescription)
        keepScreenshot("Password rejected", app)
        server.tap()
        password.tap()
        let confirm = app.buttons.matching(NSPredicate(format: "label IN %@", ["OK", "Done"])).firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), app.debugDescription)
        app.typeText(secret)
        confirm.tap()
        if !join.isHittable { app.swipeUp() }
        join.tap()
        let room = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "Watch test")).firstMatch
        XCTAssertTrue(room.waitForExistence(timeout: 15), app.debugDescription)
        // The watchOS sheet is accessible before the presentation blur fades.
        Thread.sleep(forTimeInterval: 0.7)
        keepScreenshot("Channel picker", app)
        room.tap()
        XCTAssertTrue(app.staticTexts["Hold to talk"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(room.waitForExistence(timeout: 5), app.debugDescription)
        keepScreenshot("Joined channel", app)
        app.staticTexts["Hold to talk"].press(forDuration: 0.5)
        XCTAssertTrue(app.staticTexts["Hold to talk"].waitForExistence(timeout: 5))
        room.tap()
        let root = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "Root")).firstMatch
        XCTAssertTrue(root.waitForExistence(timeout: 5), app.debugDescription)
        root.tap()
        XCTAssertTrue(app.staticTexts["Hold to talk"].waitForExistence(timeout: 5))
        XCTAssertTrue(root.waitForExistence(timeout: 5), app.debugDescription)
        app.swipeUp()
        app.buttons["Leave"].tap()
        XCTAssertTrue(server.waitForExistence(timeout: 5))
    }

    @MainActor
    private func keepScreenshot(_ name: String, _ app: XCUIApplication) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
