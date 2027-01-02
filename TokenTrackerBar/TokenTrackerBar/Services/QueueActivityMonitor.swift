import Foundation

/// Watches a TokenTracker state file (queue.jsonl by default) for writes and
/// atomic replacements. Queue writes drive real-time activity; a second
/// instance watches queue.state.json to publish completed account uploads.
@MainActor
final class QueueActivityMonitor {

    /// Fired immediately for latency-sensitive visuals.
    var onActivity: (() -> Void)?
    /// Fired once after a burst of queue writes settles.
    var onSettledActivity: (() -> Void)?

    private var source: DispatchSourceFileSystemObject?
    private var directorySource: DispatchSourceFileSystemObject?
    private var retryTimer: Timer?
    private var settleTask: Task<Void, Never>?
    private var waitingForFile = false
    private var hasArmed = false
    private let queueURL: URL
    private let settleDelayNanoseconds: UInt64
    private let retryDelay: TimeInterval
    private let publishInitialState: Bool

    init(
        queueURL: URL? = nil,
        settleDelay: TimeInterval = 1,
        retryDelay: TimeInterval = 60,
        publishInitialState: Bool = false
    ) {
        self.queueURL = queueURL ?? FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".tokentracker/tracker/queue.jsonl")
        settleDelayNanoseconds = UInt64(max(0, settleDelay) * 1_000_000_000)
        self.retryDelay = max(0, retryDelay)
        self.publishInitialState = publishInitialState
    }

    func start() {
        guard source == nil, directorySource == nil, retryTimer == nil else { return }
        openAndWatch()
    }

    func stop() {
        source?.cancel()
        source = nil
        directorySource?.cancel()
        directorySource = nil
        retryTimer?.invalidate()
        retryTimer = nil
        settleTask?.cancel()
        settleTask = nil
        waitingForFile = false
        hasArmed = false
    }

    private func openAndWatch() {
        let fd = open(queueURL.path, O_EVTONLY)
        guard fd >= 0 else {
            waitingForFile = true
            watchParentDirectoryOrRetry()
            return
        }
        directorySource?.cancel()
        directorySource = nil
        retryTimer?.invalidate()
        retryTimer = nil
        let shouldPublishInitialState =
            waitingForFile || (!hasArmed && publishInitialState)
        waitingForFile = false
        hasArmed = true

        let source = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd,
            eventMask: [.write, .extend, .delete, .rename],
            queue: .main
        )
        source.setEventHandler { [weak self] in
            guard let self, let source = self.source else { return }
            let event = source.data
            if event.contains(.delete) || event.contains(.rename) {
                // sync occasionally rewrites the queue (repairs/migrations);
                // the old fd now points at a dead inode — re-arm on the new file.
                source.cancel()
                self.source = nil
                self.openAndWatch()
            }
            self.noteActivity()
        }
        source.setCancelHandler { close(fd) }
        source.resume()
        self.source = source
        if shouldPublishInitialState {
            noteActivity()
        }
    }

    /// A fresh install may not have created queue.state.json yet. Watching its
    /// parent directory avoids waking the app on a fixed polling cadence while
    /// still reacting immediately when the file is created or atomically moved
    /// into place.
    private func watchParentDirectoryOrRetry() {
        guard directorySource == nil, retryTimer == nil else { return }
        let directoryURL = queueURL.deletingLastPathComponent()
        let fd = open(directoryURL.path, O_EVTONLY)
        guard fd >= 0 else {
            scheduleRetry()
            return
        }

        let directorySource = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd,
            eventMask: [.write, .extend, .attrib, .delete, .rename],
            queue: .main
        )
        directorySource.setEventHandler { [weak self] in
            guard let self, let activeSource = self.directorySource else { return }
            let event = activeSource.data
            if event.contains(.delete) || event.contains(.rename) {
                activeSource.cancel()
                self.directorySource = nil
                self.scheduleRetry()
                return
            }
            self.openAndWatch()
        }
        directorySource.setCancelHandler { close(fd) }
        directorySource.resume()
        self.directorySource = directorySource
    }

    private func noteActivity() {
        onActivity?()
        settleTask?.cancel()
        settleTask = Task { @MainActor [weak self] in
            guard let self else { return }
            try? await Task.sleep(nanoseconds: settleDelayNanoseconds)
            guard !Task.isCancelled else { return }
            settleTask = nil
            onSettledActivity?()
        }
    }

    /// Only used when even the parent directory is absent. Once the directory
    /// exists, filesystem events replace this low-frequency fallback.
    private func scheduleRetry() {
        guard retryTimer == nil else { return }
        retryTimer = Timer.scheduledTimer(withTimeInterval: retryDelay, repeats: false) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.retryTimer = nil
                self.openAndWatch()
            }
        }
    }
}

/// Watches the v3 activity event tree: the `agent-activity.d` root plus every
/// live UTC hourly bucket directory. Event files are created inside buckets,
/// so watching the root alone would miss them. Retain only the current and
/// previous hour; keeping descriptors for expired history can exhaust file limits.
/// While the tree does not exist yet, the parent tracker directory is watched so
/// the first hook event arms the monitor.
@MainActor
final class AgentActivityMonitor {
    var onSettledActivity: (() -> Void)?

    private var sources: [String: DispatchSourceFileSystemObject] = [:]
    private var retryTimer: Timer?
    private var settleTask: Task<Void, Never>?
    private let directoryURL: URL
    private let settleDelayNanoseconds: UInt64
    private let retryDelay: TimeInterval
    private let publishInitialState: Bool
    private let now: () -> Date
    private var hourTimer: Timer?
    private var hasPublishedInitialState = false
    private var hasScanned = false

    init(
        directoryURL: URL,
        settleDelay: TimeInterval = 0.2,
        retryDelay: TimeInterval = 60,
        publishInitialState: Bool = false,
        now: @escaping () -> Date = Date.init
    ) {
        self.directoryURL = directoryURL
        settleDelayNanoseconds = UInt64(max(0, settleDelay) * 1_000_000_000)
        self.retryDelay = max(0, retryDelay)
        self.publishInitialState = publishInitialState
        self.now = now
    }

    func start() {
        guard sources.isEmpty, retryTimer == nil, hourTimer == nil else { return }
        scan(publish: publishInitialState && !hasPublishedInitialState)
    }

    func stop() {
        for source in sources.values {
            source.cancel()
        }
        sources.removeAll()
        hasScanned = false
        hourTimer?.invalidate()
        hourTimer = nil
        retryTimer?.invalidate()
        retryTimer = nil
        settleTask?.cancel()
        settleTask = nil
    }

    private enum RootState {
        case directory
        case absent
        case blocked
    }

    private func rootState(_ path: String) -> RootState {
        do {
            let attributes = try FileManager.default.attributesOfItem(atPath: path)
            guard let type = attributes[.type] as? FileAttributeType, type == .typeDirectory else { return .blocked }
            return .directory
        } catch {
            let nsError = error as NSError
            if nsError.domain == NSCocoaErrorDomain && nsError.code == NSFileReadNoSuchFileError { return .absent }
            if nsError.domain == NSPOSIXErrorDomain && nsError.code == Int(POSIXErrorCode.ENOENT.rawValue) { return .absent }
            return .blocked
        }
    }

    private func scan(publish: Bool) {
        var wanted: [String] = []
        var needsRetry = false
        let rootPath = directoryURL.path
        let wasWatchingRoot = sources[rootPath] != nil
        switch rootState(rootPath) {
        case .directory:
            wanted.append(rootPath)
            // Derive the two canonical names instead of listing historical
            // buckets. A root watch still discovers new buckets immediately.
            for name in AgentActivity.retentionBucketNames(now: now()).sorted() {
                let bucketPath = directoryURL.appendingPathComponent(name).path
                switch rootState(bucketPath) {
                case .directory: wanted.append(bucketPath)
                case .absent: break
                case .blocked: needsRetry = true
                }
            }
            scheduleHourBoundary()
        case .absent:
            hourTimer?.invalidate()
            hourTimer = nil
            let parentPath = directoryURL.deletingLastPathComponent().path
            if rootState(parentPath) == .directory {
                wanted.append(parentPath)
            } else {
                needsRetry = true
            }
        case .blocked:
            hourTimer?.invalidate()
            hourTimer = nil
            // Never open or enumerate a link/non-directory root. Watching a real
            // parent allows recovery when a link is replaced by a directory; a
            // retry covers permission changes that emit no parent event.
            let parentPath = directoryURL.deletingLastPathComponent().path
            if rootState(parentPath) == .directory {
                wanted.append(parentPath)
            }
            needsRetry = true
        }
        if needsRetry {
            scheduleRetry()
        } else {
            retryTimer?.invalidate()
            retryTimer = nil
        }
        let wantedSet = Set(wanted)
        let removed = sources.keys.filter { !wantedSet.contains($0) }
        for path in removed {
            sources[path]?.cancel()
            sources[path] = nil
        }
        var openFailed = false
        for path in wanted where sources[path] == nil {
            let fd = open(path, O_EVTONLY | O_NOFOLLOW | O_DIRECTORY)
            guard fd >= 0 else {
                openFailed = true
                continue
            }
            let source = DispatchSource.makeFileSystemObjectSource(
                fileDescriptor: fd,
                eventMask: [.write, .extend, .delete, .rename],
                queue: .main
            )
            source.setEventHandler { [weak self] in
                guard let self, let active = self.sources[path] else { return }
                let event = active.data
                if event.contains(.delete) || event.contains(.rename) {
                    active.cancel()
                    self.sources[path] = nil
                }
                self.scan(publish: false)
                self.noteActivity()
            }
            source.setCancelHandler { close(fd) }
            source.resume()
            sources[path] = source
        }
        if openFailed {
            scheduleRetry()
        }
        // A successful retry can arm the real root without a parent filesystem event.
        // Publish that transition once, even if initial-state publication was disabled.
        let recoveredRoot = hasScanned && !wasWatchingRoot && sources[rootPath] != nil
        hasScanned = true
        if publish || recoveredRoot {
            noteActivity()
        }
    }

    // Close expired descriptors at the next UTC hour even if the entire tree
    // is quiet, and attach an already-existing newly live bucket. No history
    // is modified and no rapid periodic polling is introduced.
    private func scheduleHourBoundary() {
        guard hourTimer == nil else { return }
        let seconds = now().timeIntervalSince1970
        let nextHour = (floor(seconds / 3600) + 1) * 3600
        hourTimer = Timer.scheduledTimer(withTimeInterval: max(1, nextHour - seconds), repeats: false) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.hourTimer != nil else { return }
                self.hourTimer = nil
                self.scan(publish: true)
            }
        }
    }

    private func scheduleRetry() {
        guard retryTimer == nil else { return }
        retryTimer = Timer.scheduledTimer(withTimeInterval: retryDelay, repeats: false) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.retryTimer = nil
                self.scan(publish: self.publishInitialState && !self.hasPublishedInitialState)
            }
        }
    }

    private func noteActivity() {
        hasPublishedInitialState = true
        settleTask?.cancel()
        settleTask = Task { @MainActor [weak self] in
            guard let self else { return }
            try? await Task.sleep(nanoseconds: settleDelayNanoseconds)
            guard !Task.isCancelled else { return }
            settleTask = nil
            onSettledActivity?()
        }
    }
}
