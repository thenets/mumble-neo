import XCTest

final class PhoneJoinTests: XCTestCase {
    @MainActor
    func testPhonePublishesRoomsAndSeesWatchJoinAndLeave() throws {
        continueAfterFailure = false
        let env = ProcessInfo.processInfo.environment
        let name = try XCTUnwrap(env["NEO_WATCH_TEST_NAME"])
        let address = try XCTUnwrap(env["NEO_WATCH_TEST_ADDRESS"])
        let secret = try XCTUnwrap(env["NEO_WATCH_TEST_PASSWORD"])
        XCTAssertTrue(address.hasPrefix("127.0.0.1:"))
        let app = XCUIApplication()
        // Use the live phone engine, including WatchConnectivity and the
        // saved certificate, with synthetic input and silent output.
        app.launchEnvironment["NEO_TEST_TONE_HZ"] = "880"
        app.launchEnvironment["NEO_TEST_SILENT"] = "1"
        app.launchEnvironment["NEO_MIC_MODE"] = "ptt"
        app.launch()
        let server = app.textFields["join-address"]
        XCTAssertTrue(server.waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertEqual(server.value as? String, address)
        XCTAssertEqual(app.textFields["join-name"].value as? String, name)
        // Secure entry can trigger the system password generator mid-keystroke.
        // Use the visible field only for this disposable loopback credential.
        app.buttons["Show password"].tap()
        let password = app.textFields.matching(NSPredicate(format: "placeholderValue == 'Optional'")).firstMatch
        password.tap()
        password.typeText(secret)
        XCTAssertEqual(password.value as? String, secret)
        app.buttons["join-submit"].tap()
        let room = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "Watch test")).firstMatch
        XCTAssertTrue(room.waitForExistence(timeout: 20), app.debugDescription)
        room.tap()
        XCTAssertTrue(room.wait(for: \.isSelected, toEqual: true, timeout: 10))
        let watch = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", name + "-watch")).firstMatch
        XCTAssertTrue(watch.waitForExistence(timeout: 120), app.debugDescription)
        let speaking = app.buttons.containing(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS[c] 'talking'", name + "-watch")).firstMatch
        XCTAssertTrue(speaking.waitForExistence(timeout: 15), app.debugDescription)
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "Phone and watch in the same room"
        shot.lifetime = .keepAlways
        add(shot)
        XCTAssertTrue(speaking.waitForNonExistence(timeout: 10))
        XCTAssertTrue(watch.exists, "Watch should stop talking before leaving")
        let talk = app.buttons["dock-ptt"]
        XCTAssertTrue(talk.isHittable)
        talk.press(forDuration: 7)
        XCTAssertTrue(watch.waitForNonExistence(timeout: 45), app.debugDescription)
        XCTAssertTrue(room.isSelected)
        XCTAssertTrue(app.buttons["dock-mute"].exists)
    }
}
