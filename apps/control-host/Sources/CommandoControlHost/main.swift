import AppKit

private func fail(_ message: String, _ status: Int32) -> Never {
    Log.note(message)
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(status)
}

// A copy of this program that `PermissionMonitor` runs to see what a fresh process is allowed.
if CommandLine.arguments.contains(PermissionMonitor.checkFlag) {
    exit(CGPreflightScreenCaptureAccess() ? 0 : 1)
}

private let arguments: Arguments
do {
    let given = try Arguments.parse(Array(CommandLine.arguments.dropFirst()))
    // Without a daemon to talk to there is nothing to do, unless an earlier launch named one.
    let isComplete = !given.options.tokenFile.isEmpty || given.loopbackPort != nil
    guard let usable = isComplete ? given : Arguments.remembered() else { fail("Usage: --port <port> --token-file <path>", 64) }
    #if !DEVELOPMENT
    try usable.requireDaemonToken()
    #endif
    arguments = usable
    if isComplete { arguments.remember() }
} catch {
    fail((error as? Arguments.Invalid)?.message ?? "\(error)", 64)
}

Log.printsToo = arguments.printsStats

// Another helper already serves this daemon, which is all the daemon wanted.
guard let lock = InstanceLock(port: arguments.options.port) else { exit(0) }

MainActor.assumeIsolated {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = HostApp(arguments: arguments, lock: lock)
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
}
