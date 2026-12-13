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
    private var healthCheckOwnership: ServerHealthCheckPolicy.Ownership?
    private var isHealthCheckPaused = false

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
        healthCheckOwnership = nil

        if let process = serverProcess, process.isRunning {
            process.terminate()
            serverProcess = nil
        }
    }

    /// Pause periodic localhost health polling while the screen is asleep or
    /// locked. The owned process still reports unexpected exits immediately via
    /// `terminationHandler`, and wake catch-up runs `ensureServerRunning()`.
    func pauseHealthCheckLoop() {
        isHealthCheckPaused = true
        healthCheckTask?.cancel()
        healthCheckTask = nil
    }

    func resumeHealthCheckLoop() {
        guard isHealthCheckPaused else { return }
        isHealthCheckPaused = false
        guard healthCheckTask == nil, let ownership = healthCheckOwnership else {
            return
        }
        startHealthCheckLoop(ownership: ownership)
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
    private func launchServer(nodePath: String, entryPath: String) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        process.arguments = [entryPath, "serve", "--port", "\(Constants.serverPort)", "--no-sync", "--no-open"]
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
        healthCheckOwnership = ownership
        healthCheckTask?.cancel()
        healthCheckTask = nil
        guard !isHealthCheckPaused else { return }
        let interval = ServerHealthCheckPolicy.interval(for: ownership)
        healthCheckTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
                guard !Task.isCancelled, let self, !self.isHealthCheckPaused else { break }
                let healthy = await APIClient.shared.checkServerHealth()
                guard !Task.isCancelled, !self.isHealthCheckPaused else { break }
                if healthy {
                    self.status = .running
                } else {
                    self.status = .failed(Strings.serverBecameUnreachable)
                }
            }
        }
    }
}
