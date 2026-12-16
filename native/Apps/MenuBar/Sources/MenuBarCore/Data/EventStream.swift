import DroverKit
import Foundation

enum StreamUpdate: Sendable, Equatable {
    case connected
    case event(SSEEvent)
    case disconnected(DroverError)
}

/// SSE connection with reconnect and exponential backoff. The policy is DroverKit's `StreamReconnect`, the same for every
/// client: 1, 2, 4 ... 30 s, jittered, starting over only after a stream that stayed open 10 s; a 401 or 403 stops it.
struct EventStream: Sendable {
    let makeRequest: @Sendable () throws -> URLRequest
    let transport: any HTTPTransport
    let sleep: @Sendable (Duration) async throws -> Void

    init(
        makeRequest: @escaping @Sendable () throws -> URLRequest,
        transport: any HTTPTransport,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.makeRequest = makeRequest
        self.transport = transport
        self.sleep = sleep
    }

    /// Cancelling the consumer (or dropping the stream) cancels the connection task.
    func updates() -> AsyncStream<StreamUpdate> {
        AsyncStream { continuation in
            let task = Task {
                await run(continuation)
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func run(_ out: AsyncStream<StreamUpdate>.Continuation) async {
        var attempt = 0
        let clock = ContinuousClock()
        while !Task.isCancelled {
            do {
                let request = try makeRequest()
                let (lines, response) = try await transport.lines(for: request)
                if StreamReconnect.isAuthFailure(status: response.statusCode) {
                    out.yield(.disconnected(.unauthorized))
                    return
                }
                guard (200..<300).contains(response.statusCode) else { throw DroverError.http(response.statusCode) }
                out.yield(.connected)
                let started = clock.now
                var parser = SSEParser()
                for try await line in lines {
                    if let event = parser.feed(line) {
                        // Not on the first event: the daemon sends `hello` on every connect, so only
                        // a connection that stayed up resets the backoff.
                        if attempt > 0, (clock.now - started).seconds >= StreamReconnect.stableAfter { attempt = 0 }
                        out.yield(.event(event))
                    }
                }
                if (clock.now - started).seconds >= StreamReconnect.stableAfter { attempt = 0 }
                out.yield(.disconnected(.transport("The connection closed.")))
            } catch {
                if Task.isCancelled || error is CancellationError { return }
                let mapped = DroverError.from(error)
                out.yield(.disconnected(mapped))
                if case .missingToken = mapped { return }
            }
            attempt += 1
            let delay = StreamReconnect.delay(attempt: attempt, jitter: Double.random(in: 1...1.2))
            do { try await sleep(.seconds(delay)) } catch { return }
        }
    }
}

private extension Duration {
    var seconds: TimeInterval { Double(components.seconds) + Double(components.attoseconds) / 1e18 }
}
