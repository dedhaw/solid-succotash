import XCTest

/// What only a real iOS can show: the on-screen keyboard, the Keychain,
/// pairing links, plain HTTP, and coming back from the background. Everything
/// else is in ../e2e, which is quicker. Run with `make test-sim`.
///
/// One story, in order: each test goes on from where the one before left the app.
final class PhoneTests: XCTestCase {
    private let app = XCUIApplication(bundleIdentifier: "app.workspace.mobile")
    private let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")

    private func setting(_ name: String) -> String {
        ProcessInfo.processInfo.environment[name] ?? ""
    }
    private var daemon: String { setting("DAEMON_URL") }
    private var repo: String { setting("REPO_NAME") }

    private static var broken = false

    override func setUpWithError() throws {
        continueAfterFailure = false
        try XCTSkipIf(Self.broken, "a test before this one failed")
        XCUIDevice.shared.orientation = .portrait
    }

    override func tearDown() {
        if let run = testRun, run.totalFailureCount > 0 { Self.broken = true }
        let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        picture.name = name.filter { $0.isLetter || $0.isNumber }
        picture.lifetime = .keepAlways
        add(picture)
    }

    // MARK: helpers

    private var message: XCUIElement { app.webViews.textViews["Message"] }

    private func see(_ element: XCUIElement, _ what: String, timeout: TimeInterval = 20) {
        XCTAssertTrue(element.waitForExistence(timeout: timeout), "\(what)\n\(app.debugDescription)")
    }

    private func text(_ words: String) -> XCUIElement {
        app.webViews.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
    }

    private func gone(_ element: XCUIElement, _ what: String) {
        XCTAssertTrue(element.waitForNonExistence(timeout: 20), what)
    }

    /// Taps a field, which may lie below the keyboard: then it scrolls there, as a person does.
    private func tapField(_ field: XCUIElement) {
        let keyboard = app.keyboards.firstMatch
        for _ in 0..<5 where keyboard.exists && field.frame.maxY > keyboard.frame.minY - 60 {
            let above = app.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.45))
            above.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.2)))
        }
        field.tap()
    }

    /// Calls the daemon as another device would.
    private func call(_ method: String, _ path: String, _ body: [String: Any]? = nil) throws -> Any? {
        var request = URLRequest(url: URL(string: daemon + path)!)
        request.httpMethod = method
        request.setValue("Bearer \(setting("DAEMON_TOKEN"))", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let body { request.httpBody = try JSONSerialization.data(withJSONObject: body) }
        let answered = expectation(description: "\(method) \(path)")
        var result: (Data?, Int) = (nil, 0)
        URLSession.shared.dataTask(with: request) { data, response, _ in
            result = (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
            answered.fulfill()
        }.resume()
        wait(for: [answered], timeout: 20)
        XCTAssertTrue((200..<300).contains(result.1), "\(method) \(path): \(result.1)")
        return try? JSONSerialization.jsonObject(with: result.0 ?? Data())
    }

    /// A file the terminal's command leaves in the repository.
    private func expectFile(_ name: String, _ words: String) {
        let file = setting("REPO_PATH") + "/" + name
        let there = NSPredicate { _, _ in (try? String(contentsOfFile: file, encoding: .utf8)) == words }
        wait(for: [expectation(for: there, evaluatedWith: nil)], timeout: 20)
    }

    private func send(_ words: String) {
        see(message, "the message box")
        message.tap()
        message.typeText(words)
        app.webViews.buttons["Send"].tap()
    }

    // MARK: the story

    func test1ConnectsByAddressAndToken() {
        app.launch()
        // A simulator has the Mac's loopback: a daemon of the developer's own may
        // answer at the usual address, and then the phone asks for that one's token.
        let asks = app.webViews.staticTexts.matching(
            NSPredicate(format: "label IN %@", ["Connect to your machine", "This daemon needs its token"])).firstMatch
        see(asks, "a new phone asks for a machine")
        let address = app.webViews.textFields.firstMatch
        tapField(address)
        let there = (address.value as? String).flatMap { $0 == address.placeholderValue ? nil : $0 } ?? ""
        // Behind what is there.
        address.coordinate(withNormalizedOffset: .init(dx: 0.97, dy: 0.5)).tap()
        address.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: there.count))
        address.typeText(daemon)
        let token = app.webViews.secureTextFields.firstMatch
        tapField(token)
        token.typeText(setting("DAEMON_TOKEN"))
        app.webViews.buttons["Connect"].tap()
        gone(asks, "the daemon is reached over plain http")
        let open = app.webViews.buttons.containing(NSPredicate(format: "label CONTAINS %@", repo)).firstMatch
        see(open, "the start screen has the repository that is open on the computer")
        XCTAssertFalse(text("teapot").exists, "and not the one that is closed there")
        XCTAssertFalse(app.webViews.buttons["Open a repository"].exists, "a phone opens none itself")
        open.tap()
        see(message, "the repository opens on its agent")
    }

    func test2StaysConnectedAfterAnotherLaunch() {
        app.terminate()
        app.launch()
        see(message, "the token came back from the Keychain")
        XCTAssertFalse(app.webViews.staticTexts["This daemon needs its token"].exists)
    }

    func test3TheKeyboardLeavesTheMessageBoxInView() {
        app.activate()
        see(message, "the message box")
        message.tap()
        let keyboard = app.keyboards.firstMatch
        see(keyboard, "the on-screen keyboard")
        message.typeText("hello from the phone")
        let sendButton = app.webViews.buttons["Send"]
        XCTAssertLessThanOrEqual(message.frame.maxY, keyboard.frame.minY)
        XCTAssertLessThanOrEqual(sendButton.frame.maxY, keyboard.frame.minY)
        XCTAssertGreaterThanOrEqual(app.webViews.buttons["Sidebar"].frame.minY, 0, "the top bar stays")
        sendButton.tap()
        see(text("Noted: hello from the phone"), "the agent's answer")
    }

    func test4CatchesUpAfterTheBackground() throws {
        app.activate()
        send("please run echo kettle")
        see(app.webViews.buttons["Allow"].firstMatch, "the agent asks")
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10)
            || app.wait(for: .runningBackgroundSuspended, timeout: 10))
        // Someone answers it on the computer meanwhile.
        let chats = try XCTUnwrap(call("GET", "/api/agents/chats") as? [[String: Any]])
        let id = try XCTUnwrap(chats.first?["id"] as? String)
        _ = try call("POST", "/api/agents/chats/\(id)/interrupt")
        _ = try call("POST", "/api/agents/chats/\(id)/messages", ["text": "sent from the computer"])
        app.activate()
        see(text("Noted: sent from the computer"), "what happened meanwhile")
        XCTAssertFalse(app.webViews.buttons["Allow"].firstMatch.exists, "the request is over")
    }

    func test5APairingLinkAsksFirst() throws {
        let made = try XCTUnwrap(call("POST", "/api/pair") as? [String: Any])
        let code = try XCTUnwrap(made["code"] as? String)
        var link = URLComponents(string: "workspace://pair")!
        link.queryItems = [.init(name: "url", value: daemon), .init(name: "code", value: code)]
        XCUIDevice.shared.system.open(link.url!)
        let allow = springboard.buttons["Open"]
        if allow.waitForExistence(timeout: 5) { allow.tap() }
        see(app.webViews.staticTexts["Connect to this machine?"], "the phone asks before it connects")
        see(text(daemon), "and says which machine")
        app.webViews.buttons["Connect"].firstMatch.tap()
        gone(app.webViews.staticTexts["Connect to this machine?"], "the code is accepted")
        see(message, "and the work is still there")
    }

    func test6aTheTerminalRunsACommand() {
        app.activate()
        app.webViews.buttons["Sidebar"].tap()
        let add = app.webViews.buttons.containing(NSPredicate(format: "label CONTAINS[c] 'new terminal'")).firstMatch
        see(add, "a new terminal is offered")
        add.tap()
        let input = app.webViews.textViews["Terminal input"]
        see(input, "the terminal")
        app.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.3)).tap()
        see(app.keyboards.firstMatch, "the on-screen keyboard")
        // A simulator's programs see the Mac's files: the command leaves one behind.
        input.typeText("echo $((40 + 2))-kettles > seen.txt\n")
        expectFile("seen.txt", "42-kettles\n")
        input.typeText("echo $((20 + 3))-spoons\n")
        see(text("23-spoons"), "VoiceOver can read what it printed")

        // Backspace has to repeat while it is held: 14 letters in far fewer presses.
        input.typeText("zzzzzzzzzzzzzz")
        see(text("zzzzzzzzzzzzzz"), "the letters")
        app.keyboards.keys["delete"].press(forDuration: 3)
        input.typeText("echo clean > held.txt\n")
        expectFile("held.txt", "clean\n")
    }

    func test6bTheTerminalPastes() throws {
        app.activate()
        let input = app.webViews.textViews["Terminal input"]
        see(input, "the terminal")
        UIPasteboard.general.string = "echo pasted > pasted.txt"
        // iOS puts its own "Paste" above the button, as the text is another app's.
        // The page waits for the answer, and XCUITest for the page: so the tap goes
        // to where it is, and through the home screen's process.
        let paste = app.webViews.buttons["Paste"]
        let bubble = springboard.coordinate(withNormalizedOffset: .zero)
            .withOffset(.init(dx: paste.frame.midX - 5, dy: paste.frame.midY - 40))
        paste.tap()
        Thread.sleep(forTimeInterval: 1)
        let before = Date()
        bubble.tap()
        // XCUITest may wait for the page all the same, and by then the bubble is gone.
        try XCTSkipIf(Date().timeIntervalSince(before) > 30, "XCUITest could not tap iOS's Paste in time")
        see(text("echo pasted"), "what was pasted")
        input.typeText("\n")
        expectFile("pasted.txt", "pasted\n")
    }

    func test7ReviewsWhatChanged() {
        app.activate()
        // What the terminal's commands left behind.
        let review = app.webViews.buttons.containing(NSPredicate(format: "label BEGINSWITH 'Review changes'")).firstMatch
        see(review, "the button in the top bar")
        review.tap()
        see(app.webViews.buttons["seen.txt"].firstMatch, "the changed file")
        see(text("42-kettles"), "and what is in it")
        XCTAssertFalse(app.webViews.buttons["Open file seen.txt"].exists, "to read, not to edit")
    }

    func test8ALinkOpensInSafari() {
        app.activate()
        app.webViews.buttons["Sidebar"].tap()
        let chat = app.webViews.buttons.containing(NSPredicate(format: "label CONTAINS 'hello from the phone'")).firstMatch
        see(chat, "the agent in the drawer")
        chat.tap()
        send("see \(daemon)/health")
        let link = app.webViews.links.containing(NSPredicate(format: "label CONTAINS '/health'")).firstMatch
        see(link, "the link in the answer")
        link.tap()
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        XCTAssertTrue(safari.wait(for: .runningForeground, timeout: 20), "Safari opens it")
    }

    func test9TurnsOnItsSide() {
        app.activate()
        XCUIDevice.shared.orientation = .landscapeLeft
        let sidebar = app.webViews.buttons["Sidebar"]
        see(sidebar, "the top bar")
        XCTAssertGreaterThan(app.frame.width, app.frame.height)
        XCTAssertTrue(sidebar.isHittable)
    }
}
