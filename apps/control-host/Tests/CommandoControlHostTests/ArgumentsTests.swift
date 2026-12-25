import XCTest
@testable import CommandoControlHost

final class ArgumentsTests: XCTestCase {
    func testDaemonLaunch() throws {
        let parsed = try Arguments.parse(["--port", "4410", "--token-file", "/tmp/token"])
        XCTAssertEqual(parsed, Arguments(options: HostOptions(port: 4410, tokenFile: "/tmp/token")))
        XCTAssertFalse(parsed.options.isSandboxed)
    }

    func testSandboxAndUnknownArguments() throws {
        let parsed = try Arguments.parse(["-psn_0_123", "--sandbox", "12,34", "--future", "x", "--stats"])
        XCTAssertEqual(parsed.options.sandboxPIDs, [12, 34])
        XCTAssertTrue(parsed.printsStats)
    }

    func testRejectsBadValues() {
        for bad in [["--port"], ["--port", "zero"], ["--port", "70000"], ["--token-file", "--port"], ["--sandbox", "abc"], ["--sandbox", "12,x"], ["--sandbox", ","]] {
            XCTAssertThrowsError(try Arguments.parse(bad), "\(bad)")
        }
    }

    func testLoopbackIsOnlyForSandboxes() throws {
        XCTAssertThrowsError(try Arguments.parse(["--loopback", "4501"]))
        let parsed = try Arguments.parse(["--loopback", "4501", "--sandbox", "12"])
        XCTAssertEqual(parsed.loopbackPort, 4501)
        XCTAssertEqual(parsed.options.port, 4501)
    }

    /// The installed app checks this before it does anything; development builds serve any daemon.
    func testKnowsTheDaemonsTokenFile() throws {
        XCTAssertEqual(Arguments.daemonTokenFile, NSHomeDirectory() + "/.commando/agent-hook-token")
        XCTAssertNoThrow(try Arguments.parse(["--token-file", Arguments.daemonTokenFile]).requireDaemonToken())
        for other in ["", "/tmp/token", Arguments.daemonTokenFile + "2", "/tmp/../" + Arguments.daemonTokenFile] {
            XCTAssertThrowsError(try Arguments(options: HostOptions(tokenFile: other)).requireDaemonToken(), other)
        }
    }

    func testRemembersOnlyRealLaunches() throws {
        let name = "control-host-tests-\(getpid())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        XCTAssertNil(Arguments.remembered(in: defaults))
        try Arguments.parse(["--port", "4410", "--token-file", "/t", "--sandbox", "1"]).remember(in: defaults)
        XCTAssertNil(Arguments.remembered(in: defaults))
        let real = try Arguments.parse(["--port", "4410", "--token-file", "/t"])
        real.remember(in: defaults)
        XCTAssertEqual(Arguments.remembered(in: defaults), real)
    }

    func testOneInstancePerPort() throws {
        let port = 60_000 + Int(getpid() % 5000)
        defer { try? FileManager.default.removeItem(at: HostFiles.url(".lock", port: port)) }
        var first = InstanceLock(port: port, patience: 0)
        XCTAssertNotNil(first)
        XCTAssertNil(InstanceLock(port: port, patience: 0))
        first = nil
        XCTAssertNotNil(InstanceLock(port: port, patience: 0))
    }
}
