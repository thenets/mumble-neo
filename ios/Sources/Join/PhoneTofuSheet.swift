// Trust on first use, as a phone sheet: the server's certificate is
// self-signed, so show its fingerprint and ask. The wording and the
// decisions are macOS's TofuSheet (JoinView.swift): Trust and Connect pins
// it (AppModel.trustCertificate); a changed certificate has no one-click
// trust, only Forget the Old Certificate (forgetCertificate), then join again.

import NeoKit
import SwiftUI

struct PhoneTofuSheet: View {
    let cert: UntrustedCert
    @Environment(AppModel.self) private var model

    var body: some View {
        let changed = cert.changedFrom != nil
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HStack(spacing: 12) {
                        Image(systemName: changed ? "exclamationmark.octagon.fill" : "lock.trianglebadge.exclamationmark.fill")
                            .font(.system(size: 34))
                            .foregroundStyle(changed ? Neo.danger : Neo.warn)
                            .accessibilityHidden(true)
                        Text(changed ? "The Certificate Changed" : "Unverified Certificate")
                            .font(.title2.weight(.bold))
                    }
                    if let old = cert.changedFrom {
                        Text("\(cert.address) presented a different certificate from the one you trusted. Someone may be intercepting the connection, or the server's certificate was replaced. If the administrator confirms the new one, forget the old one, then join again to check the new one.")
                        fingerprint("Trusted", old)
                    } else {
                        Text("\(cert.address) uses a certificate that no certificate authority vouches for. That is normal for a mumble-neo server with its own self-signed certificate.")
                    }
                    fingerprint(changed ? "Presented now" : "SHA-256 fingerprint", cert.fingerprint)
                    if !changed {
                        Text("If it matches the one the server's administrator gave you, trust it. The app remembers it for this server and refuses to connect if it ever changes.")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .padding(20)
            }
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 8) {
                    if changed {
                        Button(role: .destructive) {
                            model.forgetCertificate()
                        } label: {
                            Text("Forget the Old Certificate").font(.headline).frame(maxWidth: .infinity, minHeight: 50)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Neo.danger)
                    } else {
                        Button {
                            model.trustCertificate()
                        } label: {
                            Text("Trust and Connect").font(.headline).frame(maxWidth: .infinity, minHeight: 50)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Neo.accent)
                        .accessibilityIdentifier("tofu-trust")
                    }
                    Button("Cancel") { model.declineCertificate() }
                        .frame(maxWidth: .infinity, minHeight: 44)
                }
                .buttonBorderShape(.capsule)
                .padding(.horizontal, 20)
                .padding(.bottom, 8)
                .background(.bar)
            }
            .navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.large])
        .interactiveDismissDisabled(false)
    }

    func fingerprint(_ label: String, _ fp: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).font(.caption.weight(.semibold)).foregroundStyle(.secondary).textCase(.uppercase)
            Text(fp)
                .font(.system(.callout, design: .monospaced))
                .textSelection(.enabled)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .accessibilityLabel("\(label): \(fp)")
        }
    }
}
