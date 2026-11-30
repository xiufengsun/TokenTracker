import Foundation
import Combine

/// Opt-in macOS preference: trust eligible Keychain CAs in the bundled Node
/// process via NODE_USE_SYSTEM_CA. Off by default (`UserDefaults.bool`).
/// An argv flag such as --use-system-ca would break stale-listener
/// ownership checks and is dropped when serve relaunches for a proxy.
enum SystemCATrustPreference {
    static let defaultsKey = "UseSystemCACertificates"

    static func isEnabled(_ defaults: UserDefaults = .standard) -> Bool {
        defaults.bool(forKey: defaultsKey)
    }

    static func setEnabled(_ enabled: Bool, defaults: UserDefaults = .standard) {
        defaults.set(enabled, forKey: defaultsKey)
    }
}

@MainActor
final class ServerManager: ObservableObject {

    enum Status: Equatable {
        case idle
        case starting
        case running
        case failed(String)
    }

    @Published var status: Status = .idle

    var isServerRunning: Bool { status == .running }

    private var serverProcess: Process?
    private var healthCheckTask: Task<Void, Never>?
    private var launchKind: LaunchKind?
    private var systemCARestartGeneration = 0
    private var systemCARestartRunning = false

    private enum LaunchKind {
        case embedded
        case fallback
        case external
    }

    // MARK: - Lifecycle

    /// Ensure a healthy server is available. Safe to call repeatedly (launch,
    /// wake, retry): when our own child process is alive and the server answers
    /// health checks, this is a no-op — it never tears down a healthy server.
    func ensureServerRunning() async {
        guard !NativeQAProfile.isQABuild else { fatalError("Native QA cannot launch or replace a server") }
        if let process = serverProcess, process.isRunning,
           await APIClient.shared.checkServerHealth() {
            status = .running
            return
        }
        // A system-CA restart may have adopted a standalone CLI. Revalidate it
        // on wake instead of running stale-server cleanup against that process.
        if launchKind == .external, await APIClient.shared.isHealthyTokenTrackerServer() {
            status = .running
            return
        }

        status = .starting

        // Try embedded server first
        if let embedded = findEmbeddedServer() {
            // Replace a stale TokenTracker server, never an unknown listener.
            await killExistingServerOnPort(nodePath: embedded.nodePath, entryPath: embedded.entryPath)
            launchServer(nodePath: embedded.nodePath, entryPath: embedded.entryPath)
        } else if await APIClient.shared.checkServerHealth() {
            // No embedded server, but an external one is already running — reuse it
            status = .running
            startHealthCheckLoop(ownership: .externalProcess)
            return
        } else if let binaryPath = findTokenTrackerBinary() {
            // Fall back to system-installed CLI
            launchServer(at: binaryPath)
        } else {
            status = .failed(Strings.serverNotAvailableMessage)
            return
        }

        // Poll until server responds (up to 15 seconds) with exponential backoff
        let started = await waitForServer(timeout: 15)
        if started {
            status = .running
            startHealthCheckLoop(ownership: .ownedProcess)
        } else {
            status = .failed(Strings.serverNotResponding(port: Constants.serverPort))
        }
    }

    /// Gracefully stop the server process when app quits.
    func stopServer() {
        healthCheckTask?.cancel()
        healthCheckTask = nil

        if let process = serverProcess, process.isRunning {
            process.terminate()
            serverProcess = nil
        }
        launchKind = nil
    }

    /// Restart only an app-owned embedded Node server so a system-CA
    /// preference change can take effect. Leaves a system-CLI fallback or
    /// an external listener alone, because this setting does not apply to them.
    /// Unlike retry(), this path never evicts another TokenTracker listener.
    func restartEmbeddedServerForSystemCATrustChange() async -> Bool {
        systemCARestartGeneration += 1
        let generation = systemCARestartGeneration
        while systemCARestartRunning {
            if generation != systemCARestartGeneration { return isServerRunning }
            try? await Task.sleep(nanoseconds: 50 * 1_000_000)
        }
        if generation != systemCARestartGeneration { return isServerRunning }
        systemCARestartRunning = true
        defer { systemCARestartRunning = false }

        // Require a still-live embedded child. A crashed process can leave
        // launchKind == .embedded while a standalone CLI has taken the port.
        guard let embedded = findEmbeddedServer(),
              launchKind == .embedded,
              let process = serverProcess,
              process.isRunning else { return false }

        let ownedPid = process.processIdentifier
        // Snapshot before SIGTERM: a proxy child may be reparented after the
        // parent exits, so later ppid walks would no longer reach ownedPid.
        let ownedListeners = Set(
            listeningLoopbackPids(on: Constants.serverPort).filter { isProcess($0, ownedBy: ownedPid) } + [ownedPid]
        )
        healthCheckTask?.cancel()
        healthCheckTask = nil
        process.terminate()
        await waitForProcessToExit(process, timeout: 5)
        if process.isRunning {
            kill(ownedPid, SIGKILL)
            await waitForProcessToExit(process, timeout: 1)
        }
        if serverProcess === process {
            serverProcess = nil
            launchKind = nil
        }

        // Stop only the listeners we already owned; never a standalone CLI
        // that bound the port while the old server was draining.
        await terminateRecordedListeners(ownedListeners, on: Constants.serverPort)
        if listeningLoopbackPids(on: Constants.serverPort).contains(where: { ownedListeners.contains($0) }) {
            // SIGTERM was not enough; do not keep serving with the old CA setting.
            for pid in listeningLoopbackPids(on: Constants.serverPort) where ownedListeners.contains(pid) {
                kill(pid, SIGKILL)
            }
            await waitForRecordedListenersToExit(ownedListeners, on: Constants.serverPort, timeout: 1)
        }
        if listeningLoopbackPids(on: Constants.serverPort).contains(where: { ownedListeners.contains($0) }) {
            status = .failed(Strings.serverNotResponding(port: Constants.serverPort))
            return false
        }

        // Do not preflight lsof across all interfaces: a LAN-only listener
        // can coexist with 127.0.0.1. Let the loopback --no-replace bind decide.
        status = .starting
        launchServer(nodePath: embedded.nodePath, entryPath: embedded.entryPath, replaceExisting: false)
        let launchedPid = serverProcess?.processIdentifier
        let healthy = await waitForHealthyTokenTracker(timeout: 15)
        let listenerIsOurs = launchedPid.map { owned in
            serverProcess?.isRunning == true
                && listeningLoopbackPids(on: Constants.serverPort).contains(where: { isProcess($0, ownedBy: owned) })
        } ?? false
        guard generation == systemCARestartGeneration else { return isServerRunning }
        if healthy, listenerIsOurs {
            status = .running
            startHealthCheckLoop(ownership: .ownedProcess)
            return true
        }
        if await attachToExternalTokenTrackerIfHealthy() {
            return true
        }
        status = .failed(Strings.serverNotResponding(port: Constants.serverPort))
        return false
    }

    private func attachToExternalTokenTrackerIfHealthy() async -> Bool {
        guard await APIClient.shared.isHealthyTokenTrackerServer() else { return false }
        if let process = serverProcess {
            // Detach first so the losing replacement's exit cannot clear
            // launchKind or mark the adopted server failed.
            serverProcess = nil
            if process.isRunning { process.terminate() }
        }
        launchKind = .external
        status = .running
        startHealthCheckLoop(ownership: .externalProcess)
        return true
    }

    private func waitForHealthyTokenTracker(timeout: TimeInterval) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if await APIClient.shared.isHealthyTokenTrackerServer() { return true }
            try? await Task.sleep(nanoseconds: 200 * 1_000_000)
        }
        return false
    }

    private func waitForProcessToExit(_ process: Process, timeout: TimeInterval) async {
        let deadline = Date().addingTimeInterval(timeout)
        while process.isRunning, Date() < deadline {
            try? await Task.sleep(nanoseconds: 50 * 1_000_000)
        }
    }

    /// SIGTERM leftover children of the app-owned server that still listen
    /// on the dashboard port. Unrelated TokenTracker processes are ignored.
    private func terminateRecordedListeners(_ ownedPids: Set<Int32>, on port: Int) async {
        var signalled = false
        for pid in listeningLoopbackPids(on: port) where ownedPids.contains(pid) {
            if kill(pid, SIGTERM) == 0 { signalled = true }
        }
        if signalled {
            await waitForRecordedListenersToExit(ownedPids, on: port, timeout: 3)
        }
    }

    private func waitForRecordedListenersToExit(_ ownedPids: Set<Int32>, on port: Int, timeout: TimeInterval) async {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline, listeningLoopbackPids(on: port).contains(where: { ownedPids.contains($0) }) {
            try? await Task.sleep(nanoseconds: 50 * 1_000_000)
        }
    }


    private func listeningLoopbackPids(on port: Int) -> [Int32] {
        guard let output = shellOutput("/usr/sbin/lsof", args: ["-ti", "tcp@127.0.0.1:\(port)", "-sTCP:LISTEN"]) else {
            return []
        }
        let ownPid = ProcessInfo.processInfo.processIdentifier
        return output
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: "\n")
            .compactMap { Int32($0.trimmingCharacters(in: .whitespaces)) }
            .filter { $0 != ownPid }
    }

    /// True when `pid` is `ownedPid` or a descendant of it.
    private func isProcess(_ pid: Int32, ownedBy ownedPid: Int32) -> Bool {
        var current = pid
        for _ in 0..<16 {
            if current == ownedPid { return true }
            if current <= 1 { return false }
            guard let output = shellOutput("/bin/ps", args: ["-p", "\(current)", "-o", "ppid="]),
                  let parent = Int32(output.trimmingCharacters(in: .whitespacesAndNewlines)),
                  parent != current else { return false }
            current = parent
        }
        return false
    }

    /// Retry starting the server (e.g. from a Retry button).
    func retry() async {
        stopServer()
        await ensureServerRunning()
    }

    // MARK: - Kill Stale Server

    /// Only LISTEN sockets are candidates. Reuse the bundled CLI's package-identity
    /// check rather than treating a port or a tracker.js filename as ownership.
    /// Missing process metadata or a failed verifier leaves the listener untouched.
    private nonisolated func killExistingServerOnPort(nodePath: String, entryPath: String) async {
        guard let output = shellOutput("/usr/sbin/lsof", args: ["-ti", "tcp:\(Constants.serverPort)", "-sTCP:LISTEN"]) else { return }
        let ownPid = ProcessInfo.processInfo.processIdentifier
        let pids = output
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: "\n")
            .compactMap { Int32($0.trimmingCharacters(in: .whitespaces)) }
            .filter { $0 != ownPid }
        let verifierModule = URL(fileURLWithPath: entryPath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("src/commands/serve.js").path
        let verifier = "process.stdout.write(require(process.argv[1]).isTokenTrackerServeCommand(process.argv[2]) ? 'verified' : '')"
        var signalled = false
        for pid in pids {
            guard let command = shellOutput("/bin/ps", args: ["-ww", "-p", "\(pid)", "-o", "command="]),
                  shellOutput(nodePath, args: ["-e", verifier, verifierModule, command]) == "verified"
            else { continue }
            // Discard a changed/exited process after verification, before signalling.
            guard shellOutput("/bin/ps", args: ["-ww", "-p", "\(pid)", "-o", "command="]) == command else { continue }
            if kill(pid, SIGTERM) == 0 { signalled = true }
        }
        if signalled {
            try? await Task.sleep(nanoseconds: 500 * 1_000_000)
        }
    }

    // MARK: - Find Embedded Server

    private func findEmbeddedServer() -> (nodePath: String, entryPath: String)? {
        guard let resourceURL = Bundle.main.resourceURL else { return nil }

        let nodePath = resourceURL
            .appendingPathComponent("EmbeddedServer/node")
            .path
        let entryPath = resourceURL
            .appendingPathComponent("EmbeddedServer/tokentracker/bin/tracker.js")
            .path

        let fm = FileManager.default
        guard fm.isExecutableFile(atPath: nodePath),
              fm.fileExists(atPath: entryPath) else {
            return nil
        }

        return (nodePath, entryPath)
    }

    // MARK: - Find Binary

    private func findTokenTrackerBinary() -> String? {
        // 1. Check if `tokentracker` is in PATH using shell
        if let path = shellWhich("tokentracker") {
            return path
        }

        // 2. Common global npm binary locations
        let candidates = [
            "/opt/homebrew/bin/tokentracker",
            "/usr/local/bin/tokentracker",
            "\(NSHomeDirectory())/.npm-global/bin/tokentracker",
            "\(NSHomeDirectory())/n/bin/tokentracker",
        ]
        for candidate in candidates {
            if FileManager.default.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }

        // 3. Try to resolve via `npm bin -g`
        if let npmGlobalBin = shellOutput("/bin/zsh", args: ["-lc", "npm bin -g 2>/dev/null"]) {
            let path = npmGlobalBin.trimmingCharacters(in: .whitespacesAndNewlines) + "/tokentracker"
            if FileManager.default.isExecutableFile(atPath: path) {
                return path
            }
        }

        return nil
    }

    private func shellWhich(_ command: String) -> String? {
        // Use login shell to get full PATH
        guard let output = shellOutput("/bin/zsh", args: ["-lc", "which \(command) 2>/dev/null"]) else {
            return nil
        }
        let path = output.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty, FileManager.default.isExecutableFile(atPath: path) else {
            return nil
        }
        return path
    }

    private nonisolated func shellOutput(_ launchPath: String, args: [String]) -> String? {
        let process = Process()
        let pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: launchPath)
        process.arguments = args
        process.currentDirectoryURL = FileManager.default.temporaryDirectory
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        process.environment = ProcessInfo.processInfo.environment
        do {
            try process.run()
            // Drain first: wide process arguments can exceed the pipe buffer.
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            guard process.terminationStatus == 0 else { return nil }
            return String(data: data, encoding: .utf8)
        } catch {
            return nil
        }
    }

    // MARK: - Launch Server

    /// Launch using the embedded Node.js binary — no login shell needed.
    private func launchServer(nodePath: String, entryPath: String, replaceExisting: Bool = true) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        var arguments = [entryPath, "serve", "--port", "\(Constants.serverPort)", "--no-sync", "--no-open"]
        if !replaceExisting {
            arguments.append("--no-replace")
        }
        process.arguments = arguments
        process.currentDirectoryURL = FileManager.default.temporaryDirectory
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice

        var env = ProcessInfo.processInfo.environment
        env["NODE_ENV"] = "production"
        env["HOME"] = NSHomeDirectory()
        env["TOKENTRACKER_APP_SHELL"] = "macos"
        // Env var, not a Node argv flag: it survives proxy relaunch and
        // leaves the process command line recognizable to serve.js.
        if SystemCATrustPreference.isEnabled() {
            env["NODE_USE_SYSTEM_CA"] = "1"
        } else {
            env.removeValue(forKey: "NODE_USE_SYSTEM_CA")
        }
        process.environment = env
        attachTerminationHandler(process)

        do {
            try process.run()
            serverProcess = process
            launchKind = .embedded
        } catch {
            status = .failed(Strings.embeddedServerLaunchFailed(error.localizedDescription))
        }
    }

    /// Fall back to system-installed CLI via login shell.
    private func launchServer(at binaryPath: String) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/zsh")
        // Use login shell so Node.js/npm PATH is available
        process.arguments = ["-lc", "\(binaryPath) serve --port \(Constants.serverPort) --no-sync --no-open"]
        process.currentDirectoryURL = FileManager.default.temporaryDirectory
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        var fallbackEnv = ProcessInfo.processInfo.environment
        fallbackEnv["TOKENTRACKER_APP_SHELL"] = "macos"
        process.environment = fallbackEnv
        attachTerminationHandler(process)

        do {
            try process.run()
            serverProcess = process
            launchKind = .fallback
        } catch {
            status = .failed(Strings.serverLaunchFailed(error.localizedDescription))
        }
    }

    // MARK: - Wait for Server (with exponential backoff)


    /// Only the still-current child may flip status to failed. An outgoing
    /// process can exit after retry() has already launched its replacement.
    private func attachTerminationHandler(_ process: Process) {
        process.terminationHandler = { [weak self] terminated in
            Task { @MainActor [weak self] in
                guard let self else { return }
                guard terminated === self.serverProcess else { return }
                self.serverProcess = nil
                self.launchKind = nil
                if self.status == .running {
                    self.status = .failed(Strings.serverExitedUnexpectedly)
                }
            }
        }
    }

    private func waitForServer(timeout: TimeInterval) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        var delay: UInt64 = 200 // start at 200ms
        let maxDelay: UInt64 = 2000

        while Date() < deadline {
            let healthy = await APIClient.shared.checkServerHealth()
            if healthy { return true }
            try? await Task.sleep(nanoseconds: delay * 1_000_000)
            delay = min(delay * 2, maxDelay)
        }
        return false
    }

    // MARK: - Health Check Loop

    private func startHealthCheckLoop(ownership: ServerHealthCheckPolicy.Ownership) {
        healthCheckTask?.cancel()
        let interval = ServerHealthCheckPolicy.interval(for: ownership)
        healthCheckTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
                guard !Task.isCancelled, let self else { break }
                let healthy = await APIClient.shared.checkServerHealth()
                if healthy {
                    self.status = .running
                } else {
                    self.status = .failed(Strings.serverBecameUnreachable)
                }
            }
        }
    }
}
