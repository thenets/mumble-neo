import SwiftUI

@main
struct MumbleNeoWatchApp: App {
    @StateObject private var configuration = WatchConfigurationStore()
    @StateObject private var call = WatchCall()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            NavigationStack {
                if call.running {
                    Conversation(call: call)
                } else if let servers = configuration.snapshot?.servers, !servers.isEmpty {
                    List {
                        if !call.status.isEmpty { Text(call.status).foregroundStyle(.orange) }
                        ForEach(servers) { server in
                            NavigationLink {
                                JoinWatchServer(call: call, server: server)
                            } label: {
                                VStack(alignment: .leading) {
                                    Text(server.address)
                                    Text(server.displayName).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                    .navigationTitle("Servers")
                } else {
                    ContentUnavailableView("No servers", systemImage: "iphone.and.arrow.forward",
                        description: Text("Open Mumble Neo on your paired iPhone and save a server."))
                }
            }
            .onChange(of: phase) { _, phase in if phase != .active { call.talk(false) } }
            .task { configuration.start() }
            #if targetEnvironment(simulator)
            .task(id: configuration.snapshot) {
                guard let name = ProcessInfo.processInfo.environment["NEO_WATCH_TEST"],
                      let server = configuration.snapshot?.servers.first(where: { $0.displayName == name }),
                      server.address.hasPrefix("127.0.0.1:"), server.pinnedCertificate != nil else { return }
                await WatchSimulation.run(server)
            }
            #endif
        }
    }
}

private struct JoinWatchServer: View {
    @ObservedObject var call: WatchCall
    let server: WatchServerConfiguration
    @State private var password = ""
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView {
            VStack(spacing: 8) {
                Text(server.address).font(.headline)
                Text("Joining a linked account disconnects your other device.").font(.caption)
                Button("Join", systemImage: "phone.fill") { start(false) }.tint(.green)
                Button("Link via iPhone", systemImage: "iphone") { start(true) }
                SecureField("Server password", text: $password)
            }
        }.navigationTitle("Voice call")
    }

    private func start(_ linking: Bool) {
        dismiss()
        call.start(server, linking: linking, password: password)
        password = ""
    }
}

private struct Conversation: View {
    @ObservedObject var call: WatchCall
    @State private var choosing = false
    @GestureState private var held = false

    var body: some View {
        List {
            if !call.status.isEmpty { Text(call.status).font(.caption) }
            if let me = call.me {
                Button { choosing = true } label: {
                    Label(call.roster.channels[me.channel]?.name ?? "Channels", systemImage: "list.bullet.indent")
                }
                Text(call.transmitting ? "Talking" : "Hold to talk")
                    .font(.headline)
                    .frame(maxWidth: .infinity, minHeight: 62)
                    .background(call.transmitting ? Color.green : Color.blue, in: Capsule())
                    .contentShape(Capsule())
                    .gesture(DragGesture(minimumDistance: 0).updating($held) { _, state, _ in state = true })
                    .onChange(of: held) { _, down in call.talk(down) }
                    .onDisappear { call.talk(false) }
                    .disabled(me.muted || me.deaf || !call.audioActive)
                    .opacity(me.muted || me.deaf || !call.audioActive ? 0.4 : 1)
                HStack {
                    Button(me.muted ? "Unmute" : "Mute", systemImage: me.muted ? "mic.slash" : "mic", action: call.toggleMute)
                    Button(me.deaf ? "Listen" : "Deafen", systemImage: me.deaf ? "speaker.slash" : "speaker.wave.2", action: call.toggleDeaf)
                }.labelStyle(.iconOnly).buttonStyle(.bordered)
                ForEach(call.roster.users.values.filter { $0.channel == me.channel }.sorted { $0.name < $1.name }) { member in
                    let active = member.id == me.id ? call.transmitting : call.speaking.contains(member.id)
                    Label(member.name, systemImage: active ? "waveform" : member.muted ? "mic.slash" : "person")
                        .foregroundStyle(active ? Color.green : Color.primary)
                }
            }
            Button("Leave", systemImage: "phone.down.fill", role: .destructive, action: call.leave)
        }
        .navigationTitle("Voice")
        .sheet(isPresented: $choosing) {
            List(call.roster.tree) { channel in
                Button {
                    call.join(channel.id)
                    choosing = false
                } label: {
                    HStack {
                        Text(channel.name).padding(.leading, CGFloat(min(5, channel.depth)) * 6)
                        Spacer()
                        Text("\(call.roster.users.values.filter { $0.channel == channel.id }.count)")
                            .foregroundStyle(.secondary)
                    }
                }
            }.navigationTitle("Channels")
        }
    }
}
