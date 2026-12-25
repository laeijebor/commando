import SwiftUI
import UIKit

/// Adds a Mac by its pairing QR code, or by address and code or token.
struct AddMacView: View {
    @EnvironmentObject private var store: MacStore
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var secret = ""
    @State private var scanning = false
    @State private var busy = false
    @State private var failure: String?

    private let client = PairingClient()

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Button { scanning = true } label: { Label("Scan the code on the Mac", systemImage: "qrcode.viewfinder") }
                } footer: {
                    Text("On the Mac, open Commando and choose Pair a phone.")
                }
                Section {
                    TextField("Address, or a commando:// link", text: $address)
                        .keyboardType(.URL)
                    if PairingLink(address) == nil {
                        SecureField("Pairing code or access token", text: $secret)
                    }
                    Button("Add", action: addTyped)
                        .disabled(address.isEmpty || (secret.isEmpty && PairingLink(address) == nil))
                } header: {
                    Text("Or type it")
                } footer: {
                    Text("For example studio.tail-1a2b.ts.net or 100.64.0.7:4310.")
                }
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                if let failure {
                    Label(failure, systemImage: "exclamationmark.triangle").foregroundStyle(.red)
                }
            }
            .disabled(busy)
            .overlay { if busy { ProgressView().controlSize(.large) } }
            .navigationTitle("Add a Mac")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .fullScreenCover(isPresented: $scanning) {
                QRScannerView { link in
                    scanning = false
                    add { try await client.pair(link, deviceName: UIDevice.current.name) }
                }
            }
        }
    }

    private func addTyped() {
        if let link = PairingLink(address) {
            add { try await client.pair(link, deviceName: UIDevice.current.name) }
        } else if let origin = daemonOrigin(address) {
            let secret = secret.trimmingCharacters(in: .whitespacesAndNewlines)
            add { try await client.add(address: origin, secret: secret, deviceName: UIDevice.current.name) }
        } else {
            failure = "That address is not valid."
        }
    }

    private func add(_ claim: @escaping () async throws -> Mac) {
        busy = true
        failure = nil
        Task {
            defer { busy = false }
            do {
                try store.add(await claim())
                dismiss()
            } catch {
                failure = error.localizedDescription
            }
        }
    }
}
