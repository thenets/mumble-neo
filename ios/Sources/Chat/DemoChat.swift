// A conversation for screenshots of the chat (NEO_DEMO_CHAT=1 on FakeEngine):
// channel lines from several people with Markdown, a mention of you, a long
// message, one line of your own, and a direct message from Alice, so the
// transcript, the mention styling and the conversation chips all show.

import NeoKit

@MainActor
enum DemoChat {
    static func seed(_ model: AppModel, engine: FakeEngine) {
        let me = model.state.session ?? FakeEngine.selfSession
        let name = model.state.selfUser?.name ?? FakeScenario.name
        let channel = model.state.selfUser?.channel ?? 1
        let lines: [(SessionID, String)] = [
            (2, "Morning! Is everyone on for the **Friday** session?"),
            (3, "Yes, but I might be a few minutes late."),
            (3, "Starting the server now: `make dev` then join on port *8443*."),
            (2, "@\(name) can you share the notes from last week?"),
            (5, "Here is the plan for tonight, in order:\n- warm up in the Lobby\n- split into two teams in Gaming\n- regroup here at nine\n\nIf the voice cuts out, check that your microphone is not muted in the dock and that the transport says QUIC; a relay connection works too, only with a little more delay. Ask in the chat if anything looks off."),
        ]
        for (from, text) in lines {
            engine.inject(.text(TextMessage(actor: from, channels: [channel], message: text)))
        }
        model.sendChat("Sure, sending them in a minute.")
        engine.inject(.text(TextMessage(actor: 2, sessions: [me], message: "Thanks for joining tonight. Ping me if you need the *new* password.")))
    }
}
