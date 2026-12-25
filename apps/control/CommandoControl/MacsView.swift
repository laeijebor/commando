import CommandoControlKit
import SwiftUI

struct MacsView: View {
    @EnvironmentObject private var store: MacStore
    @State private var adding = false
    @State private var failure: String?

    var body: some View {
        NavigationStack {
            List {
                ForEach(store.macs) { mac in
                    Button { ControlPresenter.connect(to: mac) } label: { MacRow(mac: mac) }
                        .buttonStyle(.plain)
                }
                .onDelete { offsets in
                    do { try store.remove(at: offsets) } catch { failure = error.localizedDescription }
                }
            }
            .overlay { if store.macs.isEmpty { empty } }
            .navigationTitle("Macs")
            .toolbar {
                Button { adding = true } label: { Label("Add a Mac", systemImage: "plus") }
            }
            .sheet(isPresented: $adding) { AddMacView() }
            .alert("Could not remove the Mac", isPresented: .constant(failure != nil)) {
                Button("OK") { failure = nil }
            } message: {
                Text(failure ?? "")
            }
        }
        #if DEBUG
        .task {
            if let endpoint = LaunchOptions.endpoint {
                ControlPresenter.connect(to: endpoint, name: endpoint.baseURL.host ?? "Mac")
            }
        }
        #endif
    }

    private var empty: some View {
        VStack(spacing: 12) {
            Image(systemName: "macbook.and.iphone").font(.system(size: 44)).foregroundStyle(.tint)
            Text("Control your Mac from here").font(.title2.bold())
            Text("On the Mac, open Commando and choose Pair a phone. Then scan its code.")
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button("Add a Mac") { adding = true }
                .buttonStyle(.borderedProminent)
                .foregroundStyle(.black)
                .padding(.top, 8)
        }
        .frame(maxWidth: 360)
        .padding()
    }
}

private struct MacRow: View {
    let mac: Mac

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: "desktopcomputer").font(.title2).foregroundStyle(.tint)
            VStack(alignment: .leading, spacing: 2) {
                Text(mac.name).font(.headline).foregroundStyle(.primary)
                Text(mac.baseURL.host ?? "").font(.subheadline).foregroundStyle(.secondary)
            }
            Spacer()
            Text("Connect").font(.subheadline.weight(.semibold)).foregroundStyle(.tint)
        }
        .padding(.vertical, 6)
        .contentShape(Rectangle())
    }
}
