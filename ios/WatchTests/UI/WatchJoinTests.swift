import XCTest

final class WatchJoinTests: XCTestCase {
    @MainActor
    func testPasswordRetryAndChannelSelection() throws {
        continueAfterFailure = false
        let secret = try XCTUnwrap(ProcessInfo.processInfo.environment["NEO_WATCH_TEST_PASSWORD"])
        let app = XCUIApplication()
        app.launchEnvironment["NEO_WATCH_UI_TEST"] = "1"
        app.launch()
        if let phoneName = ProcessInfo.processInfo.environment["NEO_WATCH_TEST_NAME"] {
            try joinAlongsidePhone(app, name: phoneName, password: secret)
            return
        }
        let address = try XCTUnwrap(ProcessInfo.processInfo.environment["NEO_WATCH_TEST_ADDRESS"])
        let server = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", address)).firstMatch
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
        enterPassword(secret, in: app)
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
    private func enterPassword(_ secret: String, in app: XCUIApplication) {
        let password = app.secureTextFields.firstMatch
        password.tap()
        let confirm = app.buttons.matching(NSPredicate(format: "label IN %@", ["OK", "Done"])).firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), app.debugDescription)
        app.typeText(secret)
        confirm.tap()
    }

    @MainActor
    private func joinAlongsidePhone(_ app: XCUIApplication, name: String, password: String) throws {
        // The previous phone snapshot can arrive before the new session
        // finishes syncing. Match both the room list and this run's identity.
        let server = app.buttons.matching(NSPredicate(
            format: "identifier == 'watch-server-with-channels' AND label CONTAINS %@", name
        )).firstMatch
        XCTAssertTrue(server.waitForExistence(timeout: 60), app.debugDescription)
        server.tap()
        let choose = app.buttons["Choose channel"]
        XCTAssertTrue(choose.waitForExistence(timeout: 5), app.debugDescription)
        choose.tap()
        let room = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "Watch test")).firstMatch
        XCTAssertTrue(room.waitForExistence(timeout: 5), app.debugDescription)
        Thread.sleep(forTimeInterval: 0.7)
        keepScreenshot("Channels from iPhone before Join", app)
        room.tap()
        XCTAssertTrue(app.secureTextFields.firstMatch.waitForExistence(timeout: 5))
        enterPassword(password, in: app)
        let join = app.buttons["Join"]
        if !join.isHittable { app.swipeUp() }
        join.tap()
        let talk = app.staticTexts["Hold to talk"]
        XCTAssertTrue(talk.waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertTrue(room.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(room.label.contains("Change channel"), room.label)
        keepScreenshot("Watch joined the selected room", app)
        talk.press(forDuration: 4)
        XCTAssertTrue(talk.waitForExistence(timeout: 5))
        app.swipeUp()
        let phone = app.staticTexts[name]
        XCTAssertTrue(phone.waitForExistence(timeout: 10), app.debugDescription)
        let speaking = app.staticTexts.matching(NSPredicate(format: "label == %@ AND value == 'Speaking'", name)).firstMatch
        XCTAssertTrue(speaking.waitForExistence(timeout: 15), app.debugDescription)
        keepScreenshot("Phone speaking in the Watch roster", app)
        XCTAssertTrue(speaking.waitForNonExistence(timeout: 12))
        XCTAssertTrue(phone.exists, "Phone should stop talking before the watch leaves")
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
