import SwiftUI

@main
struct CommandoControlApp: App {
    @StateObject private var store = MacStore()

    var body: some Scene {
        WindowGroup {
            MacsView()
                .environmentObject(store)
                .preferredColorScheme(.dark)
        }
    }
}
